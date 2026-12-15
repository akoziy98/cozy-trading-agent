import assert from 'node:assert/strict';
import { test } from 'node:test';
import { block58Observation, createBlock58State, decideBlock58, reduceBlock58 } from './block58-strategy.mjs';

const fiveMinutes = 300_000;
const born = 120 * fiveMinutes;
const signalTime = born + fiveMinutes * 2;
const definition = 'original-pine-inputs';
const observation = (options = {}) => ({
  at: signalTime, zoneState: 1, signal: 1, zoneBornAt: born,
  top: 2_000, bottom: 1_990, atr: 20, outside: true, ...options,
});
const read = (state, options = {}, fingerprint = definition) => reduceBlock58(state,
  { type: 'observation', definition: fingerprint, observation: observation(options) });
const decide = (state, options = {}) => decideBlock58(state, {
  now: signalTime + 1_000, revision: 1, definition, position: null, intents: [], ...options,
});
const initial = () => reduceBlock58(createBlock58State(), { type: 'recovered', at: born - 1, newBaseline: true });
const entry = (state) => ({ decisionId: 'entry-one', ...decide(state) });
const record = (state, intent, status, executions = [], flat = false) => reduceBlock58(state,
  { type: 'orderEvidence', intent, status, accepted: status !== 'rejected', executions, flat });
const opened = (state, intent, fillAt = signalTime + 1_000, qty = '0.02') => record(state, intent, 'filled', [
  { execId: 'entry-fill', qty, price: '2000', at: fillAt },
]);

test('Block 58 normalizes only confirmed Pine output with valid state and price levels', () => {
  const metrics = { B58_BAR_CLOSE_MS: signalTime, B58_STATE: 1, B58_SIGNAL: -1, B58_ZONE_BORN_MS: born,
    B58_TOP_5M: 2_000, B58_BOTTOM_5M: 1_990, B58_ATR_5M: 20, B58_OUTSIDE: 1 };
  assert.deepEqual(block58Observation(metrics), observation({ signal: -1 }));
  assert.equal(block58Observation({ ...metrics, B58_BAR_CLOSE_MS: signalTime + 1 }), null);
  assert.equal(block58Observation({ ...metrics, B58_ATR_5M: 0 }), null);
  assert.equal(block58Observation({ ...metrics, B58_TOP_5M: 1_980 }), null);
});

test('a confirmed signal can complete the same bar after an incomplete Pine reading', () => {
  const incomplete = read(initial(), { zoneState: -1, signal: 0 });
  assert.equal(decide(incomplete), null);
  assert.equal(read(incomplete, { at: signalTime - fiveMinutes }), incomplete);
  assert.equal(read(incomplete, {}, 'replacement'), incomplete);

  const completed = read(incomplete);
  assert.deepEqual(decide(completed)?.request, { side: 'Buy', price: 2_000 });
  assert.equal(read(completed, { zoneState: -1, signal: 0 }), completed);
  assert.equal(read(completed, { signal: -1 }), completed);
});

test('an incomplete bar can be repaired after recovery but cannot open before the recovery watermark', () => {
  const incomplete = read(initial(), { zoneState: -1, signal: 0 });
  const recovered = reduceBlock58(incomplete, { type: 'recovered', at: signalTime + 1 });
  const completed = read(recovered);
  assert.equal(completed.observation.zoneState, 1);
  assert.equal(decide(completed), null);
});

test('restart rejects downtime signals and admits only a new confirmed close in a verified zone', () => {
  let state = read(initial());
  state = reduceBlock58(state, { type: 'recovered', at: signalTime + 1 });
  assert.equal(decide(state), null);
  state = read(state, { at: signalTime + fiveMinutes });
  assert.equal(decide(state, { now: signalTime + fiveMinutes + 1 }).action, 'enter');
  assert.equal(decide(state, { now: signalTime + 2 * fiveMinutes }), null);
  assert.equal(decide(state, { now: signalTime + fiveMinutes - 1 }), null);
});

test('first baseline waits for a new zone and an incompatible definition cannot inherit an old zone', () => {
  let state = read(reduceBlock58(createBlock58State(), { type: 'recovered', at: born + 1, newBaseline: true }));
  assert.equal(decide(state), null);
  state = read(state, { at: signalTime + fiveMinutes, zoneBornAt: signalTime + fiveMinutes });
  assert.equal(decide(state, { now: signalTime + fiveMinutes + 1 }).action, 'enter');
  state = read(state, { at: signalTime + 2 * fiveMinutes, zoneBornAt: signalTime + fiveMinutes }, 'replacement');
  assert.equal(decide(state, { now: signalTime + 2 * fiveMinutes + 1, definition: 'replacement' }), null);
});

test('entry freezes prices, zone deadline and regime using the confirmed signal', () => {
  const state = read(initial());
  const { request, frozen } = decide(state);
  assert.deepEqual(request, { side: 'Buy', price: 2_000 });
  assert.deepEqual(frozen, {
    side: 'Buy', atr: 20, regime: 'outside', entryPrice: 2_000, takeProfitPrice: 2_040, stopPrice: 1_960,
    takeProfitMultiplier: 2, stopMultiplier: 2, definition, revision: 1, signalAt: signalTime,
    zoneBornAt: born, deadline: born + fiveMinutes * 120,
  });
  const short = decide(read(initial(), { signal: -1, outside: false }), { policy: { stopAtr: 2.5 } });
  assert.equal(short.frozen.takeProfitPrice, 1_980);
  assert.equal(short.frozen.stopPrice, 2_040);
});

test('ATR stop starts with the first full candle after entry and survives disabled Pine zone verification', () => {
  let state = read(initial());
  const intent = entry(state);
  state = opened(state, intent);
  state = reduceBlock58(state, { type: 'candles', complete: true, candles: [
    { closeAt: signalTime + fiveMinutes, low: 1_900, high: 2_000 },
  ] });
  const position = { side: 'Buy', size: '0.02' };
  assert.equal(decide(state, { position }).action, 'take_profit');
  state = read(state, { at: signalTime + 2 * fiveMinutes, zoneState: 0, signal: 0 }, 'replacement');
  state = reduceBlock58(state, { type: 'candles', complete: true, candles: [
    { closeAt: signalTime + 2 * fiveMinutes, low: 1_940, high: 2_000 },
  ] });
  const exit = decide(state, { position, now: signalTime + 2 * fiveMinutes + 1, definition: 'replacement', revision: 2 });
  assert.equal(exit.action, 'exit');
  assert.equal(exit.cause, 'atr_stop');
  assert.equal(exit.request.quantity, '0.02');
});

test('deadline and revision withdraw verified open entry before an exit or new TP can be sized', () => {
  let state = read(initial());
  const intent = entry(state);
  state = record(state, intent, 'partial', [{ execId: 'entry-piece', qty: '0.01', price: '2000', at: signalTime + 1_000 }]);
  const position = { side: 'Buy', size: '0.01' };
  assert.equal(decide(state, { position, intents: [{ ...intent, status: 'partial' }] }).cause, 'partial_entry');
  const options = { position, now: intent.frozen.deadline + 1, revision: 2 };
  assert.equal(decide(state, { ...options, intents: [{ ...intent, status: 'partial' }] }).action, 'cancel');
  assert.equal(decide(state, { ...options, intents: [{ ...intent, status: 'cancelled' }] }).cause, 'deadline');
  assert.equal(decide(read(initial()), { revision: 2, intents: [{ ...intent, status: 'working' }] }).cause, 'revision');
});

test('pure full TP verified flat grants exactly one more accepted entry on that side', () => {
  let state = read(initial());
  const intent = entry(state);
  state = opened(state, intent);
  const tp = { decisionId: 'tp-one', action: 'take_profit', cause: 'take_profit' };
  state = record(state, tp, 'filled', [{ execId: 'tp-fill', qty: '0.02', price: '2040', at: signalTime + 5_000 }]);
  assert.equal(state.trade.entryDecisionId, 'entry-one');
  state = record(state, tp, 'filled', [], true);
  assert.equal(state.lastTrade.cause, 'take_profit');
  state = read(state, { at: signalTime + fiveMinutes });
  const next = { decisionId: 'entry-two', ...decide(state, { now: signalTime + fiveMinutes + 1 }) };
  assert.equal(next.action, 'enter');
  state = record(state, next, 'working');
  state = record(state, next, 'cancelled', [], true);
  state = read(state, { at: signalTime + 2 * fiveMinutes });
  assert.equal(state.zone.sides.Buy.accepted, 2);
  assert.equal(decide(state, { now: signalTime + 2 * fiveMinutes + 1 }), null);
});

test('rejected PostOnly spends only its signal while a mixed exit provides no TP re-entry', () => {
  let state = read(initial());
  const rejected = entry(state);
  state = record(state, rejected, 'rejected');
  assert.equal(state.zone.sides.Buy.accepted, 0);
  assert.equal(decide(state), null);
  state = read(state, { at: signalTime + fiveMinutes });
  const intent = { decisionId: 'entry-two', ...decide(state, { now: signalTime + fiveMinutes + 1 }) };
  state = opened(state, intent, signalTime + fiveMinutes + 1);
  state = record(state, { decisionId: 'tp', action: 'take_profit', cause: 'take_profit' }, 'cancelled', [
    { execId: 'tp-part', qty: '0.01', price: '2040', at: signalTime + fiveMinutes + 2 },
  ]);
  state = reduceBlock58(state, { type: 'closed', cause: 'manual', positionFlat: true });
  state = read(state, { at: signalTime + 2 * fiveMinutes });
  assert.equal(state.lastTrade.cause, 'manual');
  assert.equal(decide(state, { now: signalTime + 2 * fiveMinutes + 1 }), null);
});

test('candle coverage gap blocks a fresh TP while an independent deadline remains actionable', () => {
  let state = read(initial());
  const intent = entry(state);
  state = opened(state, intent);
  state = reduceBlock58(state, { type: 'candles', complete: false, candles: [] });
  const position = { side: 'Buy', size: '0.02' };
  assert.equal(decide(state, { position }), null);
  assert.equal(decide(state, { position, now: intent.frozen.deadline }).cause, 'deadline');
});

test('triggered deadline withdraws a working TP before sizing a market exit', () => {
  let state = read(initial());
  const intent = entry(state);
  state = opened(state, intent);
  const tp = { decisionId: 'tp-one', orderId: 'exact-tp', tradeId: 'entry-one', action: 'take_profit', status: 'working' };
  const options = { position: { side: 'Buy', size: '0.02' }, now: intent.frozen.deadline };
  const cancellation = decide(state, { ...options, intents: [tp] });
  assert.equal(cancellation.action, 'cancel');
  assert.equal(cancellation.request.orderId, 'exact-tp');
  assert.equal(cancellation.request.targetDecisionId, 'tp-one');
  assert.equal(decide(state, { ...options, intents: [{ ...tp, status: 'cancelled' }] }).action, 'exit');
});

test('each later trade starts its own candle range instead of introducing a gap from an older episode', () => {
  let state = read(initial());
  const intent = entry(state);
  state = opened(state, intent);
  state = reduceBlock58(state, { type: 'candles', complete: true, candles: [
    { closeAt: signalTime + 2 * fiveMinutes, low: 1_980, high: 2_000 },
  ] });
  state = reduceBlock58(state, { type: 'closed', cause: 'manual', positionFlat: true });
  const nextAt = signalTime + 20 * fiveMinutes;
  state = read(state, { at: nextAt, zoneBornAt: nextAt - fiveMinutes });
  const next = { decisionId: 'new-trade', ...decide(state, { now: nextAt + 1 }) };
  state = record(state, next, 'filled', [{ execId: 'new-fill', qty: '0.02', price: '2000', at: nextAt + 1 }]);
  state = reduceBlock58(state, { type: 'candles', complete: true, candles: [
    { closeAt: nextAt + 2 * fiveMinutes, low: 1_980, high: 2_000 },
  ] });
  assert.equal(state.candleGap, false);
  assert.equal(state.lastCandleClose, nextAt + 2 * fiveMinutes);
});

test('an incomplete candle page persists its verified prefix for the next recovery read', () => {
  let state = read(initial());
  state = opened(state, entry(state));
  state = reduceBlock58(state, { type: 'candles', complete: false, candles: [
    { closeAt: signalTime + 2 * fiveMinutes, low: 1_980, high: 2_000 },
    { closeAt: signalTime + 3 * fiveMinutes, low: 1_980, high: 2_000 },
  ] });
  assert.equal(state.candleGap, true);
  assert.equal(state.lastCandleClose, signalTime + 3 * fiveMinutes);
});

test('partial executions weight the actual entry and determine take-profit and candle stop levels', () => {
  let state = read(initial());
  const intent = entry(state);
  state = record(state, intent, 'partial', [{ execId: 'improved-first', qty: '0.005', price: '1990', at: signalTime + 1 }]);
  state = record(state, intent, 'filled', [{ execId: 'improved-rest', qty: '0.015', price: '1998', at: signalTime + 2 }]);
  assert.equal(state.trade.frozen.entryPrice, 2000);
  assert.equal(state.trade.entryAveragePrice, '1996');
  assert.equal(state.trade.entryNotional, '39.92');
  const position = { side: 'Buy', size: '0.02' };
  state = reduceBlock58(state, { type: 'candles', complete: true, candles: [
    { closeAt: signalTime + 2 * fiveMinutes, low: 1958, high: 2000 },
  ] });
  const tp = decide(state, { position, now: signalTime + 2 * fiveMinutes + 1 });
  assert.equal(tp.action, 'take_profit');
  assert.equal(tp.request.price, 2036);
  state = reduceBlock58(state, { type: 'candles', complete: true, candles: [
    { closeAt: signalTime + 3 * fiveMinutes, low: 1955, high: 2000 },
  ] });
  assert.equal(decide(state, { position, now: signalTime + 3 * fiveMinutes + 1 }).cause, 'atr_stop');
});
