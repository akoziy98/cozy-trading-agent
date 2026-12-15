import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { marketScopes, readContextBody } from './agent-market-context.mjs';
import { isCozyObservationToken, readCozyOrigin } from './cozy-credentials.mjs';
import { CozyRateLimitError, readCozyRateLimit, retryDelay } from './cozy-rate-limit.mjs';
import { attachLocalPine, collectLocalPine, hasObservationPineSelection } from './local-pine-observation.mjs';
import { freshRows } from './runtime.mjs';
import { uuid } from './state.mjs';

const heartbeatInterval = 3_000;
const requestTimeout = 6_000;
const maxModelInputBytes = 400 * 1024;
const scanPageSize = 100;
const maxPages = 3;
const maxWatched = 20;
const symbolPattern = /^[A-Z0-9]{1,32}USDT$/;
const actions = ['wait', 'hold', 'open', 'reduce', 'close'];
const pineJournalExplanation = 'Локальный источник Pine подключён. Подробности расчёта не переданы в Cozy.';
const partialPineSelection = 'Правила Pine проверены не по всем строкам. Покрытие выборки неполное.';
const terminalModelErrors = new Set([
  'CODEX_AUTH_REQUIRED', 'CODEX_SESSION_CLOSED', 'CODEX_THREAD_UNAVAILABLE', 'CODEX_UNSAFE_CONFIG', 'CODEX_UNSAFE_INPUT',
]);

class CozyRequestError extends Error {
  constructor(status) {
    super(`Cozy returned HTTP ${status}`);
    this.status = status;
  }
}

function client({ origin, agentId, token, fetchImpl }) {
  if (!uuid.test(agentId) || !isCozyObservationToken(token)) {
    throw new Error('Provide the Cozy origin, agent ID and account or legacy observation token');
  }
  const endpoint = `${readCozyOrigin(origin)}/api/agent/v1/agents/${agentId}`;

  async function request(path, signal, body) {
    const response = await fetchImpl(`${endpoint}/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
        ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]),
      redirect: 'error', cache: 'no-store',
    });
    if (response.status === 429) throw await readCozyRateLimit(response, body === undefined ? 'market' : 'api');
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new CozyRequestError(response.status);
    }
    return readContextBody(response);
  }

  return {
    request,
    async context(query, signal) {
      const suffix = query ? `?${new URLSearchParams(query)}` : '';
      const context = await request(`session-context${suffix}`, signal);
      if (context?.agentId !== agentId || !Number.isSafeInteger(context.revision) ||
          context.config?.mode !== 'observe' || !Array.isArray(context.watchlist ?? [])) {
        throw new Error('Invalid Cozy observation context');
      }
      return context;
    },
  };
}

function windows(context) {
  return marketScopes(context);
}

function localDeadline(at, serverTime) {
  if (at === null) return Infinity;
  const target = Date.parse(at);
  if (!Number.isFinite(target)) return undefined;
  const reference = Date.parse(serverTime);
  return Number.isFinite(reference) ? Date.now() + Math.max(0, target - reference) : target;
}

async function sampleMarket(cozy, signal) {
  const startedAt = Date.now();
  const first = await cozy.context({ limit: String(scanPageSize) }, signal);
  const context = first;
  const firstWindows = windows(first);
  const pageSize = first.market.page?.limit;
  const total = Math.max(...firstWindows.map(({ market }) => market.page?.total ?? market.rows.length));
  const count = Number.isSafeInteger(pageSize) && pageSize > 0 ? Math.min(maxPages, Math.ceil(total / pageSize)) : 1;
  const watchlist = (context.watchlist ?? []).filter(({ symbol }) => symbolPattern.test(symbol)).slice(0, maxWatched);
  const canBatch = watchlist.length > 0 && context.marketCapabilities?.watchlistBatch === true;
  const [following, watchFrame] = await Promise.all([
    Promise.all(Array.from({ length: count - 1 }, (_, index) =>
      cozy.context({ limit: String(scanPageSize), offset: String((index + 1) * pageSize) }, signal))),
    canBatch ? cozy.context({ symbols: [...new Set(watchlist.map(({ symbol }) => symbol))].join(',') }, signal) : undefined,
  ]);
  function sameGeneration(next) {
    if (next.revision !== context.revision) throw new Error('Cozy strategy revision changed during a market read');
    const nextWindows = windows(next);
    if (nextWindows.some(({ market }, index) => market.snapshotId !== firstWindows[index].market.snapshotId))
      throw new Error('Cozy market generation changed during a market read');
    return nextWindows;
  }
  const pages = [firstWindows, ...following.map(sameGeneration)];
  const nextRead = localDeadline(context.nextRequestAt, context.serverTime);
  const dueAt = context.sessionObservation?.nextAt;
  const nextWrite = dueAt ? localDeadline(dueAt, context.serverTime) : undefined;
  const screeners = pages[0].map((firstWindow, index) => {
    const batches = [firstWindow.market];
    for (const [pageIndex, page] of pages.slice(1).entries()) {
      const next = page[index]?.market;
      if (!next || next.snapshotId !== firstWindow.market.snapshotId ||
          next.page?.offset !== pageSize * (pageIndex + 1)) break;
      batches.push(next);
    }
    const expected = firstWindow.market.page?.total ?? firstWindow.market.rows.length;
    const seen = new Set(batches.flatMap((market) => market.rows.map(({ symbol }) => symbol)));
    const { symbols, ...selection } = firstWindow.config ?? {};
    return { name: firstWindow.name, selection, batches, total: expected, complete: seen.size === expected };
  });
  const watchWindows = watchFrame ? sameGeneration(watchFrame) : undefined;
  const watched = watchWindows ? watchlist.map(({ symbol }) => ({
    symbol, windows: watchWindows.map((window) => ({
      ...window, market: { ...window.market, rows: window.market.rows.filter((row) => row.symbol === symbol) },
    })),
  })) : await Promise.all(watchlist.map(async ({ symbol }) => {
    const detail = await cozy.context({ symbol }, signal);
    return { symbol, windows: detail.revision === context.revision ? windows(detail) : [] };
  }));
  return { context, screeners, watchlist, watched, startedAt, sampledAt: Date.now(), nextRead, nextWrite };
}

function dates(market, row) {
  const sources = { ...market.sources, ...row?.sources };
  return {
    asOfMs: market.asOfMs,
    sourceAsOfMs: Object.fromEntries(Object.entries(sources).flatMap(([source, value]) =>
      value.status === 'fresh' && Number.isFinite(value.asOfMs) ? [[source, value.asOfMs]] : [])),
  };
}

function watchedHistory(symbol, recent, sample) {
  return recent.filter((earlier) => earlier.startedAt < sample.startedAt &&
    earlier.context.revision === sample.context.revision).flatMap((earlier) => {
    const known = earlier.watched.find((entry) => entry.symbol === symbol)?.windows;
    const markets = known ?? earlier.screeners.flatMap(({ name, batches }) => batches.map((market) => ({ name, market })));
    const elapsed = Math.max(0, earlier.sampledAt - earlier.startedAt);
    const screeners = markets.flatMap(({ name, market }) => {
      const row = market.rows.find((row) => row.symbol === symbol);
      if (!row) return [];
      const [values] = freshRows({ ...market, rows: [row] }, elapsed);
      return Object.keys(values.metrics).length ? [{ name, ...dates(market, row), metrics: values.metrics }] : [];
    });
    return screeners.length ? [{ sampledAt: new Date(earlier.sampledAt).toISOString(), screeners }] : [];
  });
}

function buildModelInput(sample, recent) {
  const elapsed = Math.max(0, Date.now() - sample.startedAt);
  const project = (market) => freshRows(market, elapsed).filter(({ metrics }) => Object.keys(metrics).length);
  const {
    name, strategy, entryCriteria, exitCriteria, customParameters, checkIntervalSeconds, targetHoldSeconds, limits,
  } = sample.context.config;
  const input = {
    revision: sample.context.revision,
    sampledAt: new Date(sample.sampledAt).toISOString(),
    config: { name, strategy, entryCriteria, exitCriteria, customParameters, checkIntervalSeconds, targetHoldSeconds, limits },
    screeners: sample.screeners.map(({ name, selection, batches, total, complete }) => ({
      name, selection, total,
      complete: complete && (!hasObservationPineSelection(selection) ||
        batches.every(({ snapshotStatus }) => snapshotStatus === 'fresh')),
      ...dates(batches[0]), rows: batches.flatMap(project),
    })),
    watchlist: sample.watchlist,
    watched: sample.watched.map(({ symbol, windows }) => ({
      symbol,
      history: watchedHistory(symbol, recent, sample),
      screeners: windows.map(({ name, market }) => ({ name, ...dates(market, market.rows[0]), rows: project(market) })),
    })),
  };
  const pineSelectionBudget = 160 * input.screeners.filter(({ selection }) => hasObservationPineSelection(selection)).length;
  while (Buffer.byteLength(JSON.stringify(input)) > maxModelInputBytes - pineSelectionBudget &&
    input.screeners.some(({ rows }) => rows.length)) {
    for (const screener of input.screeners) {
      if (!screener.rows.length) continue;
      screener.rows = screener.rows.slice(0, Math.floor(screener.rows.length / 2));
      screener.complete = false;
    }
  }
  return input;
}

function observation(decision, input, freshlySeen, safePineExplanation) {
  if (!actions.includes(decision.action) || typeof decision.explanation !== 'string') {
    throw new Error('Invalid observation from Codex');
  }
  const current = new Set(input.watchlist.map(({ symbol }) => symbol));
  const remove = [...new Set(decision.watch?.remove ?? [])].filter((symbol) => current.has(symbol));
  const additions = new Map();
  for (const { symbol, reason } of (decision.watch?.add ?? [])) {
    if (freshlySeen.has(symbol) && !remove.includes(symbol)) {
      additions.set(symbol, { symbol, ...(!safePineExplanation && { reason: reason ?? undefined }) });
    }
  }
  const remaining = maxWatched - current.size + remove.length;
  const add = [...additions.values()].filter(({ symbol }) => current.has(symbol));
  add.push(...[...additions.values()].filter(({ symbol }) => !current.has(symbol)).slice(0, Math.max(0, remaining)));
  const symbol = freshlySeen.has(decision.symbol) ? decision.symbol : undefined;
  const action = !symbol && decision.action !== 'wait' ? 'wait' : decision.action;
  return { action, symbol, explanation: safePineExplanation ?? decision.explanation,
    watch: { add, remove } };
}

function authRejected(error) {
  return error instanceof CozyRequestError && [401, 403].includes(error.status);
}

export async function runSessionObserver({
  origin, agentId, token, observer, readPine, readStrategyPine, fetchImpl = fetch, maxCycles = Infinity,
  signal = new AbortController().signal, log = () => {},
}) {
  const cozy = client({ origin, agentId, token, fetchImpl });
  let hasUsedPine = typeof readPine === 'function';
  const runId = randomUUID();
  let control;
  let nextHeartbeat = 0;
  let nextRead = 0;
  let marketRetryAt = 0;
  let nextWrite = 0;
  let lastRecorded = 0;
  let observations = 0;
  let contextTask;
  let analysisTask;
  let latest;
  let recent = [];
  let fatal;
  let turn = new AbortController();
  const interval = () => (control?.checkIntervalSeconds ?? 10) * 1_000;

  function invalidateWork() {
    turn.abort();
    turn = new AbortController();
    latest = undefined;
    recent = [];
    nextRead = 0;
  }

  function failed(error, message) {
    if (authRejected(error) || terminalModelErrors.has(error?.code)) {
      fatal = Object.assign(new Error(message), { code: error.code });
    }
    else if (!(error instanceof CozyRequestError && error.status === 409)) log(message);
  }

  async function heartbeat() {
    const next = await cozy.request('session-heartbeat', signal, {
      runId,
      ...(!control && { startIfIdle: true }),
      ...(control?.enabled && nextRead > 0 && Number.isFinite(nextRead) && { nextCheckAt: new Date(nextRead).toISOString() }),
    });
    if (!Number.isSafeInteger(next?.sessionLoop?.version) || !Number.isSafeInteger(next.revision) ||
        !Number.isSafeInteger(next.checkIntervalSeconds) || next.checkIntervalSeconds < 1 ||
        next.checkIntervalSeconds > 3_600 || typeof next.enabled !== 'boolean') {
      throw new Error('Invalid Cozy session heartbeat');
    }
    if (!next.enabled || next.sessionLoop.version !== control?.sessionLoop.version ||
        next.revision !== control?.revision || next.checkIntervalSeconds !== control?.checkIntervalSeconds) {
      invalidateWork();
    }
    if (next.sessionLoop.state !== control?.sessionLoop.state) log(`Cozy observation: ${next.sessionLoop.state}`);
    control = next;
    nextHeartbeat = localDeadline(next.nextRequestAt, next.serverTime) ?? (Date.now() + heartbeatInterval);
  }

  async function analyze(sample, version, jobSignal) {
    let input = buildModelInput(sample, recent);
    const references = sample.context.config.customIndicators;
    const revision = input.revision;
    if (!references?.length) readStrategyPine?.clear?.();
    const pineReader = references?.length
      ? (request, options) => readStrategyPine?.({ ...request, revision, references }, options)
      : references === undefined ? readPine : undefined;
    const usesSelectionRules = input.screeners.some(({ selection }) => hasObservationPineSelection(selection));
    if (pineReader || usesSelectionRules) {
      hasUsedPine = true;
      const pine = pineReader
        ? await collectLocalPine(input, { agentId, readPine: pineReader, signal: jobSignal }) : { screeners: [] };
      if (jobSignal.aborted) return;
      const isColumnCurrent = usesSelectionRules && references?.length && readStrategyPine?.isColumnCurrent
        ? (column) => readStrategyPine.isColumnCurrent(pine.response, column) : undefined;
      // The market can become stale while the optional local process responds.
      input = buildModelInput(sample, recent);
      attachLocalPine(input, pine, maxModelInputBytes,
        { strategySelection: Boolean(references?.length), applySelection: true, isColumnCurrent });
    }
    if (JSON.stringify(input).includes(token)) throw new Error('Observation context contains a credential');
    const rows = [...input.screeners.flatMap(({ rows }) => rows),
      ...input.watched.flatMap(({ screeners }) => screeners.flatMap(({ rows }) => rows))];
    const freshlySeen = new Set(rows.map(({ symbol }) => symbol));
    const emptySelection = !input.watchlist.length &&
      sample.screeners.every(({ total, complete, batches }) => complete && total === 0 && batches[0].snapshotStatus === 'fresh');
    const decision = freshlySeen.size ? await observer.decide(input, jobSignal) : {
      action: 'wait',
      explanation: emptySelection ? 'По фильтрам скринера сейчас нет кандидатов.' : 'Свежие данные для оценки стратегии пока недоступны.',
      watch: { add: [], remove: [] },
    };
    if (jobSignal.aborted) return;
    // Codex can reprise ready Pine from a previous turn even when the current
    // source is unavailable. Opt-in sessions always keep free text out of Cozy.
    const incompleteSelection = input.screeners.some(({ pineSelection }) => pineSelection && !pineSelection.complete);
    let safePineExplanation = hasUsedPine ? pineJournalExplanation : undefined;
    if (usesSelectionRules && !freshlySeen.size) safePineExplanation = emptySelection
      ? 'По фильтрам скринера сейчас нет кандидатов.' : 'По фильтрам Pine сейчас нет кандидатов.';
    if (incompleteSelection) safePineExplanation = partialPineSelection;
    const value = observation(decision, input, freshlySeen, safePineExplanation);
    if (JSON.stringify(value).includes(token)) throw new Error('Observation result contains a credential');
    const asOfMs = Math.min(...sample.screeners.map(({ batches }) => batches[0].asOfMs ?? Infinity));
    const entry = {
      id: randomUUID(), revision: input.revision, loop: { runId, version }, ...value,
      ...(Number.isSafeInteger(asOfMs) && asOfMs <= Date.now() && { observedAt: new Date(asOfMs).toISOString() }),
    };
    const recorded = await cozy.request('session-observation', jobSignal, entry).catch((error) => {
      if (jobSignal.aborted || error instanceof CozyRateLimitError ||
          error instanceof CozyRequestError && error.status < 500) throw error;
      return cozy.request('session-observation', jobSignal, entry);
    });
    const recordedAt = Date.parse(recorded.recordedAt);
    if (!Number.isFinite(recordedAt)) throw new Error('Invalid Cozy journal result');
    lastRecorded = Date.now();
    nextWrite = localDeadline(recorded.nextRequestAt, recorded.serverTime) ?? (lastRecorded + interval());
    observations += 1;
    log(`Observation ${observations} recorded (${value.action})`);
  }

  try {
    while (!signal.aborted && observations < maxCycles) {
      if (fatal) throw fatal;
      if (Date.now() >= nextHeartbeat) {
        try {
          await heartbeat();
        } catch (error) {
          if (signal.aborted) break;
          invalidateWork();
          if (authRejected(error) || error instanceof CozyRequestError && [400, 404, 409].includes(error.status)) {
            throw new Error('Cozy declined this observation connection');
          }
          log('Cozy observation connection is temporarily unavailable');
          nextHeartbeat = Date.now() + (error instanceof CozyRateLimitError
            ? Math.max(heartbeatInterval, retryDelay(error)) : heartbeatInterval);
          await sleep(heartbeatInterval, undefined, { signal }).catch(() => undefined);
          continue;
        }
      }
      if ((maxCycles !== Infinity && control?.sessionLoop.state === 'stopped') ||
          (control?.sessionLoop.state === 'running' && !control.enabled)) break;
      if (control?.enabled) {
        const now = Date.now();
        const jobSignal = AbortSignal.any([signal, turn.signal]);
        if (now >= Math.max(nextRead, marketRetryAt) && !contextTask) {
          nextRead = now + interval();
          contextTask = sampleMarket(cozy, jobSignal).then((sample) => {
            if (!jobSignal.aborted) {
              nextRead = sample.nextRead ?? nextRead;
              latest = sample;
              recent = [...recent.slice(-3), sample];
            }
          }).catch((error) => {
            if (jobSignal.aborted) return;
            if (error instanceof CozyRateLimitError) {
              marketRetryAt = Date.now() + retryDelay(error);
              nextRead = Math.max(nextRead, marketRetryAt);
              latest = undefined;
              recent = [];
              return;
            }
            failed(error, 'Cozy market context could not be collected');
          }).finally(() => { contextTask = undefined; });
        }
        if (latest && latest.startedAt < lastRecorded) latest = undefined;
        if (!analysisTask && latest && latest.context.revision === control.revision &&
            now >= Math.max(nextWrite, latest.nextWrite ?? 0)) {
          const sample = latest;
          latest = undefined;
          if (sample.context.sessionObservation?.enabled) {
            analysisTask = analyze(sample, control.sessionLoop.version, jobSignal).catch((error) => {
              if (jobSignal.aborted) return;
              if (error instanceof CozyRateLimitError) {
                nextWrite = Math.max(nextWrite, Date.now() + retryDelay(error));
                return;
              }
              failed(error, 'Codex observation did not finish');
            }).finally(() => { analysisTask = undefined; });
          }
        }
      }
      await sleep(125, undefined, { signal }).catch(() => undefined);
    }
    return { observations };
  } finally {
    invalidateWork();
    await Promise.allSettled([contextTask, analysisTask]);
    if (control) {
      await cozy.request('session-heartbeat', new AbortController().signal, { runId, finished: true }).catch(() => undefined);
    }
  }
}
