import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createCandleSource } from './candles.mjs';

const step = 300_000;
const slot = 1_800_000;
const symbol = 'BTCUSDT';
const timeframe = '5m';

function bar(openTime, { close = 101, eventTime = openTime + 1_000, closed = true, revision } = {}) {
  return {
    timestamp_open: openTime, event_time: eventTime, is_closed: closed,
    open_price: 100, high_price: 110, low_price: 95, close_price: close,
    base_volume: 4, quote_volume: 404, ...(revision === undefined ? {} : { revision }),
  };
}

class Socket extends EventTarget {
  readyState = 0;

  constructor(url) {
    super();
    this.url = url;
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }

  sendBars(candles) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ timeframe, candles }) }));
  }
}

function fixture(t, history = (start, end) => [start, start + step].filter(open => open < end).map(open => bar(open)), options = {}) {
  let time = slot + 8_000;
  const sockets = [];
  const calls = [];
  const source = createCandleSource({
    origin: 'http://localhost:8080', historyDepth: 2, reconnectMs: 1, now: () => time,
    makeWebSocket: url => {
      const ws = new Socket(url);
      sockets.push(ws);
      return ws;
    },
    fetch: async (target, options) => {
      const url = new URL(target);
      const query = url.searchParams;
      const end = Number(query.get('end') ?? query.get('before'));
      const start = query.has('start') ? Number(query.get('start')) : end - Number(query.get('limit')) * step;
      const requested = query.get('symbol');
      calls.push({ url, options });
      const result = await history(start, end, requested);
      if (result instanceof Response) return result;
      const { candles, confirmed_absent } = Array.isArray(result) ? { candles: result } : result;
      return Response.json({
        timeframe, start, end, next_before: null, catalog_version: 'fixture',
        candles: { [requested]: candles }, ...(confirmed_absent && { confirmed_absent }),
      });
    },
    ...options,
  });
  t.after(() => source.close());
  return { source, sockets, calls, setTime: value => { time = value; } };
}

test('warms deep screener series in bounded pages and retries only missing history', async t => {
  for (const [interval, minutes, depth] of [['1m', 1, 1440], ['5m', 5, 1000]]) {
    const duration = minutes * 60_000;
    const end = depth * duration;
    let now = end + 1_000;
    const pages = [];
    const source = createCandleSource({
      origin: 'http://localhost:8080', now: () => now, makeWebSocket: url => new Socket(url),
      fetch: async ({ searchParams: query }) => {
        const until = Number(query.get('end') ?? query.get('before'));
        const start = query.has('start') ? Number(query.get('start')) : until - Number(query.get('limit')) * duration;
        const length = (until - start) / duration;
        pages.push(length);
        const candles = Array.from({ length }, (_, i) => bar(start + i * duration));
        if (start === 0 && length > 1) candles.shift();
        return Response.json({ timeframe: interval, start, end: until, candles: { [symbol]: candles } });
      },
    });
    t.after(() => source.close());
    const read = () => source.snapshot({ symbol, timeframe: interval });
    assert.equal((await read()).historyComplete, false);
    assert.deepEqual(pages, minutes === 1 ? [500, 500, 440] : [500, 500]);
    now += 3_000;
    const complete = await read();
    assert.equal(pages.at(-1), 1);
    assert.equal(complete.historyComplete, true);
    assert.equal(complete.candles.length, depth);
    assert.equal(complete.candles[0].openTime, 0);
    assert.equal(complete.candles.at(-1).openTime, end - duration);
  }
});

test('shares one public candle stream per timeframe and one warmup for identical requests, with forming bar parity', async t => {
  const { source, sockets, calls } = fixture(t);
  const one = source.snapshot({ symbol, timeframe });
  const same = source.snapshot({ symbol, timeframe });
  const other = source.snapshot({ symbol: 'ETHUSDT', timeframe });
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'ws://localhost:8080/api/candles/ws?timeframe=5m');
  sockets[0].open();
  sockets[0].sendBars({ [symbol]: [bar(slot, { close: 103, closed: false })] });
  const [a, b, c] = await Promise.all([one, same, other]);
  assert.deepEqual(a, b);
  assert.equal(c.liveCurrent, false);
  assert.equal(c.historyComplete, true);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url, options }) => url.pathname === '/api/candles/history' &&
    options.credentials === 'omit' && options.redirect === 'error' && !options.headers));
  assert.deepEqual(a.key, { source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear', symbol, timeframe });
  assert.equal(a.historyComplete, true);
  assert.equal(a.liveConnected, true);
  assert.equal(a.liveCurrent, true);
  assert.equal(a.expectedOpenTime, slot);
  assert.deepEqual(a.candles.at(-1), {
    openTime: slot, closeTime: slot + step, eventTime: slot + 1_000, isClosed: false,
    open: 100, high: 110, low: 95, close: 103, volume: 4,
  });
});

test('a later Pine batch uses a current forming candle already seen on the same socket', async t => {
  const { source, sockets, setTime } = fixture(t);
  const initial = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  sockets[0].sendBars({
    ETHUSDT: [bar(slot, { close: 103, closed: false, revision: 3 }),
      bar(slot, { close: 102, closed: false, revision: 2, eventTime: slot + 2_000 })],
    SOLUSDT: [bar(slot, { closed: false })],
  });
  await initial;
  const later = await source.snapshot({ symbol: 'ETHUSDT', timeframe });
  assert.equal(later.historyComplete, true);
  assert.equal(later.liveCurrent, true);
  assert.equal(later.candles.at(-1).close, 103);
  assert.equal(source.isSnapshotCurrent(later), true);

  setTime(slot + step + 1_000);
  assert.equal((await source.snapshot({ symbol: 'SOLUSDT', timeframe })).liveCurrent, false);
});

test('a later Pine batch never reuses cached forming data from before a reconnect', async t => {
  const { source, sockets } = fixture(t);
  const initial = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  sockets[0].sendBars({ ETHUSDT: [bar(slot, { closed: false })] });
  await initial;
  sockets[0].close();
  while (sockets.length === 1) await sleep(1);
  sockets[1].open();
  const later = await source.snapshot({ symbol: 'ETHUSDT', timeframe });
  assert.equal(later.liveConnected, true);
  assert.equal(later.liveCurrent, false);
});

test('observation can use a sampled bar after a newer tick but not after a history correction', async t => {
  const { source, sockets } = fixture(t);
  const pending = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  sockets[0].sendBars({ [symbol]: [bar(slot, { closed: false })] });
  const sampled = await pending;
  const options = { allowFormingUpdates: true };
  sockets[0].sendBars({ [symbol]: [bar(slot, { closed: false, close: 102, eventTime: slot + 2_000 })] });
  assert.equal(source.isSnapshotCurrent(sampled), false);
  assert.equal(source.isSnapshotCurrent(sampled, options), true);

  sockets[0].sendBars({ [symbol]: [bar(slot - step, { close: 103, eventTime: slot + 2_500 })] });
  assert.equal(source.isSnapshotCurrent(sampled, options), false);
});

test('blocks current readiness after disconnect and does not reuse an old forming bar on reconnect', async t => {
  const { source, sockets } = fixture(t);
  const initial = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  sockets[0].sendBars({ [symbol]: [bar(slot, { closed: false })] });
  await initial;
  sockets[0].close();
  const dropped = await source.snapshot({ symbol, timeframe });
  assert.equal(dropped.liveConnected, false);
  assert.equal(dropped.liveCurrent, false);
  assert.equal(dropped.candles.length, 2);
  assert.ok(dropped.candles.every(candle => candle.isClosed));
  await sleep(20);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal((await source.snapshot({ symbol, timeframe })).liveCurrent, false);
  sockets[1].sendBars({ [symbol]: [bar(slot, { closed: false })] });
  assert.equal((await source.snapshot({ symbol, timeframe })).liveCurrent, true);
});

test('replays current bar revisions without accepting an older or unclosed copy of a closed candle', async t => {
  const { source, sockets, setTime } = fixture(t);
  const initial = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  sockets[0].sendBars({ [symbol]: [
    bar(slot, { close: 104, eventTime: slot + 3000, closed: false, revision: 3 }),
    bar(slot, { close: 102, eventTime: slot + 4000, closed: false, revision: 2 }),
  ] });
  assert.equal((await initial).candles.at(-1).close, 104);
  sockets[0].sendBars({ [symbol]: [
    bar(slot, { close: 106, eventTime: slot + step, revision: 4 }),
    bar(slot, { close: 102, eventTime: slot + step + 1, closed: false, revision: 5 }),
  ] });
  setTime(slot + step + 8_000);
  sockets[0].sendBars({ [symbol]: [bar(slot + step, { close: 108, closed: false })] });
  const rolled = await source.snapshot({ symbol, timeframe });
  assert.deepEqual(rolled.candles.map(({ openTime, close, isClosed }) => [openTime, close, isClosed]), [
    [slot - step, 101, true], [slot, 106, true], [slot + step, 108, false],
  ]);
  assert.equal(rolled.historyComplete, true);
  assert.equal(rolled.liveCurrent, true);
});

test('marks unexplained history holes incomplete and accepts explicitly confirmed prelisting slots', async t => {
  let confirm = false;
  const { source, setTime } = fixture(t, (start, end) => ({
    candles: confirm ? [] : [bar(end - step)],
    confirmed_absent: confirm ? { [symbol]: [{ start, end }] } : undefined,
  }));
  assert.equal((await source.snapshot({ symbol, timeframe })).historyComplete, false);
  confirm = true;
  setTime(slot + 38_000);
  const recovered = await source.snapshot({ symbol, timeframe });
  assert.equal(recovered.historyComplete, true);
  assert.equal(recovered.candles.length, 1);
});

test('cancelling one observer does not cancel the history warmup of the other', async t => {
  let complete;
  const { source, calls } = fixture(t, (start, end) => new Promise(resolve => {
    complete = () => resolve([bar(start), bar(end - step)]);
  }));
  const stop = new AbortController();
  const cancelled = source.snapshot({ symbol, timeframe }, { signal: stop.signal });
  const active = source.snapshot({ symbol, timeframe });
  stop.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  complete();
  assert.equal((await active).historyComplete, true);
  assert.equal(calls.length, 1);
});

test('bounds simultaneous history warmups below the Cozy history reader capacity', async t => {
  let active = 0;
  let peak = 0;
  const { source } = fixture(t, async (start, end) => {
    active++;
    peak = Math.max(peak, active);
    await sleep(12);
    active--;
    return [bar(start), bar(end - step)];
  });
  const results = await Promise.all(['BTCUSDT', 'ADAUSDT', 'SOLUSDT', 'ETHUSDT', 'SUIUSDT']
    .map(symbol => source.snapshot({ symbol, timeframe })));
  assert.ok(results.every(result => result.historyComplete));
  assert.equal(peak, 2);
});

test('validates the issued snapshot without I/O and invalidates accepted bar corrections only', async t => {
  const { source, sockets, calls } = fixture(t);
  const initial = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  sockets[0].sendBars({ [symbol]: [bar(slot, { closed: false, revision: 3 })] });
  const issued = await initial;
  assert.equal(source.isSnapshotCurrent(issued), true);
  assert.equal(source.isSnapshotCurrent({ ...issued }), false);

  // An older revision does not invalidate this exact snapshot, even with a newer event clock.
  sockets[0].sendBars({ [symbol]: [bar(slot, { closed: false, revision: 2, eventTime: slot + 8_000 })] });
  assert.equal(source.isSnapshotCurrent(issued), true);
  sockets[0].sendBars({ [symbol]: [bar(slot, { closed: false, close: 109, revision: 4 })] });
  assert.equal(source.isSnapshotCurrent(issued), false);

  const corrected = await source.snapshot({ symbol, timeframe });
  assert.equal(source.isSnapshotCurrent(corrected), true);
  // A correction to closed history also changes the inputs to Pine, without touching the live tail.
  sockets[0].sendBars({ [symbol]: [bar(slot - step, { close: 106, eventTime: slot + 3_000 })] });
  assert.equal(source.isSnapshotCurrent(corrected), false);
  assert.equal(calls.length, 1);
});

test('invalidates an in-flight snapshot on disconnect, reconnection, and the next bar epoch', async t => {
  const { source, sockets, setTime } = fixture(t);
  const initial = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  const forming = { [symbol]: [bar(slot, { closed: false })] };
  sockets[0].sendBars(forming);
  const issued = await initial;
  sockets[0].close();
  assert.equal(source.isSnapshotCurrent(issued), false);
  await sleep(20);
  sockets[1].open();
  sockets[1].sendBars(forming);
  const reconnected = await source.snapshot({ symbol, timeframe });
  assert.equal(source.isSnapshotCurrent(reconnected), true);
  assert.equal(source.isSnapshotCurrent(issued), false);
  setTime(slot + step);
  assert.equal(source.isSnapshotCurrent(reconnected), false);
});

test('invalidates an in-flight snapshot when its series is evicted even if the same live socket survives', async t => {
  const { source, sockets } = fixture(t, undefined, { maxSeries: 1 });
  const initial = source.snapshot({ symbol, timeframe });
  sockets[0].open();
  sockets[0].sendBars({ [symbol]: [bar(slot, { closed: false })] });
  const issued = await initial;
  assert.equal(source.isSnapshotCurrent(issued), true);
  await source.snapshot({ symbol: 'ETHUSDT', timeframe });
  assert.equal(sockets.length, 1);
  assert.equal(source.isSnapshotCurrent(issued), false);
});

test('rejects credentials and non-local cleartext candle origins before attempting a connection', () => {
  for (const origin of ['http://example.test', 'http://secret@localhost', 'https://example.test/path']) {
    assert.throws(() => createCandleSource({ origin }), /origin/i);
  }
});
