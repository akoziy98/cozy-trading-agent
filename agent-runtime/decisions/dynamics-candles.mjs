const MINUTE_MS = 60_000;
const HISTORY_LENGTH = 60;
const MAX_HISTORY_BYTES = 128 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = MINUTE_MS;
const MAX_CACHE_ENTRIES = 64;
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/u;
const errorMessages = {
  invalidRequest: 'Неверный тикер или время сигнала для запроса свечей.',
  unavailable: 'Сервис истории свечей не ответил.',
  incompleteHistory: 'Не подтверждены 60 закрытых минутных свечей на время сигнала.',
};

export class DynamicsCandleError extends Error {
  constructor(code) {
    super(errorMessages[code]);
    this.name = 'DynamicsCandleError';
    this.code = code;
  }
}

function publicOrigin(origin) {
  let url;
  try { url = new URL(origin); }
  catch { throw new TypeError('Invalid public Cozy candle origin'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new TypeError('Candle origin must be HTTPS or HTTP on loopback, without credentials or a path');
  }
  return url;
}

async function boundedJSON(response) {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new DynamicsCandleError('unavailable');
  }
  if (Number(response.headers.get('content-length')) > MAX_HISTORY_BYTES) {
    void response.body.cancel().catch(() => undefined);
    throw new DynamicsCandleError('incompleteHistory');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '', bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_HISTORY_BYTES) throw new DynamicsCandleError('incompleteHistory');
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw new DynamicsCandleError('incompleteHistory');
    throw error;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function verifyClosedHistory(data, symbol, start, end, asOfMs) {
  const invalid = () => new DynamicsCandleError('incompleteHistory');
  const bySymbol = data?.candles;
  if (data?.timeframe !== '1m' || data.start !== start || data.end !== end || !bySymbol ||
      typeof bySymbol !== 'object' || Object.keys(bySymbol).length !== 1 || !Object.hasOwn(bySymbol, symbol)) throw invalid();
  const rows = bySymbol[symbol];
  if (!Array.isArray(rows) || rows.length !== HISTORY_LENGTH) throw invalid();

  let knownAtMs = 0;
  const candles = rows.map((row, index) => {
    const { timestamp_open: openTimeMs, event_time: eventTimeMs, is_closed: closed,
      open_price: open, high_price: high, low_price: low, close_price: close, quote_volume: quoteVolume } = row ?? {};
    if (closed !== true || openTimeMs !== start + index * MINUTE_MS || !Number.isSafeInteger(eventTimeMs) ||
        eventTimeMs < openTimeMs || eventTimeMs > asOfMs || ![open, high, low, close, quoteVolume].every(Number.isFinite) ||
        low <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || quoteVolume < 0) throw invalid();
    // A REST repair or correction observed after the signal is also lookahead.
    knownAtMs = Math.max(knownAtMs, eventTimeMs);
    return Object.freeze({ openTimeMs, open, high, low, close, quoteVolume });
  });
  return { candles: Object.freeze(candles), knownAtMs };
}

export function createDynamicsCandleReader({ origin, fetch: fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const base = publicOrigin(origin);
  if (typeof fetchImpl !== 'function' || typeof now !== 'function') throw new TypeError('Invalid public candle reader options');
  const cache = new Map();

  return async function readCandles({ symbol, asOfMs, signal } = {}) {
    signal?.throwIfAborted();
    const requestedAt = now();
    if (typeof symbol !== 'string' || !SYMBOL.test(symbol) || !Number.isSafeInteger(asOfMs) ||
        !Number.isSafeInteger(requestedAt) || asOfMs < HISTORY_LENGTH * MINUTE_MS || asOfMs > requestedAt) {
      throw new DynamicsCandleError('invalidRequest');
    }
    const end = Math.floor(asOfMs / MINUTE_MS) * MINUTE_MS;
    const start = end - HISTORY_LENGTH * MINUTE_MS;
    const key = `${symbol}:${end}`;
    const cached = cache.get(key);
    if (cached && requestedAt >= cached.cachedAt && requestedAt - cached.cachedAt < CACHE_TTL_MS && cached.knownAtMs <= asOfMs) {
      return cached.candles;
    }

    const url = new URL('/api/candles/history', base);
    url.search = new URLSearchParams({ timeframe: '1m', symbol, before: end, limit: HISTORY_LENGTH });
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let data;
    try {
      const response = await fetchImpl(url, { method: 'GET', credentials: 'omit', redirect: 'error', signal: requestSignal });
      data = await boundedJSON(response);
      requestSignal.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof DynamicsCandleError) throw error;
      throw new DynamicsCandleError('unavailable');
    }
    const verified = verifyClosedHistory(data, symbol, start, end, asOfMs);
    if (!(cache.get(key)?.knownAtMs > verified.knownAtMs)) {
      cache.delete(key);
      cache.set(key, { ...verified, cachedAt: now() });
      if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    }
    return verified.candles;
  };
}
