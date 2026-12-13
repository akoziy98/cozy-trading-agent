import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cozyMarketTools, createCozyMarketTools } from './cozy-market-tools.mjs';

const origin = 'https://cozy.invalid';
const before = 1_800_000_000_000;
const frameAsOfMs = before + 25_000;
const step = 60_000;
const screener = 'Скринер';
const symbol = 'BTCUSDT';
const scopes = [{ name: screener, positions: ['ETHUSDT'], rows: [{ symbol,
  metrics: { current_price: 101, price_delta_per: 2, market_din: 0, quote_volume: 7, liquidations_usdt: 9, account: 123 },
  metricTimes: { current_price: frameAsOfMs - 1, price_delta_per: frameAsOfMs + 1, market_din: frameAsOfMs - 30_000,
    quote_volume: frameAsOfMs - 30_001, liquidations_usdt: frameAsOfMs - 60_000, account: frameAsOfMs },
  sourceTimes: { prices: frameAsOfMs - 1, price_window: frameAsOfMs - 30_001,
    frequency_feature: frameAsOfMs - 30_000, liquidations: frameAsOfMs - 60_000 },
}] }];
const candle = (at = before - step) => ({ timestamp_open: at, event_time: at + step, is_closed: true,
  open_price: 100, high_price: 102, low_price: 99, close_price: 101, base_volume: 7, quote_volume: 710 });
const page = (rows, extra = {}) => ({ timeframe: '1m', start: before - 3 * step, end: before,
  candles: { BTCUSDT: rows }, ...extra });
const candleArgs = { screener, symbol, timeframe: '1m', limit: 3 };

test('exposes only the two scoped reads and rejects invalid arguments before calling fetch', async () => {
  assert.deepEqual(cozyMarketTools.map(tool => tool.name), ['cozy_screener_symbol', 'cozy_closed_candles']);
  const run = createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl: () => assert.fail('invalid fetch') });
  for (const [name, args, expected] of [
    ['unavailable_tool', candleArgs, 'invalid-input'],
    ['cozy_closed_candles', { ...candleArgs, limit: 61 }, 'invalid-input'],
    ['cozy_closed_candles', { ...candleArgs, timeframe: '2m' }, 'invalid-input'],
    ['cozy_closed_candles', { ...candleArgs, url: 'https://bad.invalid' }, 'invalid-input'],
    ['cozy_closed_candles', { ...candleArgs, symbol: 'SOLUSDT' }, 'out-of-scope'],
    ['cozy_screener_symbol', { screener: 'Другой', symbol }, 'out-of-scope'],
    ['cozy_screener_symbol', { screener, symbol, metrics: ['account'] }, 'invalid-input'],
    ['cozy_screener_symbol', { screener, symbol, metrics: ['current_price', 'current_price'] }, 'invalid-input'],
  ]) assert.equal((await run(name, args)).status, expected);
  assert.throws(() => createCozyMarketTools({ origin: 'https://user:pass@cozy.invalid', frameAsOfMs, scopes }));
});

test('serves the pinned fresh values and records only metrics actually disclosed', async () => {
  const seen = [];
  const run = createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl: () => assert.fail('market HTTP'),
    onReadMetrics: (...args) => seen.push(args) });
  const result = await run('cozy_screener_symbol', { screener, symbol,
    metrics: ['current_price', 'price_delta_per', 'market_din', 'quote_volume', 'liquidations_usdt'] });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.metrics, { current_price: { value: 101, asOfMs: frameAsOfMs - 1 },
    market_din: { value: 0, asOfMs: frameAsOfMs - 30_000 },
    liquidations_usdt: { value: 9, asOfMs: frameAsOfMs - 60_000 } });
  assert.deepEqual(result.missing, ['price_delta_per', 'quote_volume']);
  assert.deepEqual(result.availableMetrics, ['current_price', 'market_din', 'liquidations_usdt']);
  assert.deepEqual(seen, [[screener, symbol, ['current_price', 'market_din', 'liquidations_usdt']]]);
  assert.equal((await run('cozy_screener_symbol', { screener, symbol: 'ETHUSDT' })).status, 'unavailable');
  assert.equal(seen.length, 1);
});

test('lists additional available metric names without returning their values', async () => {
  const run = createCozyMarketTools({ origin, frameAsOfMs, scopes });
  const result = await run('cozy_screener_symbol', { screener, symbol, metrics: ['market_din'] });
  assert.deepEqual(Object.keys(result.metrics), ['market_din']);
  assert.deepEqual(result.availableMetrics, ['current_price', 'market_din', 'liquidations_usdt']);
});

test('pins read-only candle history before the aligned close and returns bars in chronological order', async () => {
  const run = createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl: async (target, options) => {
    const url = new URL(target);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, '/api/candles/history');
    assert.deepEqual(Object.fromEntries(url.searchParams), { symbol, timeframe: '1m', limit: '3', before: String(before) });
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(new Headers(options.headers).has('authorization'), false);
    return Response.json(page([candle(), candle(before - 3 * step), candle(before - 2 * step)]));
  } });
  const result = await run('cozy_closed_candles', candleArgs);
  assert.equal(result.status, 'ready');
  assert.equal(result.complete, true);
  assert.equal(result.endMs, before);
  assert.deepEqual(result.candles.map(row => row.openTimeMs), [before - 3 * step, before - 2 * step, before - step]);
  assert.deepEqual(result.candles[0], { openTimeMs: before - 3 * step, open: 100, high: 102, low: 99, close: 101, volume: 7, turnover: 710 });
  assert.deepEqual(result.gaps, []);
});

test('reads 4h and daily history at aligned UTC boundaries', async () => {
  for (const [timeframe, duration] of [['4h', 14_400_000], ['1d', 86_400_000]]) {
    const end = Math.floor(frameAsOfMs / duration) * duration;
    const start = end - duration;
    const run = createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl: async (target) => {
      assert.deepEqual(Object.fromEntries(new URL(target).searchParams), { symbol, timeframe, limit: '1', before: String(end) });
      return Response.json({ timeframe, start, end, candles: { BTCUSDT: [{ ...candle(start), event_time: end }] } });
    } });
    const result = await run('cozy_closed_candles', { screener, symbol, timeframe, limit: 1 });
    assert.equal(result.status, 'ready', timeframe);
    assert.equal(result.candles[0].openTimeMs, start);
  }
});

test('exposes gaps without including unclosed observations, late corrections or future bars', async () => {
  const confirmed = { BTCUSDT: [{ start: before - 3 * step, end: before - 2 * step }] };
  const run = createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl: async () => Response.json(page([
    candle(before - 2 * step), { ...candle(), event_time: frameAsOfMs + 1 }, { ...candle(), is_closed: false },
    { ...candle(), is_closed: undefined }, candle(before),
  ], { confirmed_absent: confirmed })) });
  const result = await run('cozy_closed_candles', candleArgs);
  assert.equal(result.status, 'partial');
  assert.equal(result.complete, false);
  assert.deepEqual(result.candles.map(row => row.openTimeMs), [before - 2 * step]);
  assert.deepEqual(result.gaps, [
    { startMs: before - 3 * step, endMs: before - 2 * step, status: 'confirmed-absent' },
    { startMs: before - step, endMs: before, status: 'missing' },
  ]);
});

test('allows an in-scope open position to read candles and bounds an oversized response', async () => {
  const run = createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl: async (url) => {
    assert.equal(new URL(url).searchParams.get('symbol'), 'ETHUSDT');
    return new Response(' '.repeat(130_000));
  } });
  const result = await run('cozy_closed_candles', { ...candleArgs, symbol: 'ETHUSDT' });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'invalid-history');
});

test('honors cancellation while a candle response body stalls', async () => {
  const controller = new AbortController();
  let startRead;
  const started = new Promise((resolve) => { startRead = resolve; });
  let cancelled = false;
  const run = createCozyMarketTools({ origin, frameAsOfMs, scopes, fetchImpl: async () => new Response(new ReadableStream({
    pull() { startRead(); return new Promise(() => {}); },
    cancel() { cancelled = true; },
  })) });
  const pending = run('cozy_closed_candles', candleArgs, { signal: controller.signal });
  await started;
  controller.abort();
  const result = await pending;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'cancelled');
  assert.equal(cancelled, true);
});
