import assert from 'node:assert/strict';
import test from 'node:test';
import { createDynamicsLiveAdapter } from './dynamics-live-adapter.mjs';
import { referenceDynamicsProgram } from './dynamics-rules.mjs';

const agentId = 'c288b0f3-e6c9-495f-b1da-9cd45b67112e';
const revision = 22;
const tick = 1_798_500_000_000;
const screener = 'Скринер';
const config = {
  name: 'Динамика 2', mode: 'trade', environment: 'mainnet', strategy: 'Оцени продолжение движения.',
  entryCriteria: 'Проверь три замера.', exitCriteria: 'Проверь чистую цель прибыли.',
  screenerConfigs: [{ name: screener, config: { schemaVersion: 1, exchange: 'bybit', market: 'linear' } }],
  checkIntervalSeconds: 10, targetHoldSeconds: 300,
  customParameters: [['MinActivity', 50], ['MinActivityDeviation', 0.5], ['MaxLastMovePct', 1.5], ['AllowReversal', 0],
    ['RoundTripFeePct', 0.2], ['TakeProfitPct', 2]].map(([name, value]) => ({ name, value })),
};
const account = { environment: 'mainnet', ready: true, positions: [], privateData: 'never-copy' };
const position = { ownerAgentId: agentId, symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy',
  openedAtMs: tick - 300_000, entryPrice: '100', size: '1', unrealizedPnlUsdt: '0.2' };
const context = { agentId, revision, config };
const point = (index) => ({ price: 100 + index, activity: 55 + index, deviation: 0.7, impulse: 0.6,
  priceAtMs: tick + (index - 2) * 10_000, activityAtMs: tick + (index - 2) * 10_000 });

function frame(...symbols) {
  return { screener, coverage: { complete: true, total: symbols.length, examined: symbols.length },
    rows: symbols.map((symbol) => ({ symbol, points: [0, 1, 2].map(point) })) };
}

function setup({ rank, program = referenceDynamicsProgram(config), readCandles } = {}) {
  let time = tick;
  const calls = [], events = [], pushes = [], usage = [];
  const adapter = createDynamicsLiveAdapter({ agentId }, {
    now: () => time, readCandles, history: { push(current) { pushes.push(current); return current.frame; } },
    createModel({ phase }) {
      return { async decide(input, signal, callbacks) {
        assert(!signal.aborted);
        calls.push({ phase, input });
        callbacks.onModelStart?.();
        callbacks.onModelUsage?.(23);
        return phase === 'compile' ? program : rank;
      }, async close() { events.push(phase); } };
    },
  });
  return { adapter, calls, events, pushes, usage, setTime(value) { time = value; },
    prepare(overrides = {}) { return adapter.prepare({ revision, config, ...overrides }); },
    decide(market, overrides = {}) {
      return adapter.decide({ context: market, account, accountAsOfMs: time, entriesAllowed: true,
        onModelStart: () => usage.push('start'), onModelUsage: (tokens) => usage.push(tokens), ...overrides });
    } };
}

function screen(...symbols) {
  return { ...context, market: { snapshotStatus: 'fresh', asOfMs: tick }, frame: frame(...symbols) };
}

test('prepares once, shares a sampled frame and creates a deterministic continuation proposal', async () => {
  const x = setup();
  await Promise.all([x.prepare(), x.prepare()]);
  const market = screen('BTCUSDT');
  assert.equal(x.adapter.sample({ context: market }), true);
  const decision = await x.decide(market);
  assert.deepEqual(x.calls.map(({ phase }) => phase), ['compile']);
  assert.deepEqual(x.events, ['compile']);
  assert.equal(x.pushes.length, 1);
  assert.deepEqual({ ...decision, reason: null }, { action: 'open', symbol: 'BTCUSDT', screener,
    direction: 'long', setup: 'continuation', requiredMetrics: ['current_price', 'market_din', 'dev_din', 'delta_mp'], reason: null });
  assert.equal(x.adapter.revalidateDecision(decision), true);
  assert.equal(x.adapter.revalidateDecision({ ...decision }), false);
  x.setTime(tick + 30_001);
  assert.equal(x.adapter.revalidateDecision(decision), false);
});

test('ranks only verified candidates with compact model input and refuses forged or unsupported programs', async () => {
  const x = setup({ rank: { candidateId: 'ETHUSDT:long' } });
  await x.prepare({ onModelStart: () => x.usage.push('compile') });
  assert.equal((await x.decide(screen())).action, 'wait');
  assert.equal((await x.decide(screen('BTCUSDT', 'ETHUSDT'), { entriesAllowed: false })).action, 'wait');
  assert.equal((await x.decide(screen('BTCUSDT', 'ETHUSDT'), { account: { ...account, ready: false } })).action, 'wait');
  assert.equal((await x.decide(screen('BTCUSDT', 'ETHUSDT'))).symbol, 'ETHUSDT');
  assert.deepEqual(x.usage, ['compile', 'start', 23]);
  assert.deepEqual(x.calls.map(({ phase }) => phase), ['compile', 'rank']);
  assert.doesNotMatch(JSON.stringify(x.calls[1].input), /never-copy|entryCriteria|points|ownerAgentId/);
  assert.deepEqual(x.calls[1].input.shortlist.map(({ symbol }) => symbol), ['BTCUSDT', 'ETHUSDT']);
  assert.equal((await x.decide({ ...screen('BTCUSDT'), revision: 23 })).action, 'wait');
  const invalid = setup({ program: {} });
  await assert.rejects(invalid.prepare(), /program/i);
  assert.equal((await invalid.decide(screen('BTCUSDT'))).action, 'wait');
});

test('can close an exact owned position independently of market coverage and pins eligibility to a fresh final read', async () => {
  const x = setup();
  await x.prepare();
  const liveAccount = { ...account, positions: [position] };
  const result = await x.decide(context, { account: liveAccount, entriesAllowed: false });
  assert.deepEqual({ ...result, reason: null }, { action: 'close', symbol: 'BTCUSDT', screener, direction: 'long',
    setup: null, requiredMetrics: [], reason: null, positionIdx: 1, exposedSide: 'Buy',
    profitExit: { targetNetPct: 0, roundTripFeePct: 0.2 } });
  assert.equal(x.adapter.revalidateDecision(result), true);
  const current = { account: liveAccount, accountAsOfMs: tick, nowMs: tick };
  assert.equal(x.adapter.revalidateAccountExit(result, current), true);
  assert.equal(x.adapter.revalidateAccountExit({ ...result }, current), false);
  assert.equal(x.adapter.revalidateAccountExit(result, { ...current, nowMs: tick + 5_001 }), false);
  assert.equal(x.adapter.revalidateAccountExit(result, { ...current, manualScopes: [position] }), false);
  for (const change of [{ ownerAgentId: 'foreign' }, { side: 'Sell' }, { positionIdx: 0 }, { size: '2' },
    { openedAtMs: tick - 299_000 }, { entryPrice: '101' }]) {
    assert.equal(x.adapter.revalidateAccountExit(result, { ...current, account: { ...account,
      positions: [{ ...position, ...change }] } }), false);
  }
  assert.equal((await x.decide(context, { account: liveAccount, manualScopes: [position] })).action, 'wait');
  assert.deepEqual(x.calls.map(({ phase }) => phase), ['compile']);
});

test('carries the target to the broker before relaxation and leaves final PnL verification to executable pricing', async () => {
  const x = setup();
  await x.prepare();
  const younger = { ...position, openedAtMs: tick - 299_999, unrealizedPnlUsdt: '3' };
  const close = await x.decide(context, { account: { ...account, positions: [younger] } });
  assert.equal(close.action, 'close');
  assert.deepEqual(close.profitExit, { targetNetPct: 2, roundTripFeePct: 0.2 });
  assert(Object.isFrozen(close.profitExit));
  const current = { ...account, positions: [{ ...younger, unrealizedPnlUsdt: '-1' }] };
  assert.equal(x.adapter.revalidateAccountExit(close, { account: current, accountAsOfMs: tick, nowMs: tick }), true);
  assert.equal(x.adapter.revalidateAccountExit(close, { account: current, accountAsOfMs: tick - 1, nowMs: tick }), false);
});

const reversalConfig = { ...config, customParameters: [
  ...config.customParameters.map((parameter) => parameter.name === 'AllowReversal' ? { ...parameter, value: 1 } : parameter),
  { name: 'MinReversalBouncePct', value: 0.2 },
] };

test('requires a verified candle window before a contextual proposal can reach trading', async () => {
  const reads = [];
  const x = setup({ program: referenceDynamicsProgram(reversalConfig), readCandles(request) {
    reads.push(request);
    throw new Error('incomplete history');
  } });
  await x.prepare({ config: reversalConfig });
  const market = { ...screen('BTCUSDT'), config: reversalConfig };
  const result = await x.decide(market);
  assert.equal(result.action, 'wait');
  assert.deepEqual(reads.map(({ symbol, asOfMs }) => [symbol, asOfMs]), [['BTCUSDT', tick]]);
  assert.deepEqual(x.calls.map(({ phase }) => phase), ['compile']);
});

test('preserves a confirmed reversal as the entry setup in a guarded live proposal', async () => {
  const reads = [];
  const minute = 60_000;
  const end = Math.floor(tick / minute) * minute;
  const x = setup({ program: referenceDynamicsProgram(reversalConfig), readCandles(request) {
    reads.push(request);
    return Array.from({ length: 60 }, (_, index) => {
      const close = index < 55 ? 106 - index / 10 : 100.05;
      return { openTimeMs: end - (60 - index) * minute, open: close, close,
        high: close + 0.05, low: close - 0.05, quoteVolume: 1_000 };
    });
  } });
  await x.prepare({ config: reversalConfig });
  const market = { ...screen('BTCUSDT'), config: reversalConfig };
  market.frame.rows[0].points = [100.08, 100.16, 100.21].map((price, index) => ({ ...point(index), price }));
  const result = await x.decide(market);
  assert.equal(result.action, 'open');
  assert.equal(result.setup, 'reversal');
  assert.equal(result.direction, 'long');
  assert.match(result.reason, /разворот/iu);
  assert.equal(x.adapter.revalidateDecision(result), true);
  assert.deepEqual(reads.map(({ symbol, asOfMs }) => [symbol, asOfMs]), [['BTCUSDT', tick]]);
  assert.deepEqual(x.calls.map(({ phase }) => phase), ['compile']);
});
