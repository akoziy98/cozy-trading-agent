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

test('bounds primary candle history by the screener timeframe including its forming tail', async () => {
  await fixture(async (folder) => {
    const bundlePath = join(folder, 'test.cjs');
    await writeFile(bundlePath, fakeBundle);
    const client = createPineEngine({ bundlePath });
    try {
      for (const [timeframe, limit] of [['1m', 1441], ['5m', 1001], ['15m', 500], ['4h', 501], ['1d', 501]]) {
        const candles = Array.from({ length: limit }, (_, i) => candle(i, 100, 0, i < limit - 1));
        assert.equal((await client.evaluate(evaluation(candles, source, timeframe))).status, 'ready');
        const tooMany = evaluation([...candles, candle(limit, 100)], source, timeframe);
        await assert.rejects(client.evaluate(tooMany), { code: 'PINE_ENGINE_INPUT' });
      }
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

test('auxiliary IPC supplies only the active job and a second evaluation reads revised data', async () => {
  await fixture(async (folder) => {
    const bundlePath = join(folder, 'mtf.cjs');
    await writeFile(bundlePath, fakeBundle.replace(
      'start(key, definition, snapshot) {',
      `async start(key, definition, snapshot, resolveSeries) {
        const result = await resolveSeries({ series: { ...key.series, timeframe: '15m' }, limit: 2 });
        this.result(key, [{ ...snapshot.candles.at(-1), close: result.candles.at(-1).close }]);
        return;`,
    ));
    const client = createPineEngine({ bundlePath });
    const read = evaluation([candle(0, 10)]);
    try {
      let value = 42;
      const resolveSeries = async ({ series: requested, limit }, signal) => {
        assert.deepEqual(requested, { ...series, timeframe: '15m' });
        assert.equal(limit, 2);
        assert.equal(signal.aborted, false);
        return { key: requested, candles: [candle(0, value)], historyComplete: true };
      };
      const last = (r) => r.plots[0].points[0].value;
      assert.equal(last(await client.evaluate(read, { resolveSeries })), 42);
      value = 71;
      assert.equal(last(await client.evaluate(read, { resolveSeries })), 71);
      await assert.rejects(client.evaluate(read, {
        resolveSeries: async (query, signal) => {
          const snapshot = await resolveSeries(query, signal);
          return { ...snapshot, key: { ...snapshot.key, symbol: 'OTHERUSDT' } };
        },
      }), { code: 'PINE_ENGINE_RUNTIME' });

      const controller = new AbortController();
      let observedAbort;
      const entered = Promise.withResolvers();
      const blocked = client.evaluate(read, {
        signal: controller.signal,
        resolveSeries(_query, signal) {
          observedAbort = signal;
          entered.resolve();
          return new Promise(() => {});
        },
      });
      await entered.promise;
      controller.abort();
      await assert.rejects(blocked, { name: 'AbortError' });
      assert.equal(observedAbort.aborted, true);
      assert.equal(last(await client.evaluate(read, { resolveSeries })), 71);
    } finally { await client.close(); }
  });
});

test('auxiliary IPC accepts each screener history window and rejects oversized requests', async () => {
  await fixture(async (folder) => {
    const bundlePath = join(folder, 'mtf.cjs');
    await writeFile(bundlePath, fakeBundle.replace(
      'start(key, definition, snapshot) {',
      `async start(key, definition, snapshot, resolveSeries) {
        const [timeframe, limit] = JSON.parse(definition.source);
        const result = await resolveSeries({ series: { ...key.series, timeframe }, limit });
        this.result(key, [{ ...snapshot.candles.at(-1), close: result.candles.length }]);
        return;`,
    ));
    const client = createPineEngine({ bundlePath });
    const read = (timeframe, limit) => client.evaluate(evaluation([candle(0, 10)], JSON.stringify([timeframe, limit])), {
      resolveSeries: async ({ series: requested }) => ({
        key: requested,
        candles: Array.from({ length: limit }, (_, i) => candle(i, 100, 0, i < limit - 1)),
        historyComplete: true,
      }),
    });
    try {
      for (const [timeframe, limit] of [['1m', 1441], ['5m', 1001], ['4h', 501], ['1d', 501]]) {
        const result = await read(timeframe, limit);
        assert.equal(result.plots[0].points[0].value, limit);
        await assert.rejects(read(timeframe, limit + 1), { code: 'PINE_ENGINE_RUNTIME' });
      }
      await assert.rejects(read('1h', 501), { code: 'PINE_ENGINE_RUNTIME' });
    } finally { await client.close(); }
  });
});

test('the real local worker resolves matching multi-timeframe values again when only auxiliary data changes',
  { skip: process.env.COZY_PINE_TEST_ENGINE !== '1', timeout: 20_000 }, async () => {
    await fixture(async (folder) => {
      const bundlePath = join(folder, 'mtf.cjs');
      await buildPineEngine({ bundlePath });
      const { PineSessionEngine } = createRequire(import.meta.url)(bundlePath);
      const direct = new PineSessionEngine();
      const workerEngine = createPineEngine({ bundlePath });
      const base = Date.UTC(2020, 0, 1);
      const bar = (i, price, duration) => ({
        ...candle(0, price, 0, true), openTime: base+i*duration,
        closeTime: base+(i+1)*duration, eventTime: base+(i+1)*duration,
      });
      const input = evaluation([-3, -2, -1, 0].map((i) => bar(i, 100+i, 300_000)), [
        '//@version=6',
        'indicator("Shared MTF fixture")',
        'plot(request.security(syminfo.tickerid, "15", close, lookahead=barmerge.lookahead_on), "Sample")',
      ].join('\n'));
      let currentAux = 70;
      let reads = 0;
      const resolveSeries = async ({ series: requested, from, to, limit }) => {
        if (requested.timeframe === '5m') {
          return { ...input.snapshot, candles: input.snapshot.candles.filter(({ openTime }) =>
            (from === undefined || openTime >= from) && (to === undefined || openTime < to)).slice(-limit) };
        }
        assert.deepEqual(requested, { ...series, timeframe: '15m' });
        reads++;
        const candles = [bar(-1, 30, 900_000), bar(0, currentAux, 900_000)].filter(({ openTime }) =>
          (from === undefined || openTime >= from) && (to === undefined || openTime < to)).slice(-limit);
        return { key: requested, candles, historyComplete: true };
      };
      const plots = (result) => {
        assert.equal(result.status, 'ready', result.error);
        return result.plots.find((p) => p.meta.id === 'Sample').points;
      };
      const awaitDirect = () => new Promise((resolve) => {
        const remove = direct.onResult((result) => {
          if (result.status !== 'calculating') { remove(); resolve(result); }
        });
        void direct.start(input.key, input.definition, input.snapshot, resolveSeries);
      });
      try {
        const first = await workerEngine.evaluate(input, { resolveSeries });
        assert.equal(plots(first).at(-1).value, 70);
        assert.deepEqual(plots(first), plots(await awaitDirect()));
        currentAux = 75;
        const second = await workerEngine.evaluate(input, { resolveSeries });
        assert.equal(plots(second).at(-1).value, 75);
        assert.deepEqual(plots(second), plots(await awaitDirect()));
        assert.ok(reads >= 4);
      } finally { direct.dispose(); await workerEngine.close(); }
    });
  });
