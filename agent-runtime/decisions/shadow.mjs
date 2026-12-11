import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { readContextBody } from '../agent-market-context.mjs';
import { readCozyOrigin, isCozyProfileToken } from '../cozy-credentials.mjs';
import { uuid } from '../state.mjs';
import { createUsageMeter, percentile } from './usage.mjs';

const isInt = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const noSignal = new AbortController().signal;
const knownErrors = new Set(['CODEX_AUTH_REQUIRED', 'CODEX_UNSAFE_CONFIG', 'CODEX_UNSAFE_INPUT',
  'CODEX_SESSION_CLOSED', 'CODEX_THREAD_UNAVAILABLE']);
const knownActions = ['wait', 'hold', 'open', 'close'];

function marketFor(context, screener) {
  if (Array.isArray(context.markets)) return context.markets.find(({ name }) => name === screener)?.market;
  if (screener === 'Скринер') return context.market;
}

function selectionFor(context, screener) {
  if (Array.isArray(context.config?.screenerConfigs)) return context.config.screenerConfigs.find(({ name }) => name === screener)?.config;
  if (screener === 'Скринер') return context.config?.screenerConfig;
}

// A shadow process can only read the published algorithm and market data. It
// deliberately has no worker token, lifecycle routes, private account or broker.
export async function runTradeShadow({ agentId, origin, token, signal = noSignal, durationMs = 3_600_000, startupMs = 120_000,
  maxModelMs = 30_000, tickFloorMs = 1_000, fetchImpl = fetch, core, validate, recheck, createModel, onStatus = () => {} }) {
  if (typeof agentId !== 'string' || !uuid.test(agentId) || !isCozyProfileToken(token) ||
      !isInt(durationMs, 1, 3_600_000) || !isInt(startupMs, 1, 300_000) || !isInt(maxModelMs, 1, 90_000) ||
      !isInt(tickFloorMs, 1, 10_000)) throw new Error('Invalid shadow configuration');
  const endpoint = `${readCozyOrigin(origin)}/api/agent/v1/agents/${agentId}`;
  const session = new AbortController();
  const stop = AbortSignal.any([signal, session.signal]);
  const usage = createUsageMeter();
  const tally = { marketReads: 0, marketErrors: 0, noEvidence: 0, modelBusy: 0, attempts: 0, results: 0,
    invalid: 0, modelErrors: 0, timeouts: 0, cancelled: 0, rechecked: 0, eligibleOpenProposals: 0,
    fencedOpenProposals: 0, actions: Object.fromEntries(knownActions.map((action) => [action, 0])) };
  const latencies = [];
  let bootTimer, stopTimer, task, model, startedAt, endAt, revision, fatal, lastProgress;
  stop.addEventListener('abort', () => { endAt = performance.now(); }, { once: true });

  async function get(suffix = '') {
    try {
      const response = await fetchImpl(endpoint + suffix, {
        method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.any([stop, AbortSignal.timeout(5_500)]),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error();
      }
      return await readContextBody(response);
    } catch { throw new Error('Could not read the approved algorithm or market from Cozy'); }
  }

  function validContext(context) {
    return context?.agentId === agentId && context.revision === revision && context.config?.mode === 'trade';
  }

  function readMarket(symbol, screener) {
    const query = new URLSearchParams(symbol ? { symbol, ...(screener && { screener }) } : { limit: '20' });
    tally.marketReads++;
    return get(`/market-context?${query}`);
  }

  async function decide(input, evidence, context) {
    const timeout = AbortSignal.timeout(maxModelMs);
    const turnSignal = AbortSignal.any([timeout, stop]);
    const before = performance.now();
    tally.attempts++;
    let raw;
    try {
      raw = await model.decide(input, turnSignal);
      if (turnSignal.aborted) throw turnSignal.reason;
    } catch (error) {
      if (timeout.aborted && !stop.aborted) tally.timeouts++;
      else if (stop.aborted) tally.cancelled++;
      else if (error?.code === 'CODEX_INVALID_OUTPUT') tally.invalid++;
      else tally.modelErrors++;
      if (!stop.aborted && knownErrors.has(error?.code)) {
        fatal = error.code;
        session.abort('model-failed');
      }
      return;
    } finally { latencies.push(Math.round(performance.now() - before)); }
    tally.results++;
    if (tally.results === 1) {
      clearTimeout(bootTimer);
      startedAt = performance.now();
      lastProgress = startedAt;
      const startTime = new Date().toISOString();
      stopTimer = setTimeout(() => session.abort('window-complete'), durationMs);
      onStatus({ event: 'first-model-result', revision, threadId: model.threadId, startTime, durationMs });
    }
    const proposal = validate(raw, evidence);
    if (!knownActions.includes(proposal?.action)) { tally.invalid++; return; }
    tally.actions[proposal.action]++;
    if (proposal.action !== 'open') return;
    let confirmed = false;
    try {
      const latest = await readMarket(proposal.symbol, context.config.screenerConfigs ? proposal.screener : undefined);
      const market = validContext(latest) ? marketFor(latest, proposal.screener) : undefined;
      const row = market?.rows?.find((item) => item.symbol === proposal.symbol);
      tally.rechecked++;
      confirmed = !stop.aborted && recheck(proposal, { initialEvidence: evidence, market, row,
        selection: selectionFor(context, proposal.screener), nowMs: Date.now() }) === true;
    } catch { if (!stop.aborted) tally.marketErrors++; }
    if (confirmed) tally.eligibleOpenProposals++;
    else tally.fencedOpenProposals++;
  }

  try {
    const initial = (await get())?.agent;
    if (initial?.id !== agentId || !isInt(initial.active?.revision, 1, Number.MAX_SAFE_INTEGER) ||
        initial.active?.config?.mode !== 'trade' || !['mainnet', 'testnet'].includes(initial.active.config.environment) ||
        !isInt(initial.active.config.checkIntervalSeconds, 1, 3_600)) throw new Error('Choose a published Cozy algorithm in trade mode');
    revision = initial.active.revision;
    const interval = initial.active.config.checkIntervalSeconds * 1_000;
    bootTimer = setTimeout(() => session.abort('startup-deadline'), startupMs);
    onStatus({ event: 'shadow-ready', revision, intervalMs: interval });
    while (!stop.aborted) {
      const sampledAt = performance.now();
      let context;
      try { context = await readMarket(); }
      catch { if (!stop.aborted) tally.marketErrors++; }
      if (stop.aborted) break;
      if (context && !validContext(context)) { session.abort('revision-changed'); break; }
      if (lastProgress !== undefined && sampledAt - lastProgress >= 60_000) {
        lastProgress = sampledAt;
        onStatus({ event: 'progress', elapsedMs: Math.round(sampledAt - startedAt),
          marketReads: tally.marketReads, modelAttempts: tally.attempts, results: tally.results,
          modelUsage: usage.summary(tally.attempts) });
      }
      if (context) {
        const { input, evidence } = core.build({ context, agentId, nowMs: Date.now() });
        if (!input) tally.noEvidence++;
        else if (task) tally.modelBusy++;
        else {
          if (JSON.stringify(input).includes(token)) throw new Error('A Cozy credential appeared in the proposed model input');
          model ??= createModel({ onUsage: (event) => usage.accept(event) });
          task = decide(input, evidence, context).catch(() => { fatal = 'DECISION_CHECK_FAILED'; session.abort('model-failed'); })
            .finally(() => { task = undefined; });
        }
      }
      const suggested = Date.parse(context?.nextRequestAt) - Date.parse(context?.serverTime);
      const delay = Math.max(tickFloorMs, sampledAt + interval - performance.now(), Number.isFinite(suggested) ? suggested : 0);
      try { await sleep(delay, undefined, { signal: stop }); }
      catch (error) { if (!stop.aborted) throw error; }
    }
  } finally {
    clearTimeout(bootTimer);
    clearTimeout(stopTimer);
    if (!session.signal.aborted) session.abort('shutdown');
    await task;
    await model?.close();
  }
  const reason = signal.aborted ? 'interrupted' : session.signal.reason;
  const status = (reason === 'window-complete' && tally.results > 0) ? 'completed' :
    (startedAt === undefined || !tally.results) ? 'not-started' : 'partial';
  return { status, reason, ...(fatal && { fatal }), agentId, revision, threadId: model?.threadId ?? null,
    durationMs: startedAt === undefined ? 0 : Math.round((endAt ?? performance.now()) - startedAt),
    orderWrites: 0, tallies: tally, modelUsage: { ...usage.summary(tally.attempts), includesStartup: true },
    modelLatencyP50Ms: percentile(latencies, .5), modelLatencyP95Ms: percentile(latencies, .95) };
}
