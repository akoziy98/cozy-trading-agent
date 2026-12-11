import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { compileDynamicsProgram, dynamicsProgramSchema, dynamicsReversalProgramSchema, referenceDynamicsProgram } from './dynamics-rules.mjs';

const now = 1_798_000_000_000;
const config = {
  name: 'Онлайн-эксперимент', checkIntervalSeconds: 10, targetHoldSeconds: 300,
  customParameters: Object.entries({ MinActivity: 50, MinActivityDeviation: 0.5, MaxLastMovePct: 1.5,
    AllowReversal: 0, MinReversalBouncePct: 0.2, RoundTripFeePct: 0.2, TakeProfitPct: 2 })
    .map(([name, value]) => ({ name, value })),
};
const expectedProgram = {
  version: 1,
  entry: { samples: 3, minActivity: 50, minDeviation: 0.5, maxLastMovePct: 1.5, reversal: false },
  exit: { targetNetPct: 2, roundTripFeePct: 0.2, relaxAfterSeconds: 300 },
};
const engine = () => compileDynamicsProgram(expectedProgram, config);
const reversalConfig = {
  ...config,
  customParameters: config.customParameters.map((row) => row.name === 'AllowReversal' ? { ...row, value: 1 } : row),
};
const expectedReversal = { ...expectedProgram, version: 2,
  entry: { ...expectedProgram.entry, reversal: true, minReversalBouncePct: 0.2 } };
const reversalEngine = () => compileDynamicsProgram(expectedReversal, reversalConfig);

function points(prices = [0.4368, 0.4434, 0.447], counts = [876, 879, 910], impulse = 0.83) {
  return prices.map((price, index) => ({
    price, activity: counts[index], deviation: 0.5, impulse,
    priceAtMs: now - 1_000 - (2 - index) * 10_000,
    activityAtMs: now - 2_000 - (2 - index) * 10_000,
  }));
}

const position = {
  symbol: 'EVAAUSDT', positionIdx: 0, direction: 'long', entryPrice: '0.19', size: '200', unrealizedPnlUsdt: '0.076',
  openedAtMs: now - 301_000, asOfMs: now - 1_000,
};

test('builds a bounded rule program from the revision values, independent of the display name', () => {
  deepEqual(referenceDynamicsProgram(config), expectedProgram);
  const proposed = structuredClone(expectedProgram);
  const compiled = compileDynamicsProgram(proposed, config);
  proposed.entry.minActivity = 0;
  equal(compiled.program.entry.minActivity, 50);
  ok(Object.isFrozen(compiled.program.entry));
  equal(dynamicsProgramSchema.properties.entry.additionalProperties, false);
});

test('relaxes the profit target at a 30-day target hold and rejects a longer target', () => {
  const longHold = { ...config, targetHoldSeconds: 2_592_000 };
  const proposed = { ...expectedProgram, exit: { ...expectedProgram.exit, relaxAfterSeconds: 2_592_000 } };
  const compiled = compileDynamicsProgram(proposed, longHold);
  const openedAtMs = position.asOfMs - 2_592_000_000;

  equal(compiled.exit({ ...position, openedAtMs: openedAtMs + 1_000 }, now).code, 'beforeRelaxation');
  equal(compiled.exit({ ...position, openedAtMs }, now).code, 'feeCovered');
  throws(() => referenceDynamicsProgram({ ...longHold, targetHoldSeconds: 2_592_001 }), /Invalid Dynamics timing parameters/);
});

test('rejects altered thresholds, additional execution capabilities and unsupported reversal settings', () => {
  throws(() => compileDynamicsProgram({ ...expectedProgram, script: 'return true' }, config));
  throws(() => compileDynamicsProgram({ ...expectedProgram, entry: { ...expectedProgram.entry, samples: 2 } }, config));
  throws(() => compileDynamicsProgram({ ...expectedProgram, exit: { ...expectedProgram.exit, roundTripFeePct: '0.2' } }, config));
  throws(() => compileDynamicsProgram({ ...expectedProgram, exit: { ...expectedProgram.exit, targetNetPct: 0 } }, config));
  const reversal = structuredClone(config);
  reversal.customParameters.find(({ name }) => name === 'AllowReversal').value = 2;
  throws(() => referenceDynamicsProgram(reversal));
  throws(() => referenceDynamicsProgram({ ...config, customParameters: [...config.customParameters, config.customParameters[0]] }));
});

test('selects the strict v2 format only for an explicitly enabled and valid reversal', () => {
  deepEqual(referenceDynamicsProgram(reversalConfig), expectedReversal);
  equal(dynamicsReversalProgramSchema.properties.version.enum[0], 2);
  equal(dynamicsReversalProgramSchema.properties.entry.properties.reversal.enum[0], true);
  ok(dynamicsReversalProgramSchema.properties.entry.required.includes('minReversalBouncePct'));
  equal(engine().classifyEntry, undefined);
  equal(typeof reversalEngine().classifyEntry, 'function');
  throws(() => compileDynamicsProgram(expectedProgram, reversalConfig), /does not match/);
  throws(() => compileDynamicsProgram(expectedReversal, config), /does not match/);
  throws(() => compileDynamicsProgram({ ...expectedReversal,
    entry: { ...expectedReversal.entry, minReversalBouncePct: 0.1 } }, reversalConfig), /does not match/);
  const missingMin = reversalConfig.customParameters.filter(({ name }) => name !== 'MinReversalBouncePct');
  throws(() => referenceDynamicsProgram({ ...reversalConfig, customParameters: missingMin }), /MinReversalBouncePct/);
  const invalidMin = [...missingMin, { name: 'MinReversalBouncePct', value: 0 }];
  throws(() => referenceDynamicsProgram({ ...reversalConfig, customParameters: invalidMin }), /MinReversalBouncePct/);
});

const minute = 60_000;
const candleEndMs = Math.floor((now - 1_000) / minute) * minute;
const rounded = (price) => Number(price.toFixed(5));

function candles(center) {
  return Array.from({ length: 60 }, (_, i) => {
    const close = rounded(center(i));
    return { openTimeMs: candleEndMs - (60 - i) * minute, open: close, close, high: rounded(close + 0.05),
      low: rounded(close - 0.05), quoteVolume: 1_000 };
  });
}

function mirrored(candles) {
  return candles.map((row) => ({ ...row, open: rounded(200 - row.open), close: rounded(200 - row.close),
    high: rounded(200 - row.low), low: rounded(200 - row.high) }));
}

function checkRegime(compiled, prices, history, short = false) {
  const candidate = compiled.entry(points(short ? prices.map((price) => rounded(200 - price)) : prices,
    undefined, short ? -0.83 : 0.83), now);
  ok(candidate, 'three fast snapshots should pass before candle classification');
  return compiled.classifyEntry(candidate, short ? mirrored(history) : history);
}

test('classifies trend-following long and short and skips chasing into or far past the nearest market level', () => {
  const compiled = reversalEngine();
  const uptrend = candles((i) => 96 + i * 0.1);
  for (const short of [false, true]) {
    const result = checkRegime(compiled, [101.45, 101.55, 101.7], uptrend, short);
    equal(result.setup, 'continuation');
    equal(result.direction, short ? 'short' : 'long');
    equal(result.marketContext.candleEndMs, candleEndMs);
    equal(Math.sign(result.marketContext.trend15Pct), short ? -1 : 1);
    equal(Math.sign(result.marketContext.trend60Pct), short ? -1 : 1);
    equal(result.marketContext.bouncePct, null);
    ok(result.marketContext.levelDistanceAtr <= -0.5);
    equal(checkRegime(compiled, [101.7, 101.8, 101.91], uptrend, short), undefined);
    equal(checkRegime(compiled, [101.8, 101.95, 102.02], uptrend, short)?.setup, 'continuation');
    equal(checkRegime(compiled, [101.95, 102.06, 102.25], uptrend, short), undefined);
  }
});

test('classifies confirmed countertrend reversals symmetrically at the bounce threshold and rejects weak reclaims', () => {
  const compiled = reversalEngine();
  const priorDowntrend = candles((i) => i < 55 ? 106 - i * 0.1 : 100.05);
  for (const short of [false, true]) {
    const reversal = checkRegime(compiled, [100.08, 100.16, 100.2], priorDowntrend, short);
    equal(reversal.setup, 'reversal');
    equal(reversal.direction, short ? 'short' : 'long');
    equal(Math.sign(reversal.marketContext.trend15Pct), short ? 1 : -1);
    equal(Math.sign(reversal.marketContext.trend60Pct), short ? 1 : -1);
    ok(Math.abs(reversal.marketContext.bouncePct - 0.2) < 1e-10);
    equal(checkRegime(compiled, [100.08, 100.16, 100.19999], priorDowntrend, short), undefined);
    equal(checkRegime(compiled, [100.04, 100.08, 100.2], priorDowntrend, short), undefined);
    equal(checkRegime(compiled, [100.08, 100.16, 100.4], priorDowntrend, short), undefined);
  }
});

test('skips ambiguous trends and precise candle windows with a gap, future bar or malformed data', () => {
  const compiled = reversalEngine();
  const prices = [101.45, 101.55, 101.7];
  const uptrend = candles((i) => 96 + i * 0.1);
  const mismatch = candles((i) => i < 45 ? 90 + i * 0.35 : 106 - (i - 45) * 0.3);
  equal(checkRegime(compiled, prices, mismatch), undefined);
  equal(checkRegime(compiled, prices, candles(() => 101.5)), undefined);
  equal(checkRegime(compiled, prices, uptrend.slice(1)), undefined);
  equal(checkRegime(compiled, prices, uptrend.map((bar) => ({ ...bar, openTimeMs: bar.openTimeMs + minute }))), undefined);
  const gap = uptrend.with(20, uptrend[19]);
  equal(checkRegime(compiled, prices, gap), undefined);
  equal(checkRegime(compiled, prices, uptrend.with(59, { ...uptrend[59], low: Infinity })), undefined);
});

test('diagnoses the first failed candle rule with checked evidence and preserves successful classification', () => {
  const compiled = reversalEngine();
  const trend = candles((i) => 96 + i * 0.1);
  const mismatch = candles((i) => i < 45 ? 90 + i * 0.35 : 106 - (i - 45) * 0.3);
  const down = candles((i) => i < 55 ? 106 - i * 0.1 : 100.05);
  function failure(prices, history) {
    const candidate = compiled.entry(points(prices), now);
    ok(candidate);
    const rejected = [];
    equal(compiled.classifyEntry(candidate, history, (detail) => rejected.push(detail)), undefined);
    equal(rejected.length, 1);
    return rejected[0];
  }

  const disagreement = failure([101.45, 101.55, 101.7], mismatch);
  equal(disagreement.code, 'trendDisagreement');
  ok(disagreement.evidence.trend15Pct < 0 && disagreement.evidence.trend60Pct > 0);
  equal(failure([101.45, 101.55, 101.7], candles(() => 101.5)).code, 'weakTrend');
  equal(failure([101.45, 101.55, 101.7], trend.slice(1)).code, 'incompleteHistory');
  equal(failure([101.45, 101.55, 101.7], trend.map((bar) => ({ ...bar, openTimeMs: bar.openTimeMs - minute }))).code,
    'staleHistory');
  const level = failure([101.7, 101.8, 101.91], trend);
  equal(level.code, 'level15m');
  equal(level.evidence.level, 101.95);
  ok(level.evidence.levelDistanceAtr > -0.5 && level.evidence.levelDistanceAtr < 0);
  const pivot = failure([100.04, 100.08, 100.2], down);
  equal(pivot.code, 'pivot5m');
  ok(pivot.evidence.previousDistanceAtr < 0.15);
  const bounce = failure([100.08, 100.16, 100.19999], down);
  equal(bounce.code, 'bounceTooSmall');
  equal(bounce.evidence.minBouncePct, 0.2);
  ok(bounce.evidence.bouncePct < bounce.evidence.minBouncePct);

  const candidate = compiled.entry(points([100.08, 100.16, 100.2]), now);
  equal(compiled.classifyEntry(candidate, down, () => { throw new Error('accepted candidate diagnosed'); }).setup,
    'reversal');
});

test('describes recent turnover against the prior window without making volume an entry gate', () => {
  const compiled = reversalEngine();
  const prices = [101.45, 101.55, 101.7];
  const history = candles((i) => 96 + i * 0.1).map((bar, i) => ({
    ...bar, quoteVolume: i < 45 ? 17 : i < 55 ? 1_000 : 2_500,
  }));
  equal(checkRegime(compiled, prices, history).marketContext.turnoverRatio5m, 2.5);
  const noBaseline = history.map((bar, i) => i >= 45 && i < 55 ? { ...bar, quoteVolume: 0 } : bar);
  equal(checkRegime(compiled, prices, noBaseline).marketContext.turnoverRatio5m, null);
  const invalidBaseline = history.with(47, { ...history[47], quoteVolume: Infinity });
  equal(checkRegime(compiled, prices, invalidBaseline).marketContext.turnoverRatio5m, null);
  const inactive = history.map((bar, i) => i < 55 ? bar : { ...bar, quoteVolume: 0 });
  equal(checkRegime(compiled, prices, inactive).marketContext.turnoverRatio5m, 0);
});

test('accepts the three-frame EVAA continuation and symmetrically evaluates short price moves', () => {
  const compiled = engine();
  const long = compiled.entry(points(), now);
  equal(long.direction, 'long');
  ok(Math.abs(long.lastMovePct - 0.81190798376184) < 1e-10);
  equal(long.deviation, 0.5);
  equal(long.expiresAtMs, now + 28_000);

  const short = compiled.entry(points([10.1, 10, 9.85], [50, 50, 51], -0.3), now);
  equal(short.direction, 'short');
  equal(short.lastMovePct, 1.5);
  equal(compiled.entry(points([10.1, 10, 9.84999999], [50, 50, 51], -0.3), now), undefined);
});

test('rejects wrong direction, insufficient growth, thresholds, or first leg disagreement', () => {
  const compiled = engine();
  equal(compiled.entry(points(undefined, undefined, -0.83), now), undefined);
  equal(compiled.entry(points(undefined, [70, 60, 90]), now), undefined);
  equal(compiled.entry(points(undefined, [51, 51, 51]), now), undefined);
  equal(compiled.entry(points(undefined, [10, 35, 50]), now), undefined);
  equal(compiled.entry(points([0.45, 0.4434, 0.447]), now), undefined);

  const lowDeviation = points();
  lowDeviation[2].deviation = 0.499;
  equal(compiled.entry(lowDeviation, now), undefined);
});

test('requires distinct price and activity timestamps, bounded historical gaps, and live newest data', () => {
  const compiled = engine();
  equal(compiled.entry(points().slice(1), now), undefined);
  const repeatedActivity = points();
  repeatedActivity[2].activityAtMs = repeatedActivity[1].activityAtMs;
  equal(compiled.entry(repeatedActivity, now), undefined);
  const repeatedPrice = points();
  repeatedPrice[1].priceAtMs = repeatedPrice[0].priceAtMs;
  equal(compiled.entry(repeatedPrice, now), undefined);
  const nonFinite = points();
  nonFinite[2].impulse = Infinity;
  equal(compiled.entry(nonFinite, now), undefined);
  const oldHistory = points();
  oldHistory[0].priceAtMs -= 25_000;
  equal(compiled.entry(oldHistory, now), undefined);
  const future = points();
  future[2].priceAtMs = now + 1;
  equal(compiled.entry(future, now), undefined);
  equal(compiled.entry(points(), now + 28_000)?.direction, 'long');
  equal(compiled.entry(points(), now + 28_001), undefined);
});

test('exits exactly at the fee threshold after the observed position reached five minutes', () => {
  const compiled = engine();
  deepEqual(compiled.exit(position, now), {
    action: 'close', code: 'feeCovered', ageSeconds: 300, grossPct: 0.2, netPct: 0,
  });
  const underFee = { ...position, unrealizedPnlUsdt: '0.075999999999999999' };
  equal(compiled.exit(underFee, now).code, 'belowFee');
  equal(compiled.exit({ ...position, openedAtMs: position.openedAtMs + 1 }, now).code, 'beforeRelaxation');
});

test('reaches exact net target independent of age and never treats missing evidence as zero', () => {
  const compiled = engine();
  const target = { ...position, unrealizedPnlUsdt: '0.836', openedAtMs: undefined };
  deepEqual(compiled.exit(target, now), { action: 'close', code: 'netTarget', ageSeconds: null, grossPct: 2.2, netPct: 2 });
  equal(compiled.exit({ ...target, unrealizedPnlUsdt: '0.835999999999999999' }, now).code, 'missingOpenTime');
  equal(compiled.exit({ ...position, unrealizedPnlUsdt: undefined }, now).code, 'invalidPosition');
  equal(compiled.exit({ ...position, asOfMs: now - 5_001 }, now).code, 'stalePosition');
  equal(compiled.exit({ ...position, asOfMs: now + 1 }, now).code, 'stalePosition');
  equal(compiled.exit({ ...position, positionIdx: 2 }, now).code, 'invalidPosition');
  equal(compiled.exit({ ...position, direction: 'short', positionIdx: 2, unrealizedPnlUsdt: '-0.5' }, now).action, 'hold');
});
