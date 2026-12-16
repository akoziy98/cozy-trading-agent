import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createStrategyPineReader } from './strategy-pine.mjs';

const agentId = 'c288b0f3-e6c9-495f-b1da-9cd45b67112e';
const workspaceId = 'c288b0f3-e6c9-495f-b1da-9cd45b67122e';
const token = 'r'.repeat(43);
const indicatorId = 'saved F7';
const openTime = 1_800_000_000_000;
const clock = openTime + 1_000;
const makeSaved = (inputs, screenerPlotIds = null) => ({ workspaceId, indicator: {
  id: indicatorId, name: 'F7 from Workspace', source: '// fixture Pine source', revision: 1, inputs,
  showOnChart: false, showInScreener: true, screenerTimeframe: '5m', screenerPlotIds,
} });

test('active strategy resolves scoped saved Pine, reads enabled and discovered plots, and invalidates decisions after edits', async (t) => {
  let saved = makeSaved({ in_0: 6 });
  let etag = '"' + 'a'.repeat(64) + '"';
  let revoked = false;
  const requests = [];
  const series = { source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear', timeframe: '5m', symbol: 'BTCUSDT' };
  const candle = { openTime, eventTime: clock };
  const read = createStrategyPineReader({ origin: 'https://cozy.invalid', token, agentId, now: () => clock, refreshMs: 40,
    fetchImpl: async (url, { headers }) => {
      assert.equal(url, `https://cozy.invalid/api/agent/v1/agents/${agentId}/pine-indicators/${workspaceId}/saved%20F7`);
      assert.equal(headers.Authorization, `Bearer ${token}`);
      requests.push(headers['If-None-Match']);
      if (revoked) return new Response(null, { status: 401 });
      if (headers['If-None-Match'] === etag) return new Response(null, { status: 304, headers: { etag } });
      return Response.json(saved, { headers: { etag } });
    },
    openCandles: () => ({ snapshot: () => ({ key: series, candles: [candle], liveConnected: true, historyComplete: true, liveCurrent: true }), close() {} }),
    openEngine: () => ({ async evaluate({ definition }) {
      return { status: 'ready', asOf: clock, plots: ['fast', 'slow'].map((id, index) => ({
        meta: { id, title: index ? 'Slow' : 'Fast' }, points: [{ time: openTime, value: definition.inputs.in_0 + index }],
      })) };
    }, close() {} }),
  });
  t.after(() => read.close());
  const query = { agentId, revision: 4, references: [{ workspaceId, indicatorId }], screeners: [{ name: 'Signals', symbols: ['BTCUSDT'] }] };
  const initial = await read(query);
  const first = initial.screeners[0];
  assert.equal(first.selectionComplete, true);
  assert.deepEqual(first.columns.map(({ name }) => name), ['F7 from Workspace · Fast', 'F7 from Workspace · Slow']);
  assert.deepEqual(Object.values(first.rows[0].indicators).map(({ value }) => value), [6, 7]);
  assert.equal(read.isCurrent(initial), true);
  assert.doesNotMatch(JSON.stringify(initial), /fixture Pine source|in_0/);

  const waitNextRefresh = async () => {
    const minimum = requests.length + 1;
    for (let i = 0; requests.length < minimum && i < 80; i++) await delay(5);
    assert.ok(requests.length >= minimum, 'next configuration refresh must happen');
    await delay(0);
  };
  await waitNextRefresh();
  assert.equal(requests[1], etag);
  assert.equal(read.isCurrent(initial), true);

  saved = makeSaved({ in_0: 8 }, ['slow']);
  etag = '"' + 'b'.repeat(64) + '"';
  await waitNextRefresh();
  assert.equal(read.isCurrent(initial), false);
  const next = await read(query);
  const config = next.screeners[0];
  assert.equal(config.selectionComplete, true);
  assert.deepEqual(config.columns.map(({ id }) => id), [first.columns[1].id]);
  assert.equal(Object.values(config.rows[0].indicators)[0].value, 9);

  revoked = true;
  await waitNextRefresh();
  assert.equal(read.isCurrent(next), false);
  const last = (await read(query)).screeners[0];
  assert.equal(last.selectionComplete, false);
  assert.deepEqual(last.rows, []);
});

test('current observation columns survive an unrelated missing definition while strict evidence remains invalid', async (t) => {
  const unrelated = 'unrelated missing indicator';
  const series = { source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear', timeframe: '5m', symbol: 'BTCUSDT' };
  const candle = { openTime, eventTime: clock };
  const read = createStrategyPineReader({ origin: 'https://cozy.invalid', token, agentId, now: () => clock,
    fetchImpl: async (url) => new URL(url).pathname.endsWith('/' + encodeURIComponent(indicatorId))
      ? Response.json(makeSaved({}, ['fast'])) : new Response(null, { status: 404 }),
    openCandles: () => ({ snapshot: () => ({ key: series, candles: [candle], liveConnected: true, historyComplete: true, liveCurrent: true }), close() {} }),
    openEngine: () => ({ async evaluate() {
      return { status: 'ready', asOf: clock, plots: [{ meta: { id: 'fast', title: 'Fast' }, points: [{ time: openTime, value: 1 }] }] };
    }, close() {} }),
  });
  t.after(() => read.close());
  const result = await read({ agentId, revision: 1, references: [{ workspaceId, indicatorId }, { workspaceId, indicatorId: unrelated }],
    screeners: [{ name: 'Signals', symbols: ['BTCUSDT'] }] });
  const [column] = result.screeners[0].columns;
  assert.equal(read.isCurrent(result), false);
  assert.equal(read.fingerprint(result), undefined);
  assert.equal(read.isColumnCurrent(result, column), true);
  assert.equal(read.isColumnCurrent(result, { reference: { workspaceId, indicatorId: unrelated, plotId: 'fast' } }), false);
  assert.equal(read.isColumnCurrent(result, { reference: { workspaceId, indicatorId, plotId: 'not-selected' } }), false);
  await read.clear();
  assert.equal(read.isColumnCurrent(result, column), false);
});

test('selected Pine awaits every row in an explicit batch larger than the former default', async (t) => {
  const candle = { openTime, eventTime: clock };
  const symbols = Array.from({ length: 41 }, (_, number) => `TEST${number}USDT`);
  let unchangedTick = true;
  const read = createStrategyPineReader({ origin: 'https://cozy.invalid', token, agentId, now: () => clock,
    fetchImpl: async () => Response.json(makeSaved({}, ['fast'])),
    openCandles: () => ({ snapshot: ({ symbol }) => ({
      key: { source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear', timeframe: '5m', symbol },
      candles: [candle], liveConnected: true, historyComplete: true, liveCurrent: true,
    }), isSnapshotCurrent: (_, { allowFormingUpdates }) => unchangedTick || allowFormingUpdates, close() {} }),
    openEngine: () => ({ async evaluate() {
      return { status: 'ready', asOf: clock, plots: [{ meta: { id: 'fast', title: 'Fast' }, points: [{ time: openTime, value: 1 }] }] };
    }, close() {} }),
  });
  t.after(() => read.close());
  const query = { agentId, revision: 1, references: [{ workspaceId, indicatorId }], screeners: [{ name: 'Signals', symbols }] };
  const result = await read(query, { waitForCompletion: true, signal: AbortSignal.timeout(2_000) });
  assert.equal(read.isCurrent(result), true);
  assert.equal(result.screeners[0].complete, true);
  assert.deepEqual(result.screeners[0].rows.map(({ symbol }) => symbol), symbols);

  const single = { ...query, screeners: [{ name: 'Signals', symbols: ['TEST0USDT'] }] };
  const dispatch = await read(single, { waitForCompletion: true, retainSnapshots: true });
  assert.equal(read.isCurrent(dispatch), true);
  unchangedTick = false;
  assert.equal(read.isCurrent(dispatch), false, 'a newer tick invalidates the dispatch proof in the same bar');
  assert.equal(read.isCurrent(result), true, 'ordinary receipts still check configuration only');
  const observation = await read(query, { waitForCompletion: true, allowFormingUpdates: true });
  const [column] = observation.screeners[0].columns;
  assert.equal(observation.screeners[0].rows[40].indicators[column.id].status, 'ready');
  assert.equal(read.isColumnCurrent(observation, column), true);
  assert.equal(read.isCurrent(observation), false);
  assert.equal(read.fingerprint(observation), undefined);

  const strict = await read(query, { waitForCompletion: true });
  assert.equal(strict.screeners[0].rows[40].indicators[column.id].status, 'stale');
});
