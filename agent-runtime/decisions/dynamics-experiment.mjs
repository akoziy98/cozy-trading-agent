import { performance } from 'node:perf_hooks';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { readContextBody } from '../agent-market-context.mjs';
import { isCozyProfileToken, readCozyOrigin } from '../cozy-credentials.mjs';
import { uuid } from '../state.mjs';
import { collectDynamicsMarket, createDynamicsHistory } from './dynamics-market.mjs';
import { compileDynamicsProgram, dynamicsProgramSchema, dynamicsReversalProgramSchema, referenceDynamicsProgram } from './dynamics-rules.mjs';
import { confirmDynamicsContext, dynamicsChoiceSchema, prepareDynamicsDecision, resolveDynamicsChoice,
  withDynamicsContextReason } from './dynamics-shortlist.mjs';
import { createUsageMeter } from './usage.mjs';

const compileInstructions = [
  'Compile the supplied published Cozy strategy into the version 1 Dynamics rule program defined by the output schema.',
  'Use exactly three chronological snapshots for continuation. `minActivity` is MinActivity, `minDeviation` is MinActivityDeviation,',
  '`maxLastMovePct` is MaxLastMovePct. `reversal` stays false when AllowReversal is 0.',
  '`targetNetPct` is TakeProfitPct, `roundTripFeePct` is RoundTripFeePct, `relaxAfterSeconds` is targetHoldSeconds.',
  'Use the actual configured numbers and output only the structured program. Do not generate source code or use tools.',
].join(' ');
const compileContextInstructions = [
  'Compile the supplied published Cozy strategy into version 2 of the Dynamics rule program defined by the output schema.',
  'Use exactly three chronological snapshots for the initial signal. `reversal` is true because AllowReversal is 1.',
  '`minActivity` is MinActivity, `minDeviation` is MinActivityDeviation, `maxLastMovePct` is MaxLastMovePct,',
  'and `minReversalBouncePct` is MinReversalBouncePct. The local rule engine verifies candle context after the initial signal.',
  '`targetNetPct` is TakeProfitPct, `roundTripFeePct` is RoundTripFeePct, `relaxAfterSeconds` is targetHoldSeconds.',
  'Use the actual configured numbers and output only the structured program. Do not generate source code or use tools.',
].join(' ');
const rankInstructions = [
  'Select one candidateId from the supplied shortlisted continuation signals, or null to abstain.',
  'Use only these verified facts. Compare both price steps, the recent activity and the deviation from its baseline.',
  'Return the structured choice only. This is an analytical suggestion. Do not execute trades.',
].join(' ');
const rankContextInstructions = [
  'Select one candidateId from the supplied shortlisted signals, or null to abstain.',
  'Use only these verified facts. Compare the classified setup (continuation or reversal), price steps, recent activity, and deviation.',
  'The marketContext summarizes closed one-minute candles: 15- and 60-minute trends and ATR are percentages,',
  'levelDistanceAtr is positive beyond the confirmed level in the signal direction, and bouncePct is available for reversals.',
  'Use turnoverRatio5m as supplementary context when available. It compares mean quote volume over the latest five minutes with the preceding ten.',
  'Return the structured choice only. Do not change the supplied direction or setup and do not execute trades.',
].join(' ');

const noSignal = new AbortController().signal;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const validTime = (value) => Number.isSafeInteger(value) && value > 0;
const maxTime = (values) => values.reduce((latest, value) => validTime(value) && value > latest ? value : latest, 0);
const marketFailureReasons = {
  snapshotChanged: 'Снимок обновился между страницами. Полная выборка за этот цикл не подтверждена.',
  revisionChanged: 'Опубликованная ревизия изменилась во время проверки.',
  incomplete: 'Cozy не подтвердил полный снимок скринера.',
  unavailable: 'Не удалось прочитать свежие данные Cozy.',
  unsupportedScreener: 'Для эксперимента нужна одна настроенная выборка.',
};

export function createDynamicsReadClient({ agentId, origin, token, fetch: fetchImpl = globalThis.fetch }) {
  if (!uuid.test(agentId ?? '') || !isCozyProfileToken(token) || typeof fetchImpl !== 'function') {
    throw new TypeError('Expected a Cozy agent UUID and an owner profile token');
  }
  const endpoint = `${readCozyOrigin(origin)}/api/agent/v1/agents/${agentId}`;

  async function get(suffix, signal = noSignal) {
    try {
      const response = await fetchImpl(endpoint + suffix, {
        method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error();
      }
      const payload = await readContextBody(response);
      if (!suffix && JSON.stringify(payload?.agent?.active?.config ?? {}).includes(token)) throw new Error();
      return payload;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw new Error('Could not read the Dynamics experiment data from Cozy', { cause: error?.name });
    }
  }

  return {
    async readAgent(signal) { return (await get('', signal))?.agent; },
    readPage({ screener, offset, limit, signal }) {
      const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
      if (screener !== undefined) query.set('screener', screener);
      return get(`/market-context?${query}`, signal);
    },
  };
}

function compilerInput(config, revision) {
  const { name, strategy, entryCriteria, exitCriteria, checkIntervalSeconds, targetHoldSeconds, customParameters } = config;
  return { revision, config: { name, strategy, entryCriteria, exitCriteria, checkIntervalSeconds, targetHoldSeconds, customParameters } };
}

export function createDynamicsStats(revision) {
  return {
    revision, cycles: 0, marketReads: 0, completeScans: 0, maxRowsExamined: 0,
    modelCalls: { compile: 0, rank: 0 }, bytes: { compile: 0, maxRank: 0 }, modelUsage: [], actions: {},
  };
}

async function ask({ phase, contextual, signal, input, createModel, stats, onUsage, onModelAttempt, onModelStart, onModelUsage }) {
  const isCompile = phase === 'compile';
  if (typeof createModel !== 'function') throw new TypeError('Expected a model transport for the Dynamics experiment');
  signal.throwIfAborted();
  const meter = createUsageMeter();
  const inputBytes = bytes(input);
  if (isCompile) stats.bytes.compile = inputBytes;
  else stats.bytes.maxRank = Math.max(stats.bytes.maxRank, inputBytes);
  const instructions = isCompile ? (contextual ? compileContextInstructions : compileInstructions) :
    (contextual ? rankContextInstructions : rankInstructions);
  const outputSchema = isCompile ? (contextual ? dynamicsReversalProgramSchema : dynamicsProgramSchema) : dynamicsChoiceSchema;
  const turn = await createModel({ phase, instructions, outputSchema, onUsage: (event) => {
      meter.accept(event);
      onUsage?.(event);
    } });
  const startedAt = performance.now();
  stats.modelCalls[phase]++;
  try {
    const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(isCompile ? 45_000 : 15_000)]);
    if (onModelAttempt) {
      try { void Promise.resolve(onModelAttempt()).catch(() => undefined); }
      catch { /* Telemetry does not gate decisions. */ }
    }
    const result = await turn.decide(input, turnSignal, { onModelStart, onModelUsage });
    turnSignal.throwIfAborted();
    return result;
  } finally {
    stats.modelUsage.push({ phase, latencyMs: Math.round(performance.now() - startedAt), ...meter.summary(1) });
    await turn.close();
  }
}

export async function prepareDynamicsProgram({ config, revision, usePreset, createModel, stats, signal, onUsage, onModelStart, onModelUsage }) {
  if (config?.customIndicators?.length) throw new Error('The Dynamics rule experiment does not support custom indicators');
  // This checks supported settings before opening a model session. The response is checked again by the compiler.
  const expected = referenceDynamicsProgram(config);
  const raw = usePreset ? expected : await ask({ phase: 'compile', contextual: expected.version === 2, signal,
    input: compilerInput(config, revision), createModel, stats, onUsage, onModelStart, onModelUsage });
  return compileDynamicsProgram(raw, config);
}

export async function decideDynamicsFrame({ compiled, frame, stats, signal = noSignal, now, createModel, usePreset, readCandles,
  onUsage, onModelAttempt, onModelStart, onModelUsage }) {
  let prepared = prepareDynamicsDecision(compiled, { ...frame, nowMs: now() });
  if (prepared.action === 'confirmContext') prepared = await confirmDynamicsContext(compiled, prepared, { readCandles, signal, now });
  if (prepared.action !== 'choose') return prepared;
  if (usePreset) return { ...prepared, action: 'wait', source: 'rules', code: 'rankingDisabled',
    reason: withDynamicsContextReason('Несколько кандидатов прошли правила. Модель сравнения отключена в контрольном режиме.', prepared) };
  const { screener, coverage, shortlist } = prepared;
  const input = { revision: stats.revision, screener, coverage, shortlist };
  try {
    const raw = await ask({ phase: 'rank', contextual: compiled.program?.version === 2, signal, input, createModel, stats,
      onUsage, onModelAttempt, onModelStart, onModelUsage });
    return resolveDynamicsChoice(prepared, raw, now());
  } catch {
    if (signal.aborted) throw signal.reason;
    return { ...prepared, action: 'wait', source: 'rules', code: 'rankingUnavailable',
      reason: withDynamicsContextReason('Модель не вернула подтверждённый выбор из списка.', prepared) };
  }
}

export async function runDynamicsExperiment({ agentId, client, cycles = 5, usePreset = false, createModel, readCandles,
  signal = noSignal, now = Date.now, sleep = (ms, pauseSignal) => sleepFor(ms, undefined, { signal: pauseSignal }),
  collectMarket = collectDynamicsMarket, history = createDynamicsHistory(), onEvent = () => {} }) {
  if (!uuid.test(agentId ?? '') || !Number.isSafeInteger(cycles) || cycles < 1 || cycles > 120 ||
      typeof client?.readAgent !== 'function' || typeof client?.readPage !== 'function') {
    throw new TypeError('Expected a valid read-only Dynamics experiment configuration');
  }
  const agent = await client.readAgent(signal);
  const { revision, config } = agent?.active ?? {};
  if (agent?.id !== agentId || !validTime(revision) || config?.mode !== 'trade' ||
      !Number.isSafeInteger(config.checkIntervalSeconds) || config.checkIntervalSeconds < 1 || config.checkIntervalSeconds > 3600) {
    throw new Error('Expected a published trade strategy for the Dynamics experiment');
  }
  const stats = createDynamicsStats(revision);
  const compiled = await prepareDynamicsProgram({ config, revision, usePreset, createModel, stats, signal });
  onEvent({ event: 'program', revision, origin: usePreset ? 'preset' : 'model', program: compiled.program });
  for (let cycle = 1; cycle <= cycles && !signal.aborted; cycle++) {
    const startedAt = performance.now();
    let frame, decision, stop;
    try {
      const market = await collectMarket({ agentId, revision, config, signal, readPage: (page) => {
        stats.marketReads++;
        return client.readPage(page);
      } });
      frame = history.push(market, now());
      if (frame.coverage.complete) stats.completeScans++;
      stats.maxRowsExamined = Math.max(stats.maxRowsExamined, frame.coverage.examined);
    } catch (error) {
      if (signal.aborted) break;
      stop = error?.code === 'revisionChanged';
      const code = Object.hasOwn(marketFailureReasons, error?.code) ? error.code : 'unavailable';
      decision = { action: 'wait', source: 'rules', code, reason: marketFailureReasons[code] };
    }
    if (frame) {
      try {
        decision = await decideDynamicsFrame({ compiled, frame: { ...frame, positions: [], entriesAllowed: true, accountStatus: 'market-only' },
          stats, signal, now, createModel, usePreset, readCandles });
      } catch (error) { if (signal.aborted) break; else throw error; }
    }
    stats.cycles++;
    stats.actions[decision.action] = (stats.actions[decision.action] ?? 0) + 1;
    onEvent({ event: 'decision', cycle, revision, marketOnly: true, marketCoverage: frame?.coverage,
      elapsedMs: Math.round(performance.now() - startedAt), ...decision });
    if (stop) return { status: 'revisionChanged', ...stats };
    if (cycle < cycles && !signal.aborted) {
      const delay = Math.max(100, config.checkIntervalSeconds * 1000 - (performance.now() - startedAt));
      try { await sleep(delay, signal); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }
  return { status: signal.aborted ? 'interrupted' : stats.completeScans ? 'completed' : 'noCompleteScan', ...stats };
}

function replayPoint({ metrics, metricTimes } = {}) {
  if (!metrics || !metricTimes) return {};
  return { price: metrics.current_price, activity: metrics.market_din, deviation: metrics.dev_din, impulse: metrics.delta_mp,
    priceAtMs: metricTimes.current_price,
    activityAtMs: metricTimes.market_din === metricTimes.dev_din && metricTimes.market_din === metricTimes.delta_mp
      ? metricTimes.market_din : undefined };
}

export async function replayDynamicsSnapshot(snapshot, { nowMs, usePreset = false, createModel, readCandles, signal = noSignal } = {}) {
  const { revision, config, screeners, positions } = snapshot ?? {};
  if (!validTime(revision) || screeners?.length !== 1 || !Array.isArray(screeners[0].rows) || !Array.isArray(positions)) {
    throw new TypeError('Expected one recorded Dynamics screener and its position array');
  }
  const { rows, name: screener, coverage: savedCoverage } = screeners[0];
  const history = rows.map((row) => ({ symbol: row.symbol, points: [...(row.history ?? []).slice(-2), row].map(replayPoint) }));
  const recordedTimes = history.flatMap(({ points }) => points.flatMap(({ priceAtMs, activityAtMs }) => [priceAtMs, activityAtMs]));
  const capturedAtMs = nowMs ?? maxTime([...recordedTimes, ...positions.map((position) => position?.asOfMs)]);
  if (!validTime(capturedAtMs) || !Number.isSafeInteger(savedCoverage?.total) || savedCoverage.total < rows.length ||
      !Number.isSafeInteger(savedCoverage.examined) || savedCoverage.examined < rows.length || savedCoverage.examined > savedCoverage.total) {
    throw new TypeError('Expected recorded timestamps and screener coverage');
  }
  const stats = createDynamicsStats(revision);
  const compiled = await prepareDynamicsProgram({ config, revision, usePreset, createModel, stats, signal });
  const observedCandidates = history.flatMap(({ symbol, points }) => {
    const candidate = compiled.entry(points, capturedAtMs);
    return candidate ? [{ symbol, ...candidate }] : [];
  });
  const coverage = { examined: savedCoverage.examined, total: savedCoverage.total,
    complete: savedCoverage.candidatesComplete === true && rows.length === savedCoverage.total };
  const frame = { screener, coverage, rows: history, positions,
    accountStatus: positions.length || snapshot.accountStatus === 'ready' ? 'ready' : 'market-only',
    entriesAllowed: snapshot.entriesAllowed === true };
  const decision = await decideDynamicsFrame({ compiled, frame, stats, signal, now: () => capturedAtMs, createModel, usePreset, readCandles });
  return { program: compiled.program, capturedAtMs, coverage, observedCandidates, decision, ...stats };
}
