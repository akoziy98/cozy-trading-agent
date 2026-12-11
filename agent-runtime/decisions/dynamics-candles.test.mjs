import assert from 'node:assert/strict';
import test from 'node:test';
import { createDynamicsCandleReader } from './dynamics-candles.mjs';

const minute = 60_000;
const mark = 1_800_000_000_000;
const origin = 'https://cozy.example';
const symbol = 'APEUSDT';

function page(end = mark) {
  const start = end - 60 * minute;
  const candles = Array.from({ length: 60 }, (_, index) => {
    const timestampOpen = start + minute * index;
    return { timestamp_open: timestampOpen, event_time: timestampOpen + minute, is_closed: true,
      open_price: 2, high_price: 3, low_price: 2, close_price: 3, base_volume: 0, quote_volume: 0 };
  });
  return { timeframe: '1m', start, end, next_before: start, catalog_version: 'fixture', candles: { [symbol]: candles } };
}

test('reads exactly one hour of closed minutes before the signal, without credentials or redirects', async () => {
  const calls = [];
  const read = createDynamicsCandleReader({ origin, now: () => mark + 50_000, fetch: async (target, options) => {
    calls.push({ target: String(target), options });
    return Response.json(page());
  } });

  const result = await read({ symbol, asOfMs: mark + 1_234 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, `${origin}/api/candles/history?timeframe=1m&symbol=APEUSDT&before=1800000000000&limit=60`);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers, undefined);
  assert.equal(calls[0].options.body, undefined);
  assert(calls[0].options.signal instanceof AbortSignal);
  assert.equal(result.length, 60);
  assert.deepEqual(result[0], { openTimeMs: mark - 60 * minute, open: 2, high: 3, low: 2, close: 3, quoteVolume: 0 });
  assert.equal(result.at(-1).openTimeMs, mark - minute);
});

test('rejects gaps, duplicates, misordered bars, forming or future candles, and mismatched coverage', async (t) => {
  for (const [name, change] of Object.entries({
    gap: (data, rows) => rows.splice(24, 1),
    duplicate: (data, rows) => { rows[2] = rows[1]; },
    order: (data, rows) => { [rows[1], rows[2]] = [rows[2], rows[1]]; },
    forming: (data, rows) => { rows[59].is_closed = false; },
    'future open': (data, rows) => { rows[59].timestamp_open = mark; },
    'future event': (data, rows) => { rows[0].event_time = mark + 1; },
    'invalid prices': (data, rows) => { rows[0].high_price = 0; },
    'invalid turnover': (data, rows) => { rows[0].quote_volume = -1; },
    'wrong range': (data) => { data.end += minute; },
    'wrong symbol': (data) => { data.candles = { BTCUSDT: data.candles[symbol] }; },
  })) await t.test(name, async () => {
    const data = page();
    change(data, data.candles[symbol]);
    const read = createDynamicsCandleReader({ origin, now: () => mark + 500, fetch: async () => Response.json(data) });
    await assert.rejects(read({ symbol, asOfMs: mark }), { code: 'incompleteHistory' });
  });
});

test('bounds and reuses only complete successful history, never leaking later publications into an earlier signal', async () => {
  let time = mark + 2_500;
  let requests = 0;
  const read = createDynamicsCandleReader({ origin, now: () => time, fetch: async (target) => {
    requests++;
    const end = Number(new URL(target).searchParams.get('before'));
    const data = page(end);
    data.candles[symbol][3].event_time = end + 500;
    if (requests === 1) data.candles[symbol].pop();
    return Response.json(data);
  } });

  await assert.rejects(read({ symbol, asOfMs: mark + 2_000 }), { code: 'incompleteHistory' });
  const first = await read({ symbol, asOfMs: mark + 2_000 });
  assert(Object.isFrozen(first) && Object.isFrozen(first[0]));
  assert.strictEqual(await read({ symbol, asOfMs: mark + 1_500 }), first);
  assert.equal(requests, 2);
  await assert.rejects(read({ symbol, asOfMs: mark + 100 }), { code: 'incompleteHistory' });
  assert.equal(requests, 3);
  time += minute;
  assert.notStrictEqual(await read({ symbol, asOfMs: mark + 2_000 }), first);
  assert.equal(requests, 4);
  const next = await read({ symbol, asOfMs: time });
  assert.equal(next.at(-1).openTimeMs, mark);
  assert.equal(requests, 5);
});

test('rejects URLs with credentials, unknown anchors, oversized bodies, and cancellation without a fallback request', async () => {
  assert.throws(() => createDynamicsCandleReader({ origin: 'https://user:password@cozy.example' }));
  assert.throws(() => createDynamicsCandleReader({ origin: 'http://cozy.example' }));
  let requests = 0;
  const read = createDynamicsCandleReader({ origin, now: () => mark, fetch: async (_target, { signal }) => {
    if (++requests === 1) return new Response(' '.repeat(1024 * 1024));
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  await assert.rejects(read({ symbol: '../APEUSDT', asOfMs: mark }), { code: 'invalidRequest' });
  await assert.rejects(read({ symbol, asOfMs: mark + 1 }), { code: 'invalidRequest' });
  assert.equal(requests, 0);
  await assert.rejects(read({ symbol, asOfMs: mark }), { code: 'incompleteHistory' });
  const controller = new AbortController();
  const pending = read({ symbol, asOfMs: mark, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(read({ symbol, asOfMs: mark, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(requests, 2);
});
