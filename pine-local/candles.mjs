import { historyDepthFor } from './engine-series.mjs';

// Same public candle contract as frontend-app/src/modules/Candles/candle-api.ts.
export const candleDurations = Object.freeze({
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000, '1h': 3_600_000,
  '4h': 14_400_000, '1d': 86_400_000,
});
const MAX_HISTORY_BYTES = 640 * 1024;
const MAX_HISTORY_PAGE = 500;
const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const MAX_FORMING_SYMBOLS = 2_048;
const MAX_RECONNECT_MS = 30_000;
const HISTORY_RETRY_MS = 2_500;

const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const isSymbol = value => typeof value === 'string' && value.length > 4 && value.endsWith('USDT') &&
  /^[\p{L}\p{Nd}_-]+$/u.test(value) && Buffer.byteLength(value) <= 80;

function originUrl(origin) {
  let url;
  try { url = new URL(origin); } catch { throw new Error('Invalid public Cozy candle origin'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Candle origin must be HTTPS or HTTP on loopback, without credentials or a path');
  }
  return url;
}

function readBar(raw, step) {
  if (!object(raw)) return;
  const { timestamp_open: openTime, event_time: eventTime, is_closed: isClosed, revision,
    open_price: open, high_price: high, low_price: low, close_price: close, base_volume: volume,
    quote_volume: quoteVolume } = raw;
  if (!timestamp(openTime) || openTime % step || !timestamp(eventTime) || eventTime < openTime ||
      typeof isClosed !== 'boolean' || (revision !== undefined && !timestamp(revision)) ||
      ![open, high, low, close].every(finite) || low <= 0 || low > Math.min(open, close) ||
      high < Math.max(open, close) || !finite(volume) || volume < 0 || !finite(quoteVolume) || quoteVolume < 0) return;
  return { revision, candle: { openTime, closeTime: openTime + step, eventTime, isClosed, open, high, low, close, volume } };
}

function replaceBar(previous, next) {
  if (!previous) return true;
  if (previous.candle.isClosed !== next.candle.isClosed) return next.candle.isClosed;
  if (previous.revision !== undefined && next.revision !== undefined && previous.revision !== next.revision) {
    return next.revision > previous.revision;
  }
  return next.candle.eventTime > previous.candle.eventTime;
}

function mergeBar(series, entry) {
  const { openTime, isClosed } = entry.candle;
  if (!replaceBar(series.bars.get(openTime), entry)) return;
  if (!isClosed && (openTime < series.latestClosed || (series.forming !== undefined && openTime < series.forming))) return;
  if (series.forming !== undefined && series.forming <= openTime) {
    if (series.forming < openTime) series.bars.delete(series.forming);
    series.forming = undefined;
  }
  if (isClosed) series.latestClosed = Math.max(series.latestClosed, openTime);
  else series.forming = openTime;
  series.bars.set(openTime, entry);
  series.absent.delete(openTime);
  series.version++;
  if (isClosed) series.historyVersion++;
}

function discardForming(series) {
  if (series.forming !== undefined) series.bars.delete(series.forming);
  series.forming = undefined;
}

function missingRange(series, step, start, end) {
  let first = end;
  let last = start;
  for (let open = start; open < end; open += step) {
    if (!series.bars.get(open)?.candle.isClosed && !series.absent.has(open)) {
      first = Math.min(first, open);
      last = open + step;
    }
  }
  return first < last ? { start: first, end: last } : null;
}

async function boundedJSON(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Public candle history unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_HISTORY_BYTES) throw new Error('Invalid candle history size');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function awaitOwn(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createCandleSource({ origin, fetch: fetchCandle = globalThis.fetch,
  makeWebSocket = url => new WebSocket(url), now = Date.now, historyDepth,
  maxSeries = 256, maxHistoryRequests = 2, reconnectMs = 1_000, historyTimeoutMs = 7_000 } = {}) {
  const base = originUrl(origin);
  if ((historyDepth !== undefined && (!Number.isInteger(historyDepth) || historyDepth < 1 || historyDepth > MAX_HISTORY_PAGE)) ||
      !Number.isInteger(maxSeries) || maxSeries < 1 || maxSeries > 1_000 ||
      !Number.isInteger(maxHistoryRequests) || maxHistoryRequests < 1 || maxHistoryRequests > 4 ||
      !Number.isInteger(reconnectMs) || reconnectMs < 1 || reconnectMs > MAX_RECONNECT_MS ||
      !Number.isInteger(historyTimeoutMs) || historyTimeoutMs < 1 || historyTimeoutMs > 30_000) {
    throw new RangeError('Invalid local candle cache configuration');
  }
  const lifecycle = new AbortController();
  const frames = new Map();
  const seriesById = new Map();
  const issuedSnapshots = new WeakMap();
  const historyQueue = new Map();
  let readingHistory = 0;
  const currentSlot = step => Math.floor(now() / step) * step;

  function trim(series, step, current) {
    const first = Math.max(0, current - series.frame.depth * step);
    for (const open of series.bars.keys()) if (open < first || open > current) series.bars.delete(open);
    for (const open of series.absent) if (open < first || open >= current) series.absent.delete(open);
    if (!series.bars.has(series.forming)) series.forming = undefined;
  }

  function connect(frame) {
    if (lifecycle.signal.aborted || frame.socket || frame.reconnectTimer || !frame.entries.size) return;
    const url = new URL('/api/candles/ws', base);
    url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('timeframe', frame.timeframe);
    let socket;
    const reconnect = () => {
      if (frame.socket !== socket) return;
      frame.socket = undefined;
      frame.connected = false;
      clearTimeout(frame.handshakeTimer);
      frame.forming.clear();
      for (const series of frame.entries.values()) discardForming(series);
      if (socket && socket.readyState < 2) socket.close();
      if (lifecycle.signal.aborted || !frame.entries.size || frame.reconnectTimer) return;
      frame.reconnectTimer = setTimeout(() => {
        frame.reconnectTimer = undefined;
        connect(frame);
      }, frame.delay);
      frame.reconnectTimer.unref();
      frame.delay = Math.min(frame.delay * 2, MAX_RECONNECT_MS);
    };
    try { socket = makeWebSocket(url.href); } catch { reconnect(); return; }
    frame.socket = socket;
    frame.handshakeTimer = setTimeout(reconnect, 8_000);
    frame.handshakeTimer.unref();
    socket.addEventListener('open', () => {
      if (frame.socket !== socket) return;
      clearTimeout(frame.handshakeTimer);
      frame.connected = true;
    });
    socket.addEventListener('message', ({ data }) => {
      if (frame.socket !== socket || !frame.connected || typeof data !== 'string' || Buffer.byteLength(data) > MAX_FRAME_BYTES) return;
      let payload;
      try { payload = JSON.parse(data); } catch { return; }
      if (payload?.timeframe !== frame.timeframe || !object(payload.candles)) return;
      frame.delay = reconnectMs;
      const current = currentSlot(frame.step);
      const first = Math.max(0, current - frame.depth * frame.step);
      if (frame.formingSlot !== current) {
        frame.formingSlot = current;
        frame.forming.clear();
      }
      for (const [symbol, bars] of Object.entries(payload.candles)) {
        if (!isSymbol(symbol) || !Array.isArray(bars) || bars.length > 501) continue;
        const series = frame.entries.get(symbol);
        for (const raw of bars) {
          if (!series && raw?.timestamp_open !== current) continue;
          const entry = readBar(raw, frame.step);
          if (!entry || entry.candle.openTime < first || entry.candle.openTime > current) continue;
          if (series) mergeBar(series, entry);
          if (entry.candle.openTime !== current) continue;
          const previous = frame.forming.get(symbol);
          if (!replaceBar(previous, entry)) continue;
          // A later batch can use the current bar already seen on this socket.
          // Retain a same-slot close too so an out-of-order forming bar cannot replace it.
          frame.forming.delete(symbol);
          frame.forming.set(symbol, entry);
          if (frame.forming.size > MAX_FORMING_SYMBOLS) frame.forming.delete(frame.forming.keys().next().value);
        }
      }
      for (const series of frame.entries.values()) trim(series, frame.step, current);
    });
    socket.addEventListener('error', reconnect);
    socket.addEventListener('close', reconnect);
  }

  function closeFrame(frame) {
    clearTimeout(frame.handshakeTimer);
    clearTimeout(frame.reconnectTimer);
    const socket = frame.socket;
    frame.socket = undefined;
    frame.connected = false;
    frame.forming.clear();
    if (socket && socket.readyState < 2) socket.close();
  }

  function entryFor(key) {
    const id = `${key.timeframe}:${key.symbol}`;
    const old = seriesById.get(id);
    if (old) {
      seriesById.delete(id);
      seriesById.set(id, old);
      return old;
    }
    if (seriesById.size >= maxSeries) {
      const [oldId, removed] = seriesById.entries().next().value;
      removed.frame.entries.delete(removed.key.symbol);
      seriesById.delete(oldId);
      removed.evicted = true;
      discardForming(removed);
      if (historyQueue.has(removed)) {
        historyQueue.get(removed).resolve();
        historyQueue.delete(removed);
      }
      if (!removed.frame.entries.size && removed.key.timeframe !== key.timeframe) {
        closeFrame(removed.frame);
        frames.delete(removed.key.timeframe);
      }
    }
    let frame = frames.get(key.timeframe);
    if (!frame) {
      frame = { timeframe: key.timeframe, step: candleDurations[key.timeframe], depth: historyDepth ?? historyDepthFor(key.timeframe),
        entries: new Map(), forming: new Map(),
        delay: reconnectMs, connected: false };
      frames.set(key.timeframe, frame);
    }
    const series = { key, frame, bars: new Map(), absent: new Set(), latestClosed: -1, version: 0, historyVersion: 0 };
    if (frame.connected && frame.formingSlot === currentSlot(frame.step)) {
      const observed = frame.forming.get(key.symbol);
      if (observed && !observed.candle.isClosed) mergeBar(series, observed);
    }
    frame.entries.set(key.symbol, series);
    seriesById.set(id, series);
    connect(frame);
    return series;
  }

  async function loadHistory(series, range, rangeEnd) {
    const pageWidth = MAX_HISTORY_PAGE * series.frame.step;
    for (let end = range.end; end > range.start; end -= pageWidth) {
      if (series.evicted || lifecycle.signal.aborted) return;
      const start = Math.max(range.start, end - pageWidth);
      await loadHistoryPage(series, { start, end }, rangeEnd);
    }
  }

  async function loadHistoryPage(series, range, rangeEnd) {
    const { frame, key } = series;
    const url = new URL('/api/candles/history', base);
    url.searchParams.set('timeframe', key.timeframe);
    url.searchParams.set('symbol', key.symbol);
    if (!series.lastRequest && range.end === rangeEnd) {
      url.searchParams.set('before', String(range.end));
      url.searchParams.set('limit', String((range.end - range.start) / frame.step));
    } else {
      url.searchParams.set('start', String(range.start));
      url.searchParams.set('end', String(range.end));
    }
    series.lastRequest = { at: now(), rangeEnd };
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(historyTimeoutMs)]);
    const response = await fetchCandle(url, { credentials: 'omit', redirect: 'error', signal });
    const data = await boundedJSON(response);
    if (data?.timeframe !== key.timeframe || !timestamp(data.start) || !timestamp(data.end) ||
        data.start < range.start || data.end > range.end || data.start > data.end ||
        data.start % frame.step || data.end % frame.step || !object(data.candles)) throw new Error('Invalid candle history response');
    const bars = data.candles[key.symbol];
    const slots = (range.end - range.start) / frame.step;
    if (!Array.isArray(bars) || bars.length > slots) throw new Error('Invalid candle history series');
    const entries = bars.map(raw => readBar(raw, frame.step));
    if (entries.some(entry => !entry?.candle.isClosed || entry.candle.openTime < data.start || entry.candle.openTime >= data.end)) {
      throw new Error('Invalid closed candle history');
    }
    if (series.evicted || lifecycle.signal.aborted) return;
    for (const entry of entries) mergeBar(series, entry);
    const absent = data.confirmed_absent?.[key.symbol];
    if (Array.isArray(absent)) for (const range of absent.slice(0, slots)) {
      if (!timestamp(range?.start) || !timestamp(range?.end) || range.start < data.start || range.end > data.end ||
          range.start >= range.end || range.start % frame.step || range.end % frame.step) continue;
      for (let open = range.start; open < range.end; open += frame.step) if (!series.bars.has(open)) series.absent.add(open);
    }
  }

  function pumpHistory() {
    while (!lifecycle.signal.aborted && readingHistory < maxHistoryRequests && historyQueue.size) {
      const [series, { range, rangeEnd, resolve }] = historyQueue.entries().next().value;
      historyQueue.delete(series);
      readingHistory++;
      void loadHistory(series, range, rangeEnd).catch(() => {
        // The returned coverage will remain incomplete, and the next snapshot can retry.
      }).finally(() => {
        readingHistory--;
        resolve();
        pumpHistory();
      });
    }
  }

  async function snapshot({ symbol, timeframe }, { signal } = {}) {
    lifecycle.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (!isSymbol(symbol) || !Object.hasOwn(candleDurations, timeframe)) throw new Error('Invalid public candle selection');
    const key = { source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear', symbol, timeframe };
    const series = entryFor(key);
    const { step } = series.frame;
    const windowAt = () => {
      const end = currentSlot(step);
      return { start: Math.max(0, end - series.frame.depth * step), end };
    };
    const wanted = windowAt();
    const missing = missingRange(series, step, wanted.start, wanted.end);
    if (missing && !series.pending && (series.lastRequest?.rangeEnd !== wanted.end || now() - series.lastRequest.at >= HISTORY_RETRY_MS)) {
      series.pending = new Promise(resolve => {
        historyQueue.set(series, { range: missing, rangeEnd: wanted.end, resolve });
        pumpHistory();
      }).finally(() => { series.pending = undefined; });
    }
    if (series.pending) await awaitOwn(series.pending, signal);
    lifecycle.signal.throwIfAborted();
    signal?.throwIfAborted();
    const { start, end } = windowAt();
    trim(series, step, end);
    const candles = [...series.bars.values()].map(({ candle }) => ({ ...candle })).sort((a, b) => a.openTime - b.openTime);
    const latest = candles.at(-1);
    const liveConnected = series.frame.connected;
    const result = {
      key, candles, historyComplete: !series.evicted && start < end && !missingRange(series, step, start, end), liveConnected,
      liveCurrent: liveConnected && latest?.openTime === end && latest?.isClosed === false,
      expectedOpenTime: end, latestEventTime: latest?.eventTime ?? null,
    };
    if (result.historyComplete && result.liveCurrent) {
      issuedSnapshots.set(result, { series, version: series.version, historyVersion: series.historyVersion,
        eventTime: latest.eventTime, socket: series.frame.socket, slot: end });
    }
    return result;
  }

  /** Revalidate at response assembly, after the asynchronous Pine step. No I/O. */
  function isSnapshotCurrent(result, { allowFormingUpdates = false } = {}) {
    const proof = issuedSnapshots.get(result);
    if (!proof || lifecycle.signal.aborted) return false;
    const { series, version, historyVersion, eventTime, socket, slot } = proof;
    if (series.evicted || currentSlot(series.frame.step) !== slot ||
        !series.frame.connected || series.frame.socket !== socket || socket.readyState !== 1) return false;
    if (!allowFormingUpdates) return series.version === version;
    const forming = series.bars.get(slot)?.candle;
    return series.historyVersion === historyVersion && forming?.isClosed === false && forming.eventTime >= eventTime;
  }

  function close() {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    for (const { resolve } of historyQueue.values()) resolve();
    historyQueue.clear();
    for (const frame of frames.values()) closeFrame(frame);
    frames.clear();
    seriesById.clear();
  }
  return { snapshot, isSnapshotCurrent, close };
}
