// Match the screener's candleHistoryDepths and keepsSeparateFormingCandle.
export const historyDepthFor = (timeframe) => {
  if (timeframe === '1m') return 1440;
  if (timeframe === '5m') return 1000;
  return 500;
};
export const candleSnapshotLimit = (timeframe) => {
  const depth = historyDepthFor(timeframe);
  return depth + Number(depth > 500 || timeframe === '4h' || timeframe === '1d');
};
export const maxAuxiliaryInFlight = 8;
export const maxAuxiliaryBytes = 4 * 1024 * 1024;
export const auxiliaryTimeoutMs = 2_500;
const timeframes = new Set(['1m', '5m', '15m', '30m', '1h', '4h', '1d']);
const isTime = (value) => Number.isSafeInteger(value) && value >= 0;

export function sameSeries(a, b) {
  return a && b && ['source', 'exchange', 'market', 'symbol', 'timeframe'].every((field) => a[field] === b[field]);
}

export function acceptsSeries(base, candidate) {
  return base?.source === 'nlpinfo-screener' && base.exchange === 'bybit' && base.market === 'linear' &&
    timeframes.has(candidate?.timeframe) && sameSeries({ ...base, timeframe: candidate.timeframe }, candidate);
}

export function validSeriesQuery(base, query) {
  return acceptsSeries(base, query?.series) &&
    Number.isSafeInteger(query.limit) && query.limit > 0 && query.limit <= candleSnapshotLimit(query.series.timeframe) &&
    (query.from === undefined || isTime(query.from)) && (query.to === undefined || isTime(query.to)) &&
    (query.from === undefined || query.to === undefined || query.from < query.to);
}

export function cleanSeriesSnapshot(snapshot, query) {
  if (!sameSeries(snapshot?.key, query.series) || snapshot.historyComplete !== true ||
      !Array.isArray(snapshot.candles) || snapshot.candles.length > query.limit) return;
  const candles = [];
  for (const raw of snapshot.candles) {
    if (!raw) return;
    const { openTime, closeTime, eventTime, isClosed, open, high, low, close, volume } = raw;
    if (!isTime(openTime) || !isTime(closeTime) || closeTime <= openTime || !isTime(eventTime) ||
        typeof isClosed !== 'boolean' || ![open, high, low, close, volume].every(Number.isFinite) ||
        (candles.length > 0 && candles.at(-1).openTime >= openTime) ||
        (query.from !== undefined && openTime < query.from) ||
        (query.to !== undefined && openTime >= query.to)) return;
    candles.push({ openTime, closeTime, eventTime, isClosed, open, high, low, close, volume });
  }
  const { source, exchange, market, symbol, timeframe } = query.series;
  return { key: { source, exchange, market, symbol, timeframe }, candles, historyComplete: true };
}
