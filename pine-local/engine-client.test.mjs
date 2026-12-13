import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildPineEngine } from './engine-build.mjs';
import { createPineEngine } from './engine-client.mjs';

const series = { source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear', symbol: 'SYNTHUSDT', timeframe: '5m' };
const open = 1700000100000;
const width = 300_000;
const candle = (i, price, eventOffset = 0, isClosed = false) => ({
  openTime: open + i * width, closeTime: open + (i + 1) * width, eventTime: open + i * width + eventOffset,
  isClosed, open: price, high: price, low: price, close: price, volume: 1,
});

const source = '//@version=6\nindicator("Cozy test")\nplot(ta.sma(close, 2), "Sample")';
function evaluation(candles, replacement = source, timeframe = '5m') {
  const seriesKey = { ...series, timeframe };
  const key = { workspaceId: 'owner', consumerId: 'shared', context: 'screener', indicatorId: 'sample',
    revision: 1, generation: 1, series: seriesKey };
  return { key, definition: { id: 'sample', name: 'Sample', source: replacement, revision: 1, inputs: {}, showOnChart: false,
    showInScreener: true, screenerTimeframe: timeframe, screenerPlotIds: null },
  snapshot: { key: seriesKey, candles, historyComplete: true } };
}

async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), 'cozy-pine-engine-'));
  try { return await fn(folder); }
  finally { await rm(folder, { recursive: true, force: true }); }
}

const fakeBundle = `
const fs = require('node:fs');
exports.isPineWorkerCommand = () => true;
exports.isPineResult = () => true;
exports.executionKeyId = key => JSON.stringify(key);
exports.sanitizePineError = () => 'Pine runtime could not complete the request.';
exports.PineSessionEngine = class {
  n = 0;
  onResult(fn) { this.emit = fn; }
  start(key, definition, snapshot) {
    if (definition.source === 'hang') return new Promise(() => {});
    this.snapshot = snapshot;
    this.result(key, snapshot.candles);
  }
  update(key, updates) {
    this.result(key, updates.map(({ candle }) => candle));
  }
  stop() {}
  dispose() {}
  result(key, candles) {
    let restricted = false;
    try { fs.readFileSync(process.argv[2] + '.private'); } catch (error) { restricted = error.code === 'ERR_ACCESS_DENIED'; }
    this.emit({ key, sequence: ++this.n, mode: 'latest', status: 'ready', asOf: candles.at(-1)?.eventTime ?? null, overlay: false,
      plots: [{ meta: { id: 'Sample', title: 'Sample', style: 'line' }, points: [{ time: candles.at(-1).openTime,
        value: restricted && !process.env.COZY_PINE_TEST_PRIVATE ? candles.at(-1).close : -99 }] }] });
  }
};
`;

test('evaluates a series in a separate process without parent credentials and reuses an unchanged result', async () => {
  await fixture(async (folder) => {
    const bundlePath = join(folder, 'test.cjs');
    await writeFile(bundlePath, fakeBundle);
    await writeFile(bundlePath + '.private', 'synthetic secret');
    const previous = process.env.COZY_PINE_TEST_PRIVATE;
    process.env.COZY_PINE_TEST_PRIVATE = 'only in parent';
    const client = createPineEngine({ bundlePath });
    try {
      const request = evaluation([candle(0, 10), candle(1, 25)]);
      const result = await client.evaluate(request);
      assert.equal(result.plots[0].points[0].value, 25);
      assert.deepEqual(await client.evaluate(request), result);
    } finally {
      if (previous === undefined) delete process.env.COZY_PINE_TEST_PRIVATE;
      else process.env.COZY_PINE_TEST_PRIVATE = previous;
      await client.close();
    }
  });
});

test('a stuck engine is terminated, errors are safe, and the next request can start a clean child', async () => {
  await fixture(async (folder) => {
    const bundlePath = join(folder, 'test.cjs');
    await writeFile(bundlePath, fakeBundle);
    const client = createPineEngine({ bundlePath, timeoutMs: 1000 });
    try {
      await assert.rejects(client.evaluate(evaluation([candle(0, 20)], 'hang')), { code: 'PINE_ENGINE_TIMEOUT' });
      const after = await client.evaluate(evaluation([candle(0, 30)]));
      assert.equal(after.status, 'ready');
      const abort = new AbortController(); abort.abort();
      await assert.rejects(client.evaluate(evaluation([candle(0, 30)]), { signal: abort.signal }), { name: 'AbortError' });
    } finally { await client.close(); }
  });
});

test('allows an additional forming candle only for the new long intervals', async () => {
  await fixture(async (folder) => {
    const bundlePath = join(folder, 'test.cjs');
    await writeFile(bundlePath, fakeBundle);
    const client = createPineEngine({ bundlePath });
    const candles = Array.from({ length: 501 }, (_, i) => candle(i, 100, 0, i < 500));
    try {
      assert.equal((await client.evaluate(evaluation(candles, source, '4h'))).status, 'ready');
      assert.equal((await client.evaluate(evaluation(candles, source, '1d'))).status, 'ready');
      await assert.rejects(client.evaluate(evaluation(candles)), { code: 'PINE_ENGINE_INPUT' });
      await assert.rejects(client.evaluate(evaluation([...candles, candle(501, 100)], source, '1d')), { code: 'PINE_ENGINE_INPUT' });
    } finally { await client.close(); }
  });
});

test('cancelling a queued same-series request does not wait for the in-flight calculation', async () => {
  await fixture(async (folder) => {
    const bundlePath = join(folder, 'test.cjs');
    await writeFile(bundlePath, fakeBundle);
    const client = createPineEngine({ bundlePath, timeoutMs: 2000 });
    try {
      const current = client.evaluate(evaluation([candle(0, 20)], 'hang')).catch(() => undefined);
      const controller = new AbortController();
      const request = client.evaluate(evaluation([candle(0, 30)]), { signal: controller.signal });
      controller.abort();
      const deadline = AbortSignal.timeout(250);
      const delay = new Promise((resolve) => deadline.addEventListener('abort', () => resolve('timed out'), { once: true }));
      await assert.rejects(Promise.race([request, delay]), { name: 'AbortError' });
      await client.close();
      await current;
    } finally { await client.close(); }
  });
});

test('the real local worker evaluates Candle Balance on 500 daily closes and the forming day',
  { skip: process.env.COZY_PINE_TEST_ENGINE !== '1', timeout: 20_000 }, async () => {
    await fixture(async (folder) => {
      const bundlePath = join(folder, 'test.cjs');
      await buildPineEngine({ bundlePath });
      const { PINE_POC_TEMPLATES } = createRequire(import.meta.url)(bundlePath);
      const client = createPineEngine({ bundlePath });
      const day = 86_400_000;
      const start = Math.floor(open / day) * day;
      const bars = Array.from({ length: 501 }, (_, index) => {
        const openTime = start + index * day;
        const isClosed = index < 500;
        return { openTime, closeTime: openTime + day, eventTime: openTime + (isClosed ? day : 1_000),
          isClosed, open: 100, close: isClosed ? 120 : 110, low: 100, high: 120, volume: 1 };
      });
      const request = evaluation(bars, PINE_POC_TEMPLATES.Balance, '1d');
      request.definition.inputs = { in_0: 500 };
      try {
        const result = await client.evaluate(request);
        assert.equal(result.status, 'ready');
        assert.deepEqual(Object.fromEntries(result.plots.map(({ meta, points }) => [meta.id, points.at(-1).value])),
          { L: 499 / 500, S: 1 / 500 });
      } finally { await client.close(); }
    });
  });

test('the real local worker is equivalent to the frontend Pine engine for F7, including a forming-bar update',
  { skip: process.env.COZY_PINE_TEST_ENGINE !== '1', timeout: 20_000 }, async () => {
    await fixture(async (folder) => {
      const bundlePath = join(folder, 'test.cjs');
      await buildPineEngine({ bundlePath });
      const { PineSessionEngine, PINE_POC_TEMPLATES } = createRequire(import.meta.url)(bundlePath);
      const processEngine = createPineEngine({ bundlePath });
      try { for (const timeframe of ['5m', '1h']) {
        const frontendEngine = new PineSessionEngine({ screenerIntervalMs: 20 });
        let frontendLast;
        const values = [100, 110, 100, 120, 90, 125, 110, 95];
        const frameMs = timeframe === '1h' ? 3_600_000 : width;
        const bar = (i, value, offset = 0) => ({ ...candle(i, value, offset, i < values.length - 1),
          openTime: open + i * frameMs, closeTime: open + (i + 1) * frameMs, eventTime: open + i * frameMs + offset });
        const initial = evaluation(values.map((value, i) => bar(i, value)), PINE_POC_TEMPLATES.F7, timeframe);
        initial.definition.inputs = { in_0: 2 };
        const getPlot = (r) => r.plots.find((p) => p.meta.id === 'F7').points;
        frontendEngine.onResult((result) => { frontendLast = result; });
        try {
          await frontendEngine.start(initial.key, initial.definition, initial.snapshot);
          const first = await processEngine.evaluate(initial);
          assert.equal(first.status, 'ready');
          assert.equal(getPlot(first)[0].value, 1);
          assert.deepEqual(getPlot(first), getPlot(frontendLast));
          const updated = bar(values.length - 1, 130, 1000);
          const update = { ...initial, snapshot: { ...initial.snapshot, candles: [...initial.snapshot.candles.slice(0, -1), updated] } };
          const directUpdated = new Promise((resolve) => {
            const stop = frontendEngine.onResult((r) => { if (r.asOf === updated.eventTime) { stop(); resolve(r); } });
          });
          frontendEngine.update(initial.key, [{ key: initial.key.series, candle: updated }]);
          const after = await processEngine.evaluate(update);
          assert.ok(after.sequence > first.sequence);
          assert.equal(after.asOf, updated.eventTime);
          assert.deepEqual(getPlot(after), getPlot(await directUpdated));
        } finally { frontendEngine.dispose(); }
      } } finally { await processEngine.close(); }
    });
  });
