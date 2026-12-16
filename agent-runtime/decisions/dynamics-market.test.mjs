import assert from 'node:assert/strict';
import test from 'node:test';
import { collectDynamicsMarket, collectStrategyMarkets, createDynamicsHistory } from './dynamics-market.mjs';

const agentId = 'c288b0f3-e6c9-495f-b1da-9cd45b67112e';
const revision = 22;
const stamp = 1_800_000_000_000;
const screener = 'Скринер';
const selection = { schemaVersion: 1, exchange: 'bybit', market: 'linear', frequencyFeatureBase: '180000' };
const config = { mode: 'trade', name: 'Динамика 2', screenerConfigs: [{ name: screener, config: selection }] };
const rowMetricSources = { current_price: 'prices', market_din: 'frequency_feature', dev_din: 'frequency_feature', delta_mp: 'frequency_feature' };
const source = (asOfMs) => ({ status: 'fresh', asOfMs, ageMs: 0 });
const row = (symbol, time = stamp, price = 10) => ({ symbol,
  metrics: { current_price: price, market_din: 0, dev_din: 0, delta_mp: 0, unused: 900 },
  sources: { prices: source(time), frequency_feature: source(time) },
});

function context({ rows, at = stamp, id = String(at), offset = 0, limit = 100, status = 'fresh',
  useConfig = config, useRevision = revision } = {}) {
  const end = offset + limit;
  const market = { schemaVersion: 1, snapshotId: id, snapshotStatus: status, asOfMs: at, rowMetricSources,
    rows: rows.slice(offset, end), page: { offset, limit, total: rows.length, nextOffset: end < rows.length ? end : null } };
  return { agentId, revision: useRevision, config: useConfig, market,
    ...(useConfig.screenerConfigs && { markets: [{ name: useConfig.screenerConfigs[0].name, market }] }) };
}

test('collects every candidate of a named screener while retaining known page order and generation', async () => {
  const rows = Array.from({ length: 205 }, (_, i) => row(`X${i}USDT`));
  const requests = [];
  const result = await collectDynamicsMarket({ agentId, revision, config, readPage: async (request) => {
    requests.push(request);
    return context({ rows, ...request });
  } });
  assert.deepEqual(requests.map(({ screener: name, offset, limit }) => [name, offset, limit]),
    [[screener, 0, 100], [screener, 100, 100], [screener, 200, 100]]);
  assert.deepEqual(result.market.rows, rows);
  assert.equal(result.markets[0].market, result.market);
  assert.deepEqual(result.market.page, { offset: 0, limit: 205, total: 205, nextOffset: null });
});

test('reads an empty legacy screener without sending a named query', async () => {
  const legacy = { mode: 'trade', name: 'Динамика 2', screenerConfig: selection };
  const result = await collectDynamicsMarket({ agentId, revision, config: legacy, readPage: async (req) => {
    assert.equal(req.screener, undefined);
    return context({ rows: [], useConfig: legacy, ...req });
  } });
  const view = createDynamicsHistory().push(result, stamp);
  assert.equal(view.screener, screener);
  assert.deepEqual(view.rows, []);
  assert.deepEqual(view.coverage, { examined: 0, total: 0, complete: true, fresh: 0, unassessed: 0, repeated: 0, warmingUp: 0 });
});

test('does not combine snapshot generations and restarts the full scan once', async () => {
  const rows = Array.from({ length: 101 }, (_, i) => row(`X${i}USDT`));
  const offsets = [];
  const result = await collectDynamicsMarket({ agentId, revision, config, readPage: async (request) => {
    offsets.push(request.offset);
    return context({ rows, id: offsets.length === 1 ? 'before' : 'after', ...request });
  } });
  assert.deepEqual(offsets, [0, 100, 0, 100]);
  assert.equal(result.market.snapshotId, 'after');
  assert.equal(result.market.rows.length, 101);

  let attempts = 0;
  await assert.rejects(collectDynamicsMarket({ agentId, revision, config, readPage: async (request) =>
    context({ rows, id: `snapshot-${++attempts}`, ...request }),
  }), { code: 'snapshotChanged' });
  assert.equal(attempts, 4);
});

test('fails closed on duplicate symbols, stale pages, bad bounds, revision and config changes', async () => {
  const rows = Array.from({ length: 101 }, (_, i) => row(`X${i}USDT`));
  const collectWith = (build) => collectDynamicsMarket({ agentId, revision, config,
    readPage: async (request) => build(context({ rows, ...request }), request) });
  await assert.rejects(collectWith((r, page) => {
    if (page.offset) r.market.rows[0] = rows[0];
    return r;
  }), { code: 'incomplete' });
  await assert.rejects(collectWith((r) => {
    r.market.snapshotStatus = 'stale';
    return r;
  }), { code: 'unavailable' });
  await assert.rejects(collectWith((r) => {
    r.market.page.nextOffset = 1;
    return r;
  }), { code: 'incomplete' });
  await assert.rejects(collectWith((r, page) => page.offset ? { ...r, revision: revision + 1 } : r), { code: 'revisionChanged' });
  await assert.rejects(collectWith((r) => ({ ...r, config: { ...config, name: 'different' } })), { code: 'revisionChanged' });
});

test('rejects unknown multipage coverage, oversized lists and an aborted read', async () => {
  await assert.rejects(collectDynamicsMarket({ agentId, revision, config, readPage: async (request) =>
    context({ rows: Array.from({ length: 1001 }, (_, i) => row(`X${i}USDT`)), ...request }),
  }), { code: 'incomplete' });
  const abort = new AbortController();
  abort.abort(new Error('interrupted check'));
  await assert.rejects(collectDynamicsMarket({ agentId, revision, config, signal: abort.signal,
    readPage: async () => assert.fail('aborted collection should not perform I/O'),
  }), /interrupted check/);
});

test('adds only jointly new price and activity samples, preserves zero and holds at most three points', () => {
  const history = createDynamicsHistory();
  const push = (time, value, options = {}) => history.push(context({ rows: [value], at: time, ...options }), time);
  const first = push(stamp, row('EVAAUSDT'));
  assert.deepEqual(first.rows[0].points[0], { price: 10, activity: 0, deviation: 0, impulse: 0, priceAtMs: stamp, activityAtMs: stamp });
  assert.equal(first.coverage.warmingUp, 1);
  assert.deepEqual(push(stamp, row('EVAAUSDT')).rows, [{ symbol: 'EVAAUSDT', points: [] }]);

  const skew = row('EVAAUSDT', stamp + 5_000, 30);
  skew.sources.frequency_feature = source(stamp);
  const repeated = push(stamp + 5_000, skew);
  assert.deepEqual(repeated.rows, [{ symbol: 'EVAAUSDT', points: [] }]);
  assert.equal(repeated.coverage.repeated, 1);

  for (let i = 1; i <= 3; i++) {
    const time = stamp + i * 7_000;
    const result = push(time, row('EVAAUSDT', time, 10 + i));
    assert.equal(result.rows[0].points.length, Math.min(i + 1, 3));
    assert.equal(result.rows[0].points.at(-1).price, 10 + i);
    assert.equal(result.coverage.warmingUp, i < 2 ? 1 : 0);
    if (i === 3) assert.deepEqual(result.rows[0].points.map((p) => p.price), [11, 12, 13]);
  }
});

test('insufficient page, unavailable metrics and expired or future row clocks do not produce evidence', () => {
  const history = createDynamicsHistory();
  const good = row('EVAAUSDT');
  const stale = row('BTCUSDT', stamp - 30_001);
  const future = row('ETHUSDT', stamp + 1);
  const missing = row('ZECUSDT');
  delete missing.sources.frequency_feature;
  const rows = [good, stale, future, missing];
  const partial = history.push(context({ rows, limit: 1 }), stamp);
  assert.equal(partial.coverage.complete, false);
  assert.deepEqual(partial.rows, []);
  const result = history.push(context({ rows }), stamp);
  assert.deepEqual(result.rows.filter((r) => r.points.length).map((r) => r.symbol), ['EVAAUSDT']);
  assert.equal(result.rows.length, rows.length);
  assert.equal(result.coverage.unassessed, 3);
  assert.equal(result.coverage.fresh, 1);
  assert.equal(result.coverage.warmingUp, 1);
  assert.equal(history.push(context({ rows }), stamp + 15_001).coverage.complete, false);
});

test('requires fresh evidence for every saved screener filter', () => {
  const useConfig = { ...config, screenerConfigs: [{ name: screener,
    config: { ...selection, filters: [{ metric: 'quote_volume', min: 10_000 }] } }] };
  const rows = [row('EVAAUSDT'), row('BTCUSDT'), row('ETHUSDT')];
  for (const item of rows) {
    item.metrics.quote_volume = 12_000;
    item.sources.price_window = source(stamp);
  }
  rows[1].sources.price_window = source(stamp - 30_001);
  rows[2].metrics.quote_volume = 9_999;
  const snapshot = context({ rows, useConfig });
  snapshot.market.rowMetricSources = { ...rowMetricSources, quote_volume: 'price_window' };
  const result = createDynamicsHistory().push(snapshot, stamp);
  assert.deepEqual(result.rows.filter((item) => item.points.length).map((item) => item.symbol), ['EVAAUSDT']);
  assert.equal(result.coverage.unassessed, 2);
});

test('resets the evidence buffer on a revised strategy or changed screener config', () => {
  const history = createDynamicsHistory();
  const push = (n, opts = {}) => {
    const at = stamp + n * 10_000;
    return history.push(context({ rows: [row('EVAAUSDT', at)], at, ...opts }), at);
  };
  assert.equal(push(0).rows[0].points.length, 1);
  assert.equal(push(1).rows[0].points.length, 2);
  assert.equal(push(2, { useRevision: revision + 1 }).rows[0].points.length, 1);
  assert.equal(push(3, { useRevision: revision + 1 }).rows[0].points.length, 2);
  const changed = { ...config, screenerConfigs: [{ name: screener, config: { ...selection, frequencyFeatureBase: '15000' } }] };
  assert.equal(push(4, { useRevision: revision + 1, useConfig: changed }).rows[0].points.length, 1);
});

test('collects each prepared screener past page one, preserving names and independent page bounds', async () => {
  const useConfig = { ...config, screenerConfigs: ['Up', 'Down'].map((name) => ({ name, config: selection })) };
  const requests = [];
  const readPage = async (request) => {
    requests.push([request.screener, request.offset]);
    const rows = Array.from({ length: request.screener === 'Up' ? 101 : 202 }, (_, i) => row(`X${i}USDT`));
    const page = context({ rows, useConfig, ...request });
    page.markets[0].name = request.screener;
    return page;
  };
  const result = await collectStrategyMarkets({ agentId, revision, config: useConfig, readPage });
  assert.equal(result.market, result.markets[0].market);
  assert.deepEqual(result.markets.map(({ name, market }) => [name, market.rows.length]), [['Up', 101], ['Down', 202]]);
  assert.deepEqual(requests, [['Up', 0], ['Down', 0], ['Up', 100], ['Down', 100], ['Down', 200]]);
  await assert.rejects(collectStrategyMarkets({ agentId, revision, config: useConfig, readPage: async (req) => {
    const page = await readPage(req);
    if (req.screener === 'Down') page.market.asOfMs++;
    return page;
  } }), { code: 'snapshotChanged' });
});
