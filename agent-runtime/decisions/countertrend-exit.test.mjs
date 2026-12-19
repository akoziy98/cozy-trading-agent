import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countertrendExit } from './countertrend-exit.mjs';

const openedAtMs = 1_800_000_000_000;
const hour = 3_600_000;
const day = 86_400_000;
const policy = { stopAfterSeconds: 3_600, takeProfitRecoveryPct: 70, profitableAfterSeconds: 86_400 };
const long = { side: 'Buy', openedAtMs, entryPrice: '100', entryPriceDeltaPct: -2 };
const short = { ...long, side: 'Sell', entryPriceDeltaPct: 2 };
const evaluate = (position, elapsed = 0) => countertrendExit(position, openedAtMs + elapsed, policy);

test('checks the inclusive adverse threshold on every cycle once an hour has passed', () => {
  for (const [position, boundary, below, beyond] of [
    [long, '98', '98.000000000000000001', '97.5'],
    [short, '102', '101.999999999999999999', '102.5'],
  ]) {
    assert.equal(evaluate({ ...position, markPrice: boundary }, hour - 1), undefined);
    assert.deepEqual(evaluate({ ...position, markPrice: boundary }, hour), {
      kind: 'adverseMove', movePct: -2, entryDeviationPct: 2, targetMovePct: 2, ageSeconds: 3_600,
    });
    assert.equal(evaluate({ ...position, markPrice: below }, hour + 60_000), undefined);
    assert.equal(evaluate({ ...position, markPrice: beyond }, hour + 120_000)?.kind, 'adverseMove');
  }
});

test('mirrors the inclusive recovery threshold without rounding a nearby mark into a close', () => {
  for (const [position, boundary, below] of [
    [long, '101.4', '101.399999999999999999'],
    [short, '98.6', '98.600000000000000001'],
  ]) {
    assert.equal(evaluate({ ...position, markPrice: below }), undefined);
    assert.deepEqual(evaluate({ ...position, markPrice: boundary }), {
      kind: 'recovery', movePct: 1.4, entryDeviationPct: 2, targetMovePct: 1.4, ageSeconds: 0,
    });
  }
  const inexpensive = { ...long, entryPrice: 1e-9, markPrice: 1.014e-9 };
  assert.equal(evaluate(inexpensive)?.kind, 'recovery');
});

test('allows time-based profit without price evidence after a full day and only with positive PnL', () => {
  for (const side of ['Buy', 'Sell']) {
    const position = { side, openedAtMs, unrealizedPnlUsdt: '0.000000000000000001' };
    assert.equal(evaluate(position, day - 1), undefined);
    assert.equal(evaluate({ ...position, entryPrice: '100', markPrice: '110' }, day - 1), undefined);
    assert.equal(evaluate(position, day)?.kind, 'timeProfit');
    for (const unrealizedPnlUsdt of ['0', '-0.01', '', Infinity, null, true]) {
      assert.equal(evaluate({ ...position, unrealizedPnlUsdt }, day), undefined);
    }
  }
});

test('requires a verified opening time and rejects inconsistent side or non-finite prices', () => {
  const position = { ...long, markPrice: '102', unrealizedPnlUsdt: '2' };
  for (const patch of [
    { openedAtMs: undefined }, { openedAtMs: openedAtMs + day + 1 }, { side: 'long' },
    { entryPriceDeltaPct: 2 }, { entryPriceDeltaPct: NaN },
  ]) assert.equal(evaluate({ ...position, ...patch }, day), undefined);
  for (const patch of [{ entryPrice: '0' }, { markPrice: Infinity }, { markPrice: '1e100' }, { markPrice: '102\n' }]) {
    assert.equal(evaluate({ ...position, ...patch }, hour), undefined);
  }
  assert.equal(countertrendExit(position, openedAtMs, undefined), undefined);
});

test('after an increase the adverse threshold stays anchored to the first fill, recovery uses the average', () => {
  for (const [position, entryPrice, stop, recovery] of [
    [long, '99', '98', '100.386'],
    [short, '101', '102', '99.586'],
  ]) {
    const scaled = { ...position, entryPrice, scaleIn: { firstEntryPrice: '100', adds: 1 } };
    assert.equal(evaluate({ ...scaled, markPrice: stop }, hour - 1), undefined);
    const exit = evaluate({ ...scaled, markPrice: stop }, hour);
    assert.equal(exit?.kind, 'adverseMove');
    assert.equal(exit.movePct, -2);
    assert.equal(evaluate({ ...scaled, markPrice: recovery })?.kind, 'recovery');
  }
});
