import { readCozyOrigin } from '../cozy-credentials.mjs';
import { candleDurations } from '../../pine-local/candles.mjs';
import { SOURCE_AGE_MS } from './market-freshness.mjs';

const symbolPattern = /^[A-Z0-9]{1,32}USDT$/u;
const maxMetrics = 8;
const maxCandles = 60;
const maxHistoryBytes = 64 * 1024;
const historyTimeoutMs = 3_000;
const sourceByMetric = {
  current_price: 'prices', price_delta_abs: 'price_window', price_delta_per: 'price_window',
  base_volume: 'price_window', quote_volume: 'price_window',
  market_din: 'frequency_feature', delta_mp: 'frequency_feature', mean_din: 'frequency_feature', dev_din: 'frequency_feature',
  Q_buy: 'liquidations', Q_sell: 'liquidations', liquidations_usdt: 'liquidations',
  liquidations_long_pct: 'liquidations', liquidations_short_pct: 'liquidations',
  count_green: 'balance', count_red: 'balance', count_total: 'balance',
  balance_long_pct: 'balance', balance_short_pct: 'balance',
};
const metricNames = Object.keys(sourceByMetric);
const screenerToolName = 'cozy_screener_symbol';
const candlesToolName = 'cozy_closed_candles';
const scopeProperties = {
  screener: { type: 'string', minLength: 1, maxLength: 100 },
  symbol: { type: 'string', pattern: symbolPattern.source },
};
const timestamp = (value) => Number.isSafeInteger(value) && value > 0;
const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const isSymbol = (value) => typeof value === 'string' && value === value.trim() && symbolPattern.test(value);
const isName = (value) => typeof value === 'string' && value.length <= 100 && value.trim().length > 0 && !value.includes('\0');

export const cozyMarketTools = [
  {
    name: screenerToolName,
    description: 'Read fresh numeric metrics for one symbol in a named screener from the same decision snapshot. Available metric names and missing requested values are listed explicitly.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['screener', 'symbol'], properties: {
      ...scopeProperties, metrics: { type: 'array', minItems: 1, maxItems: maxMetrics, uniqueItems: true,
        items: { type: 'string', enum: metricNames } },
    } },
  },
  {
    name: candlesToolName,
    description: 'Read up to 60 closed Bybit candle slots for a listed screener candidate or position, before the decision snapshot. Gaps are listed explicitly.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['screener', 'symbol', 'timeframe', 'limit'], properties: {
      ...scopeProperties, timeframe: { type: 'string', enum: Object.keys(candleDurations) },
      limit: { type: 'integer', minimum: 1, maximum: maxCandles },
    } },
  },
];

function validArguments(name, args) {
  const tool = cozyMarketTools.find((tool) => tool.name === name);
  if (!tool || !isRecord(args) || !Object.hasOwn(args, 'screener') || !Object.hasOwn(args, 'symbol') ||
      !isName(args.screener) || !isSymbol(args.symbol) ||
      Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) return false;
  if (name === candlesToolName) {
    return Object.hasOwn(args, 'timeframe') && typeof args.timeframe === 'string' &&
      Object.hasOwn(candleDurations, args.timeframe) && Object.hasOwn(args, 'limit') &&
      Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= maxCandles;
  }
  if (!Object.hasOwn(args, 'metrics')) return true;
  const { metrics } = args;
  return Array.isArray(metrics) && metrics.length >= 1 && metrics.length <= maxMetrics &&
    new Set(metrics).size === metrics.length && metrics.every((metric) =>
      typeof metric === 'string' && Object.hasOwn(sourceByMetric, metric));
}

function frozenMetrics(row, frameAsOfMs) {
  const metrics = new Map();
  for (const name of metricNames) {
    const source = sourceByMetric[name];
    const value = row.metrics?.[name];
    const asOfMs = row.metricTimes?.[name];
    const sourceAt = row.sourceTimes?.[source] ?? (source === 'price_window' ? row.sourceTimes?.prices : undefined);
    if (!Number.isFinite(value) || (name === 'current_price' && value <= 0) || !timestamp(asOfMs) ||
        asOfMs > frameAsOfMs || frameAsOfMs - asOfMs > SOURCE_AGE_MS[source] ||
        (sourceAt !== undefined && (!timestamp(sourceAt) || sourceAt > asOfMs))) continue;
    metrics.set(name, { value, asOfMs });
  }
  return metrics;
}

function readScopes(scopes, frameAsOfMs) {
  const byName = new Map();
  for (const { name, rows, positions = [] } of scopes) {
    if (!isName(name) || !Array.isArray(rows) || !Array.isArray(positions) || byName.has(name)) {
      throw new TypeError('Invalid Cozy market tool scope');
    }
    const bySymbol = new Map();
    for (const row of rows) {
      if (!isSymbol(row?.symbol) || bySymbol.has(row.symbol)) throw new TypeError('Invalid Cozy market tool row');
      bySymbol.set(row.symbol, frozenMetrics(row, frameAsOfMs));
    }
    byName.set(name, { bySymbol, positions: new Set(positions.filter(isSymbol)) });
  }
  return byName;
}

async function readHistoryJson(response, url, signal) {
  if (!response.ok || response.redirected || (response.url && response.url !== url) ||
      !response.body || Number(response.headers.get('content-length')) > maxHistoryBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('Invalid public candle response');
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return JSON.parse(body + decoder.decode());
      bytes += value.byteLength;
      if (bytes > maxHistoryBytes) throw new Error('Public candle response exceeds size limit');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function historyRows(data, request) {
  const { symbol, timeframe, step, startMs, endMs, frameAsOfMs } = request;
  const rows = data?.candles?.[symbol];
  if (data?.timeframe !== timeframe || data.end !== endMs ||
      !Number.isSafeInteger(data.start) || data.start < startMs || data.start > endMs || data.start % step !== 0 ||
      !Object.hasOwn(data.candles ?? {}, symbol) || !Array.isArray(rows) || rows.length > maxCandles) return undefined;
  const candlesByOpen = new Map(), duplicates = new Set();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const { timestamp_open: openTimeMs, event_time: asOfMs, is_closed: closed, open_price: open, high_price: high,
      low_price: low, close_price: close, base_volume: volume, quote_volume: turnover } = row;
    if (closed !== true || !timestamp(openTimeMs) || openTimeMs % step !== 0 || openTimeMs < data.start ||
        openTimeMs >= endMs || !timestamp(asOfMs) || asOfMs < openTimeMs || asOfMs > frameAsOfMs ||
        ![open, high, low, close, volume, turnover].every(Number.isFinite) || low <= 0 || low > Math.min(open, close) ||
        high < Math.max(open, close) || volume < 0 || turnover < 0) continue;
    if (candlesByOpen.has(openTimeMs)) duplicates.add(openTimeMs);
    candlesByOpen.set(openTimeMs, { openTimeMs, open, high, low, close, volume, turnover });
  }
  for (const openTimeMs of duplicates) candlesByOpen.delete(openTimeMs);

  const reportedAbsent = data.confirmed_absent?.[symbol] ?? [];
  if (!Array.isArray(reportedAbsent) || reportedAbsent.length > maxCandles || reportedAbsent.some((range) =>
    !Number.isSafeInteger(range?.start) || !Number.isSafeInteger(range?.end) || range.start % step !== 0 ||
    range.end % step !== 0 || range.start < data.start || range.start >= range.end || range.end > endMs)) return undefined;
  const candles = [], gaps = [];
  for (let slot = startMs; slot < endMs; slot += step) {
    const candle = candlesByOpen.get(slot);
    if (candle) {
      candles.push(candle);
      continue;
    }
    const absent = !duplicates.has(slot) && reportedAbsent.some(({ start, end }) => slot >= start && slot < end);
    const status = absent ? 'confirmed-absent' : 'missing';
    const lastGap = gaps.at(-1);
    if (lastGap?.status === status && lastGap.endMs === slot) lastGap.endMs += step;
    else gaps.push({ startMs: slot, endMs: slot + step, status });
  }
  return { candles, gaps };
}

async function closedCandles(fetchImpl, base, frameAsOfMs, args, parentSignal, beforeMs) {
  const { screener, symbol, timeframe, limit } = args;
  const step = candleDurations[timeframe];
  const endMs = beforeMs ?? Math.floor(frameAsOfMs / step) * step;
  const startMs = endMs - limit * step;
  if (!timestamp(startMs)) return { status: 'unavailable', reason: 'invalid-history-window' };
  const bounds = { screener, symbol, timeframe, startMs, endMs, frameAsOfMs };
  const url = new URL('/api/candles/history', base);
  url.search = new URLSearchParams({ symbol, timeframe, limit: String(limit), before: String(endMs) }).toString();
  const timeout = AbortSignal.timeout(historyTimeoutMs);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
  let onAbort;
  const aborted = new Promise((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const read = async () => {
      signal.throwIfAborted();
      const response = await fetchImpl(url.href, { method: 'GET', redirect: 'error', credentials: 'omit',
        headers: { Accept: 'application/json' }, signal });
      if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return readHistoryJson(response, url.href, signal);
    };
    const data = await Promise.race([read(), aborted]);
    const rows = signal.aborted ? undefined : historyRows(data, { ...bounds, step });
    if (rows) {
      const complete = rows.gaps.length === 0;
      return { status: complete ? 'ready' : rows.candles.length ? 'partial' : 'unavailable', ...bounds, complete, ...rows };
    }
  } catch {
    // Transport errors are intentionally represented without response bodies or endpoint details.
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  return { status: 'unavailable', ...bounds, complete: false,
    reason: parentSignal?.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'invalid-history' };
}

export function readCozyClosedCandles({ origin, fetchImpl = fetch, frameAsOfMs, beforeMs, symbol, timeframe, limit, screener, signal }) {
  const step = candleDurations[timeframe];
  if (!step || !timestamp(frameAsOfMs) || !timestamp(beforeMs) || beforeMs % step || beforeMs > frameAsOfMs ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > maxCandles || !symbolPattern.test(symbol))
    return Promise.resolve({ status: 'unavailable', complete: false });
  return closedCandles(fetchImpl, readCozyOrigin(origin), frameAsOfMs, { screener, symbol, timeframe, limit }, signal, beforeMs);
}

export function createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl = fetch, onReadMetrics } = {}) {
  if (!timestamp(frameAsOfMs) || !Array.isArray(scopes) || typeof fetchImpl !== 'function' ||
      (onReadMetrics !== undefined && typeof onReadMetrics !== 'function')) throw new TypeError('Invalid Cozy market tool context');
  const base = readCozyOrigin(origin);
  const byName = readScopes(scopes, frameAsOfMs);
  return async (name, args, { signal } = {}) => {
    if (!validArguments(name, args)) return { status: 'invalid-input' };
    const { screener, symbol } = args;
    const scope = byName.get(screener);
    if (!scope || (!scope.bySymbol.has(symbol) && !scope.positions.has(symbol))) return { status: 'out-of-scope' };
    if (signal?.aborted) return { status: 'unavailable', reason: 'cancelled' };
    if (name === candlesToolName) return closedCandles(fetchImpl, base, frameAsOfMs, args, signal);

    const pinned = scope.bySymbol.get(symbol) ?? new Map();
    const availableMetrics = [...pinned.keys()];
    const wanted = Object.hasOwn(args, 'metrics') ? args.metrics : availableMetrics.slice(0, maxMetrics);
    const names = wanted.filter((metric) => pinned.has(metric));
    const metrics = Object.fromEntries(names.map((metric) => [metric, { ...pinned.get(metric) }]));
    const missing = wanted.filter((metric) => !pinned.has(metric));
    if (names.length && onReadMetrics) {
      try { await onReadMetrics(screener, symbol, names.slice()); }
      catch { return { status: 'unavailable', reason: 'unverified-metrics' }; }
    }
    return { status: names.length ? (missing.length ? 'partial' : 'ready') : 'unavailable',
      screener, symbol, frameAsOfMs, metrics, missing, availableMetrics };
  };
}
