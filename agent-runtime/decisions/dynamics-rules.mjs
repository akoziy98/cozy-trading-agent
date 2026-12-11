import { SOURCE_AGE_MS } from './market-freshness.mjs';

export const POSITION_AGE_MS = 5_000;
const MINUTE_MS = 60_000;
const CANDLE_COUNT = 60;
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/u;
const DECIMAL = /^([+-]?)(\d{1,24})(?:\.(\d{1,18}))?(?:e([+-]?\d{1,3}))?$/u;
const timestamp = (value) => Number.isSafeInteger(value) && value > 0;
const between = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const integer = (value, min, max) => Number.isSafeInteger(value) && between(value, min, max);

function schemaObject(properties) {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}

function programSchema(version, reversal) {
  return schemaObject({
    version: { type: 'integer', enum: [version] },
    entry: schemaObject({
      samples: { type: 'integer', enum: [3] },
      minActivity: { type: 'integer' }, minDeviation: { type: 'number' }, maxLastMovePct: { type: 'number' },
      reversal: { type: 'boolean', enum: [reversal] },
      ...(reversal && { minReversalBouncePct: { type: 'number' } }),
    }),
    exit: schemaObject({
      targetNetPct: { type: 'number' }, roundTripFeePct: { type: 'number' }, relaxAfterSeconds: { type: 'integer' },
    }),
  });
}

export const dynamicsProgramSchema = programSchema(1, false);
export const dynamicsReversalProgramSchema = programSchema(2, true);

function parameter(config, name) {
  const found = config.customParameters.filter((row) => row?.name === name);
  if (found.length !== 1 || !Number.isFinite(found[0].value)) throw new TypeError(`Invalid Dynamics parameter ${name}`);
  return found[0].value;
}

export function referenceDynamicsProgram(config) {
  if (!Array.isArray(config?.customParameters) || !integer(config.checkIntervalSeconds, 1, 3_600) ||
      !integer(config.targetHoldSeconds, 1, 2_592_000)) throw new TypeError('Invalid Dynamics timing parameters');

  const minActivity = parameter(config, 'MinActivity');
  const minDeviation = parameter(config, 'MinActivityDeviation');
  const maxLastMovePct = parameter(config, 'MaxLastMovePct');
  const targetNetPct = parameter(config, 'TakeProfitPct');
  const roundTripFeePct = parameter(config, 'RoundTripFeePct');
  const allowReversal = parameter(config, 'AllowReversal');
  if (!integer(minActivity, 0, Number.MAX_SAFE_INTEGER) || minDeviation < -1 || maxLastMovePct < 0 ||
      targetNetPct < 0 || roundTripFeePct < 0 || ![0, 1].includes(allowReversal)) {
    throw new TypeError('Unsupported Dynamics thresholds or reversal mode');
  }
  const reversal = allowReversal === 1;
  const minReversalBouncePct = reversal ? parameter(config, 'MinReversalBouncePct') : undefined;
  if (reversal && minReversalBouncePct <= 0) throw new TypeError('Invalid Dynamics parameter MinReversalBouncePct');
  return Object.freeze({
    version: reversal ? 2 : 1,
    entry: Object.freeze({ samples: 3, minActivity, minDeviation, maxLastMovePct, reversal,
      ...(reversal && { minReversalBouncePct }) }),
    exit: Object.freeze({ targetNetPct, roundTripFeePct, relaxAfterSeconds: config.targetHoldSeconds }),
  });
}

function sameProgram(input, expected) {
  if (typeof expected !== 'object') return input === expected;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(input)) ||
      Reflect.ownKeys(input).length !== Object.keys(expected).length) return false;
  return Object.entries(expected).every(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value') && sameProgram(descriptor.value, value);
  });
}

// Compare the source decimals at the thresholds before converting percentages for display.
function decimal(value) {
  if (!Number.isFinite(value) && (typeof value !== 'string' || value.includes('e'))) return undefined;
  const match = DECIMAL.exec(String(value));
  if (!match) return undefined;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const places = Number(exponent) - fraction.length;
  const units = BigInt(whole + fraction) * (sign === '-' ? -1n : 1n);
  return {
    units: places > 0 ? units * 10n ** BigInt(places) : units,
    scale: places < 0 ? 10n ** BigInt(-places) : 1n,
  };
}

function pointIsValid(point) {
  return Number.isFinite(point?.price) && point.price > 0 && integer(point.activity, 0, Number.MAX_SAFE_INTEGER) &&
    Number.isFinite(point.deviation) && Number.isFinite(point.impulse) &&
    timestamp(point.priceAtMs) && timestamp(point.activityAtMs);
}

function gapIsValid(previous, current, maxGapMs) {
  return between(current.priceAtMs - previous.priceAtMs, 1, maxGapMs) &&
    between(current.activityAtMs - previous.activityAtMs, 1, maxGapMs);
}

function evaluateEntry(points, nowMs, policy, maxGapMs, moveCap) {
  if (!timestamp(nowMs) || !Array.isArray(points) || points.length !== policy.samples) return undefined;
  const [first, previous, current] = points;
  if (![first, previous, current].every(pointIsValid)) return undefined;
  const expiresAtMs = Math.min(current.priceAtMs + SOURCE_AGE_MS.prices, current.activityAtMs + SOURCE_AGE_MS.frequency_feature);
  if (nowMs < Math.max(current.priceAtMs, current.activityAtMs) || nowMs > expiresAtMs ||
      !gapIsValid(first, previous, maxGapMs) || !gapIsValid(previous, current, maxGapMs) ||
      current.activity <= policy.minActivity || current.deviation < policy.minDeviation ||
      first.activity > previous.activity || previous.activity > current.activity || first.activity === current.activity) return undefined;

  const previousStep = Math.sign(previous.price - first.price);
  const lastStep = Math.sign(current.price - previous.price);
  if (!lastStep || previousStep !== lastStep || Math.sign(current.impulse) !== lastStep) return undefined;

  const a = decimal(previous.price), b = decimal(current.price);
  if (!a || !b) return undefined;
  const lastChange = (b.units * a.scale - a.units * b.scale) * BigInt(lastStep);
  const lastChangePct = lastChange * 100n;
  const lastBase = a.units * b.scale;
  if (lastChangePct * moveCap.scale > moveCap.units * lastBase) return undefined;

  const lastMovePct = Number(lastChangePct) / Number(lastBase);
  const priceStepsPct = [(previous.price - first.price) / first.price * 100, lastStep * lastMovePct];
  if (!priceStepsPct.every(Number.isFinite)) return undefined;
  const { price, activity, deviation, impulse, priceAtMs, activityAtMs } = current;
  return { direction: lastStep > 0 ? 'long' : 'short', lastMovePct, priceStepsPct, price, activity, deviation, impulse,
    priceAtMs, activityAtMs, expiresAtMs, ...(policy.reversal && { previousPrice: previous.price }) };
}

function validCandle(row, openTimeMs) {
  if (row?.openTimeMs !== openTimeMs) return false;
  const { open, high, low, close } = row;
  return [open, high, low, close].every((price) => Number.isFinite(price) && price > 0) &&
    low <= Math.min(open, close) && high >= Math.max(open, close);
}

const signedMovePct = (start, end) => (end - start) / start * 100;
const levelInDirection = (candles, direction) => direction > 0
  ? Math.max(...candles.map(({ high }) => high)) : Math.min(...candles.map(({ low }) => low));
const hasRoomOrRecentlyBroke = (distanceAtr) => distanceAtr <= -0.5 || between(distanceAtr, 0.15, 1);

function turnoverRatio(recentCandles, priorCandles) {
  const mean = (candles) => candles.every(({ quoteVolume }) => Number.isFinite(quoteVolume) && quoteVolume >= 0) ?
    candles.reduce((sum, { quoteVolume }) => sum + quoteVolume / candles.length, 0) : NaN;
  const baseline = mean(priorCandles);
  const ratio = mean(recentCandles) / baseline;
  return Number.isFinite(baseline) && baseline > 0 && Number.isFinite(ratio) ? ratio : null;
}

function reachesBounce(extreme, price, direction, threshold) {
  const start = decimal(extreme), end = decimal(price);
  return start && end &&
    (end.units * start.scale - start.units * end.scale) * BigInt(direction) * 100n * threshold.scale >=
      threshold.units * start.units * end.scale;
}

function classifyEntry(entry, candles, bounceThreshold, onReject) {
  const reject = (code, evidence) => { onReject?.({ code, ...(evidence && { evidence }) }); };
  const { direction, price, previousPrice, priceStepsPct, priceAtMs, activityAtMs } = entry ?? {};
  const sign = direction === 'long' ? 1 : direction === 'short' ? -1 : 0;
  if (!sign || ![price, previousPrice].every((value) => Number.isFinite(value) && value > 0) ||
      sign * (price - previousPrice) <= 0 || ![priceAtMs, activityAtMs].every(timestamp) || !Array.isArray(priceStepsPct) ||
      priceStepsPct.length !== 2 || !priceStepsPct.every((step) => Number.isFinite(step) && sign * step > 0)) return reject('entryEvidenceInvalid');
  const candleEndMs = Math.floor(Math.max(priceAtMs, activityAtMs) / MINUTE_MS) * MINUTE_MS;
  const start = candleEndMs - CANDLE_COUNT * MINUTE_MS;
  if (start <= 0 || !Array.isArray(candles) || candles.length !== CANDLE_COUNT) return reject('incompleteHistory');
  const lastCandleOpenMs = candles.at(-1)?.openTimeMs;
  if (timestamp(lastCandleOpenMs) && lastCandleOpenMs + MINUTE_MS < candleEndMs) {
    return reject('staleHistory', { candleEndMs, lastCandleEndMs: lastCandleOpenMs + MINUTE_MS });
  }
  if (!Array.from(candles).every((row, i) => validCandle(row, start + i * MINUTE_MS))) return reject('incompleteHistory');

  const recent = candles.slice(-15);
  const lastClose = recent.at(-1).close;
  const averageTrueRange = recent.reduce((sum, { high, low }, i) => {
    const previousClose = candles[candles.length - recent.length + i - 1].close;
    return sum + Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
  }, 0) / recent.length;
  const atrPct = averageTrueRange / lastClose * 100;
  const trend15Pct = signedMovePct(recent[0].open, lastClose);
  const trend60Pct = signedMovePct(candles[0].open, lastClose);
  const priorDirection = Math.sign(trend15Pct);
  const trend = { trend15Pct, trend60Pct, atrPct };
  // Both closed horizons must agree and clear one / two ATRs respectively.
  // An intraminute jump outside three ATRs needs a new closed candle before classification.
  if (![atrPct, trend15Pct, trend60Pct].every(Number.isFinite) || atrPct <= 0) return reject('trendUnavailable');
  if (priorDirection !== Math.sign(trend60Pct)) return reject('trendDisagreement', trend);
  if (Math.abs(trend15Pct) < atrPct || Math.abs(trend60Pct) < 2 * atrPct) return reject('weakTrend', trend);
  if (Math.abs(price - lastClose) > 3 * averageTrueRange) {
    return reject('priceAwayFromClose', { distanceAtr: Math.abs(price - lastClose) / averageTrueRange });
  }

  const directionalLevel = levelInDirection(recent, sign);
  const distanceInAtr = (level, at = price) => sign * (at - level) / averageTrueRange;
  const directionalDistanceAtr = distanceInAtr(directionalLevel);
  // Stay at least half an ATR from an unbroken level, or at most one ATR into a real break.
  if (!hasRoomOrRecentlyBroke(directionalDistanceAtr)) {
    return reject('level15m', { level: directionalLevel, levelDistanceAtr: directionalDistanceAtr });
  }
  const pivotCandles = recent.slice(-5);
  const turnoverRatio5m = turnoverRatio(pivotCandles, recent.slice(0, -5));
  const evidence = { candleEndMs, trend15Pct, trend60Pct, atrPct, turnoverRatio5m };
  if (priorDirection === sign) return { ...entry, setup: 'continuation', marketContext: {
    ...evidence, level: directionalLevel, levelDistanceAtr: directionalDistanceAtr, bouncePct: null,
  } };

  const level = levelInDirection(pivotCandles, sign);
  const extreme = levelInDirection(pivotCandles, -sign);
  const levelDistanceAtr = distanceInAtr(level);
  const previousDistanceAtr = distanceInAtr(level, previousPrice);
  // Two distinct local prices must confirm the reclaim beyond the same five-minute pivot.
  if (!between(levelDistanceAtr, 0.15, 1) || previousDistanceAtr < 0.15) {
    return reject(levelDistanceAtr > 1 ? 'pivotOvershoot' : 'pivot5m', { level, levelDistanceAtr, previousDistanceAtr });
  }
  const bouncePct = sign * signedMovePct(extreme, price);
  if (!reachesBounce(extreme, price, sign, bounceThreshold)) {
    return reject('bounceTooSmall', { bouncePct, minBouncePct: Number(bounceThreshold.units) / Number(bounceThreshold.scale) });
  }
  return { ...entry, setup: 'reversal', marketContext: {
    ...evidence, level, levelDistanceAtr, bouncePct,
  } };
}

function exitResult(action, code, ageSeconds = null, grossPct = null, netPct = null) {
  return { action, code, ageSeconds, grossPct, netPct };
}

function evaluateExit(position, nowMs, policy, fee, target) {
  if (typeof position?.symbol !== 'string' || !SYMBOL.test(position.symbol) ||
      ![0, 1, 2].includes(position.positionIdx) || !['long', 'short'].includes(position.direction) ||
      (position.positionIdx === 1 && position.direction !== 'long') || (position.positionIdx === 2 && position.direction !== 'short')) {
    return exitResult('wait', 'invalidPosition');
  }
  const { asOfMs, openedAtMs } = position;
  if (!timestamp(nowMs) || !timestamp(asOfMs) || !between(nowMs - asOfMs, 0, POSITION_AGE_MS)) {
    return exitResult('wait', 'stalePosition');
  }
  const price = decimal(position.entryPrice), size = decimal(position.size), pnl = decimal(position.unrealizedPnlUsdt);
  if (!price || price.units <= 0n || !size || size.units <= 0n || !pnl) return exitResult('wait', 'invalidPosition');

  const grossUnits = pnl.units * price.scale * size.scale * 100n;
  const grossScale = pnl.scale * price.units * size.units;
  const netUnits = grossUnits * fee.scale - grossScale * fee.units;
  const netScale = grossScale * fee.scale;
  const grossPct = Number(grossUnits) / Number(grossScale);
  const netPct = Number(netUnits) / Number(netScale);
  if (!Number.isFinite(grossPct) || !Number.isFinite(netPct)) return exitResult('wait', 'invalidPosition');
  const ageSeconds = timestamp(openedAtMs) && openedAtMs <= asOfMs ? (asOfMs - openedAtMs) / 1_000 : null;

  if (netUnits * target.scale >= target.units * netScale) return exitResult('close', 'netTarget', ageSeconds, grossPct, netPct);
  if (ageSeconds === null) return exitResult('wait', 'missingOpenTime', ageSeconds, grossPct, netPct);
  if (ageSeconds < policy.relaxAfterSeconds) return exitResult('hold', 'beforeRelaxation', ageSeconds, grossPct, netPct);
  return netUnits >= 0n ? exitResult('close', 'feeCovered', ageSeconds, grossPct, netPct) :
    exitResult('hold', 'belowFee', ageSeconds, grossPct, netPct);
}

export function compileDynamicsProgram(raw, config) {
  const program = referenceDynamicsProgram(config);
  if (!sameProgram(raw, program)) throw new TypeError('Dynamics program does not match the confirmed strategy parameters');
  const maxGapMs = Math.min(config.checkIntervalSeconds, 60) * 3_000;
  const moveCap = decimal(program.entry.maxLastMovePct);
  const fee = decimal(program.exit.roundTripFeePct);
  const target = decimal(program.exit.targetNetPct);
  const bounce = program.entry.reversal ? decimal(program.entry.minReversalBouncePct) : undefined;
  if (!moveCap || !fee || !target || (program.entry.reversal && !bounce)) throw new TypeError('Unsupported Dynamics decimal precision');
  return Object.freeze({ program,
    entry: (points, nowMs) => evaluateEntry(points, nowMs, program.entry, maxGapMs, moveCap),
    ...(bounce && { classifyEntry: (entry, candles, onReject) => classifyEntry(entry, candles, bounce, onReject) }),
    exit: (position, nowMs) => evaluateExit(position, nowMs, program.exit, fee, target),
  });
}
