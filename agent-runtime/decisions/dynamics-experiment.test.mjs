import assert from 'node:assert/strict';
import test from 'node:test';
import { createDynamicsReadClient, createDynamicsStats, decideDynamicsFrame, prepareDynamicsProgram,
  replayDynamicsSnapshot, runDynamicsExperiment } from './dynamics-experiment.mjs';

const agentId = 'c288b0f3-e6c9-495f-b1da-9cd45b67112e';
const tick = 1_798_500_000_000;
const config = {
  name: 'Динамика 2', mode: 'trade', environment: 'mainnet', strategy: 'Оцени продолжение движения.',
  entryCriteria: 'Проверь три замера, оба роста и пороги параметров.', exitCriteria: 'После цели закрывай либо покрывай комиссии после 300 секунд.',
  checkIntervalSeconds: 10, targetHoldSeconds: 300, limits: { maxLossUsdt: 5, maxHoldSeconds: 86_400 },
  customParameters: [ ['MinActivity', 50], ['MinActivityDeviation', 0.5], ['MaxLastMovePct', 1.5], ['AllowReversal', 0],
    ['RoundTripFeePct', 0.2], ['TakeProfitPct', 2] ].map(([name, value]) => ({ name, value })),
};
const program = { version: 1, entry: { samples: 3, minActivity: 50, minDeviation: 0.5, maxLastMovePct: 1.5, reversal: false },
  exit: { targetNetPct: 2, roundTripFeePct: 0.2, relaxAfterSeconds: 300 } };
const points = (price = 100) => [0, 1, 2].map((i) => ({ price: price + i, activity: 55 + i, deviation: 0.6, impulse: 0.4,
  priceAtMs: tick - (2 - i) * 10_000, activityAtMs: tick - (2 - i) * 10_000 }));
const frame = (...rows) => ({ screener: 'Скринер', coverage: { complete: true, examined: rows.length, total: rows.length }, rows });
const btc = { symbol: 'BTCUSDT', points: points() };
const eth = { symbol: 'ETHUSDT', points: points() };

const v2 = { version: 2, entry: { ...program.entry, reversal: true, minReversalBouncePct: 0.2 }, exit: program.exit };
const reversalConfig = { ...config, customParameters: [
  ...config.customParameters.map((param) => param.name === 'AllowReversal' ? { ...param, value: 1 } : param),
  { name: 'MinReversalBouncePct', value: 0.2 },
] };

function contextualFrame(symbols, classify, options = {}) {
  const rows = symbols.map((symbol, i) => ({ symbol, points: [60 + i] }));
  return {
    compiled: { program: v2,
      entry([activity]) { return { direction: 'long', price: 99, previousPrice: 98, priceStepsPct: [0.2, 0.3],
        lastMovePct: 0.3, activity, deviation: 0.6, impulse: 0.7, priceAtMs: tick - 20,
        activityAtMs: tick - 30, expiresAtMs: tick + 10_000 }; },
      exit() { return { action: 'close', code: 'netTarget', netPct: 2.3 }; }, classifyEntry: classify },
    frame: { ...frame(...rows), accountStatus: 'ready', positions: [], entriesAllowed: true },
    stats: createDynamicsStats(22), now: () => tick, signal: new AbortController().signal,
    createModel: assert.fail,
    ...options,
  };
}

function confirm(entry, setup = 'continuation') {
  return { ...entry, setup, marketContext: { candleEndMs: tick - 60_000, trend15Pct: 0.7,
    trend60Pct: 1.4, atrPct: 0.5, level: 99, levelDistanceAtr: 0.3, bouncePct: setup === 'reversal' ? 0.4 : null,
    turnoverRatio5m: setup === 'reversal' ? 2.5 : Infinity } };
}

test('selects the v2 compiler schema with a reversal threshold only for an explicitly enabled revision', async () => {
  for (const [cfg, expected] of [[config, program], [reversalConfig, v2]]) {
    let compile;
    const compiled = await prepareDynamicsProgram({ config: cfg, revision: 22, stats: createDynamicsStats(22),
      signal: new AbortController().signal, createModel(request) {
        compile = request;
        return { async decide() { return expected; }, async close() {} };
      } });
    assert.deepEqual(compiled.program, expected);
    assert.equal(compile.outputSchema.properties.entry.properties.minReversalBouncePct !== undefined, expected.version === 2);
    assert.equal(compile.instructions.includes('MinReversalBouncePct'), expected.version === 2);
  }
});

test('ranks at most five confirmed contextual candidates after eight activity-ordered reads with at most four concurrent', async () => {
  const symbols = 'A B C D E F G H I J'.split(' ').map((letter) => letter + 'USDT');
  const reads = [];
  let concurrent = 0, peak = 0, rank;
  const cycle = contextualFrame(symbols, (entry, [symbol]) => {
    assert.equal(entry.previousPrice, 98);
    return symbol === 'JUSDT' ? undefined : confirm(entry, symbol === 'IUSDT' ? 'reversal' : 'continuation');
  }, {
    async readCandles({ symbol, asOfMs, signal }) {
      assert.equal(asOfMs, tick - 20);
      assert(signal instanceof AbortSignal);
      reads.push(symbol);
      peak = Math.max(peak, ++concurrent);
      await Promise.resolve();
      concurrent--;
      return [symbol];
    },
    createModel({ phase, instructions }) {
      assert.equal(phase, 'rank');
      assert.match(instructions, /reversal/);
      assert.match(instructions, /turnoverRatio5m/);
      return { async decide(input) { rank = input; return { candidateId: 'IUSDT:long' }; }, async close() {} };
    },
  });
  const decision = await decideDynamicsFrame(cycle);
  assert.deepEqual(reads, symbols.toReversed().slice(0, 8));
  assert.equal(peak, 4);
  assert.deepEqual(rank.shortlist.map(({ symbol }) => symbol), 'I H G F E'.split(' ').map((letter) => letter + 'USDT'));
  assert.equal(rank.shortlist[0].setup, 'reversal');
  assert.equal(rank.shortlist[0].marketContext.bouncePct, 0.4);
  assert.equal(rank.shortlist[0].marketContext.turnoverRatio5m, 2.5);
  assert.equal(rank.shortlist[1].marketContext.turnoverRatio5m, null);
  assert.doesNotMatch(JSON.stringify(rank), /previousPrice|candle(s|Data)/i);
  assert.equal(decision.action, 'open');
  assert.equal(decision.setup, 'reversal');
  assert.match(decision.reason, /разворот.*отскок/iu);
  assert.match(decision.reason, /оборот.+2[,.]5/iu);
  assert.equal(decision.counts.contextUnconfirmed, 1);
});

test('routes one contextual signal deterministically and excludes unavailable, changed or stale entries', async () => {
  let clock = tick;
  const cycle = contextualFrame(['AUSDT', 'BUSDT', 'CUSDT'], (entry, [symbol]) => symbol === 'CUSDT' ?
    { ...confirm(entry), direction: 'short' } : confirm(entry), {
    now: () => clock,
    async readCandles({ symbol }) {
      if (symbol === 'AUSDT') throw new Error('test data unavailable');
      return [symbol];
    },
  });
  const chosen = await decideDynamicsFrame(cycle);
  assert.equal(chosen.symbol, 'BUSDT');
  assert.equal(chosen.setup, 'continuation');
  assert.equal(chosen.source, 'rules');
  assert.equal(chosen.counts.contextUnavailable, 1);
  assert.equal(chosen.counts.contextUnconfirmed, 1);
  const stale = await decideDynamicsFrame({ ...cycle, async readCandles({ symbol }) {
    clock = tick + 10_001;
    return [symbol];
  } });
  assert.equal(stale.action, 'wait');
  assert.equal(stale.counts.contextExpired, 3);
  assert.match(stale.reason, /устарел/iu);
});

test('a contextual cycle keeps account exits independent of hands-off candle confirmation', async () => {
  const cycle = contextualFrame(['AUSDT'], assert.fail, { readCandles: assert.fail });
  cycle.frame.positions = [{ symbol: 'BUSDT', direction: 'long', positionIdx: 0 }];
  assert.equal((await decideDynamicsFrame(cycle)).action, 'close');
  cycle.frame.positions = [];
  const waiting = await decideDynamicsFrame({ ...cycle, readCandles: undefined });
  assert.equal(waiting.action, 'wait');
  assert.equal(waiting.counts.contextUnavailable, 1);
  assert.match(waiting.reason, /нет свечей/iu);
});

test('a cancelled context read cannot rank or open a trade', async () => {
  const controller = new AbortController();
  const request = contextualFrame(['AUSDT', 'BUSDT'], assert.fail, {
    signal: controller.signal,
    async readCandles({ signal }) {
      assert.equal(signal, controller.signal);
      controller.abort();
      signal.throwIfAborted();
    },
  });
  await assert.rejects(decideDynamicsFrame(request), { name: 'AbortError' });
});

test('historical replay sends the signal time to the candle reader and confirms only closed bars available then', async () => {
  const candleMinute = 60_000;
  const sourceAt = tick - 20;
  const candleEndMs = Math.floor(sourceAt / candleMinute) * candleMinute;
  const bars = Array.from({ length: 60 }, (_, i) => {
    const price = i < 55 ? 106 - i * 0.1 : 100.05;
    return { openTimeMs: candleEndMs - (60 - i) * candleMinute, open: price, close: price,
      high: Number((price + 0.05).toFixed(4)), low: Number((price - 0.05).toFixed(4)), quoteVolume: 1_000 };
  });
  const recorded = [100.08, 100.16, 100.2].map((current_price, i) => {
    const observed = sourceAt - (2 - i) * 10_000;
    return { metrics: { current_price, market_din: 55 + i, dev_din: 0.6, delta_mp: 0.83 },
      metricTimes: { current_price: observed, market_din: observed - 10, dev_din: observed - 10, delta_mp: observed - 10 } };
  });
  const snapshot = { revision: 22, config: reversalConfig, entriesAllowed: true, positions: [], screeners: [{ name: 'Скринер',
    coverage: { total: 1, examined: 1, candidatesComplete: true },
    rows: [{ symbol: 'BTCUSDT', ...recorded.at(-1), history: recorded.slice(0, -1) }] }] };
  const readers = (rows) => async ({ symbol, asOfMs }) => {
    assert.equal(symbol, 'BTCUSDT');
    assert.equal(asOfMs, sourceAt);
    return rows;
  };
  const result = await replayDynamicsSnapshot(snapshot, { nowMs: tick, usePreset: true, readCandles: readers(bars) });
  assert.equal(result.decision.action, 'open');
  assert.equal(result.decision.setup, 'reversal');
  assert.equal(result.decision.candidate.marketContext.candleEndMs, candleEndMs);
  assert.equal(result.decision.simulationOnly, true);
  const lookahead = await replayDynamicsSnapshot(snapshot, { nowMs: tick, usePreset: true,
    readCandles: readers([...bars.slice(0, -1), { ...bars.at(-1), openTimeMs: candleEndMs }]) });
  assert.equal(lookahead.decision.action, 'wait');
  assert.equal(lookahead.decision.counts.contextUnconfirmed, 1);
});

test('compiles once, refreshes each cycle and makes one compact ranking call only for several candidates', async () => {
  let fetches = 0;
  const calls = [], closed = [], events = [];
  const cycles = [frame(), frame(btc), frame(btc, eth)];
  const result = await runDynamicsExperiment({ agentId, cycles: 3, now: () => tick, sleep: async () => {},
    client: { async readAgent() { return { id: agentId, active: { revision: 22, config } }; }, readPage: assert.fail },
    collectMarket: async () => cycles[fetches++], history: { push: (cycle) => cycle }, onEvent: (e) => events.push(e),
    createModel({ phase }) {
      return { async decide(input) {
        calls.push({ phase, input });
        if (phase === 'compile') return program;
        return { candidateId: input.shortlist.find(({ symbol }) => symbol === eth.symbol).id };
      }, async close() { closed.push(phase); } };
    },
  });
  assert.equal(fetches, 3);
  assert.deepEqual(calls.map(({ phase }) => phase), ['compile', 'rank']);
  assert.deepEqual(closed, ['compile', 'rank']);
  assert.equal(calls[0].input.config.name, 'Динамика 2');
  assert.deepEqual(calls[1].input.shortlist.map(({ symbol }) => symbol), ['BTCUSDT', 'ETHUSDT']);
  assert.doesNotMatch(JSON.stringify(calls[1].input), /entryCriteria|sourceTimes|metricTimes|market-context/);
  const decisions = events.filter(({ event }) => event === 'decision');
  assert.deepEqual(decisions.map(({ action }) => action), ['wait', 'open', 'open']);
  assert.equal(decisions.at(-1).symbol, eth.symbol);
  assert.deepEqual(result.modelCalls, { compile: 1, rank: 1 });
  assert.equal(result.completeScans, 3);
});

test('rejects a model-compiled strategy with an altered threshold before querying the screener', async () => {
  let closed = false;
  await assert.rejects(runDynamicsExperiment({ agentId, cycles: 1,
    client: { async readAgent() { return { id: agentId, active: { revision: 22, config } }; }, readPage: assert.fail },
    collectMarket: assert.fail,
    createModel() {
      return { async decide() { return { ...program, entry: { ...program.entry, minActivity: 1 } }; }, async close() { closed = true; } };
    },
  }), /program|rule|config|match/i);
  assert(closed);
});

test('owner reader performs only signed-in GETs and constructs the existing page endpoint', async () => {
  const token = `cozy_agent_${'a'.repeat(43)}`;
  const calls = [];
  const client = createDynamicsReadClient({ agentId, origin: 'http://localhost:8080', token, fetch: async (url, opts) => {
    const request = new URL(url);
    calls.push(request);
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, `Bearer ${token}`);
    return Response.json(request.pathname.endsWith('/market-context') ? { revision: 22 } : { agent: { id: agentId } });
  } });
  assert.deepEqual(await client.readAgent(), { id: agentId });
  assert.deepEqual(await client.readPage({ screener: 'Скринер', offset: 100, limit: 100 }), { revision: 22 });
  assert.equal(calls[1].pathname.split('/').at(-1), 'market-context');
  assert.deepEqual([...calls[1].searchParams], [['offset', '100'], ['limit', '100'], ['screener', 'Скринер']]);
});

test('replay reports matching candidates on partial saved coverage but withholds a full-scan proposal', async () => {
  const [a, b, c] = points();
  const capture = ({ price, activity, deviation, impulse, priceAtMs, activityAtMs }) => ({
    metrics: { current_price: price, market_din: activity, dev_din: deviation, delta_mp: impulse },
    metricTimes: { current_price: priceAtMs, market_din: activityAtMs, dev_din: activityAtMs, delta_mp: activityAtMs },
  });
  const payload = { revision: 22, config, entriesAllowed: true, positions: [], screeners: [{ name: 'Скринер',
    coverage: { total: 141, examined: 20, selected: 1, candidatesComplete: false },
    rows: [{ symbol: 'BTCUSDT', ...capture(c), history: [capture(a), capture(b)] }] }] };
  const result = await replayDynamicsSnapshot(payload, { nowMs: tick, usePreset: true });
  assert.deepEqual(result.observedCandidates.map(({ symbol }) => symbol), ['BTCUSDT']);
  assert.equal(result.decision.action, 'wait');
  assert.equal(result.modelCalls.compile, 0);
  assert.equal(result.modelCalls.rank, 0);
});

test('a saved verified position at the fee threshold after five minutes closes without a ranking model', async () => {
  const replay = await replayDynamicsSnapshot({ revision: 22, config, entriesAllowed: false,
    positions: [{ symbol: 'BTCUSDT', positionIdx: 0, direction: 'long', entryPrice: '100', size: '1',
      unrealizedPnlUsdt: '0.2', openedAtMs: tick - 300_000, asOfMs: tick }],
    screeners: [{ name: 'Скринер', coverage: { total: 0, examined: 0, candidatesComplete: true }, rows: [] }],
  }, { usePreset: true });
  assert.equal(replay.decision.action, 'close');
  assert.equal(replay.decision.code, 'feeCovered');
  assert.equal(replay.decision.source, 'rules');
  assert.deepEqual(replay.modelCalls, { compile: 0, rank: 0 });
});
