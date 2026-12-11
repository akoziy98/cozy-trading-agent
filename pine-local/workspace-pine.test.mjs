import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { intervals, loadPineConfig } from './config.mjs';
import { createPineService } from './service.mjs';
import { createWorkspacePineCatalog } from './workspace-pine.mjs';

const origin = 'https://cozy.example';
const token = `cozy_agent_${'a'.repeat(43)}`;
const first = { workspaceId: 'workspace-1', indicatorId: 'indicator 1' };
const second = { workspaceId: 'workspace-2', indicatorId: 'indicator 1' };
const etag = `"${'f'.repeat(64)}"`;
const refreshMs = 10_000;

function definition(ref = first) {
  return {
    workspaceId: ref.workspaceId,
    indicator: {
      id: ref.indicatorId, name: 'Indicator', source: 'plot(close)', revision: 0,
      inputs: { in_0: 12 }, showOnChart: true, showInScreener: true,
      screenerTimeframe: '1h', screenerPlotIds: ['plot_0'],
    },
  };
}

function response(ref = first) {
  return Response.json(definition(ref), { headers: { ETag: etag } });
}

test('reads exact owned indicator paths and conditionally revalidates the same snapshot', async () => {
  const calls = [];
  let time = 0;
  const catalog = createWorkspacePineCatalog({ origin, token, references: [first, first], now: () => time, fetchImpl: async (url, init) => {
    calls.push({ url: String(url), init });
    return calls.length === 1 ? response() : new Response(null, { status: 304, headers: { ETag: etag } });
  } });
  assert.equal(catalog.get(first), undefined);
  await Promise.all([catalog.refresh(), catalog.refresh()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${origin}/api/agent/v1/agents/profile-config/workspaces/workspace-1/pine-indicators/indicator%201`);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), `Bearer ${token}`);
  assert.equal(new Headers(calls[0].init.headers).get('if-none-match'), null);
  assert.deepEqual(catalog.get(first), definition());
  assert.equal(catalog.get(second), undefined);

  time += refreshMs;
  await catalog.refresh();
  assert.equal(calls.length, 2);
  assert.equal(new Headers(calls[1].init.headers).get('if-none-match'), etag);
  time += refreshMs;
  assert.deepEqual(catalog.get(first), definition());
  time += refreshMs;
  assert.equal(catalog.get(first), undefined);
  catalog.close();
});

test('deletion or transport failure invalidates only the affected indicator and its ETag', async () => {
  let status = 200;
  const calls = [];
  const catalog = createWorkspacePineCatalog({ origin, token, references: [first, second], fetchImpl: async (url, init) => {
    const ref = String(url).includes('/workspace-1/') ? first : second;
    calls.push({ ref, etag: new Headers(init.headers).get('if-none-match') });
    if (ref === second || status === 200) return response(ref);
    if (status === 'offline') throw new TypeError('fetch failed');
    return new Response(null, { status });
  } });
  await catalog.refresh();
  status = 404;
  await catalog.refresh();
  assert.equal(catalog.get(first), undefined);
  assert.deepEqual(catalog.get(second), definition(second));
  status = 304;
  await catalog.refresh();
  assert.equal(calls.filter(call => call.ref === first).at(-1).etag, null);
  assert.equal(catalog.get(first), undefined);
  status = 200;
  await catalog.refresh();
  assert.deepEqual(catalog.get(first), definition());
  status = 'offline';
  await catalog.refresh();
  assert.equal(catalog.get(first), undefined);
  assert.deepEqual(catalog.get(second), definition(second));
  catalog.close();
});

test('picks up saved name, source, timeframe and input changes without a new revision', async () => {
  const updatedTag = `"${'b'.repeat(64)}"`;
  const updated = definition();
  Object.assign(updated.indicator, { name: 'Updated', source: 'plot(open)', screenerTimeframe: '5m', inputs: { in_0: 24 } });
  const receivedTags = [];
  const catalog = createWorkspacePineCatalog({ origin, token, references: [first], fetchImpl: async (url, init) => {
    receivedTags.push(new Headers(init.headers).get('if-none-match'));
    if (receivedTags.length === 1) return response();
    if (receivedTags.length === 2) return Response.json(updated, { headers: { ETag: updatedTag } });
    return new Response(null, { status: 304, headers: { ETag: updatedTag } });
  } });
  await catalog.refresh();
  await catalog.refresh();
  assert.deepEqual(catalog.get(first), updated);
  await catalog.refresh();
  assert.deepEqual(catalog.get(first), updated);
  assert.deepEqual(receivedTags, [null, etag, updatedTag]);
  catalog.close();
});

test('authorization loss clears all cached definitions even if a sibling responds later', async () => {
  let revoked = false;
  let release;
  const canRespond = new Promise(resolve => { release = resolve; });
  const catalog = createWorkspacePineCatalog({ origin, token, references: [first, second], fetchImpl: async (url) => {
    const ref = String(url).includes('/workspace-1/') ? first : second;
    if (!revoked) return response(ref);
    if (ref === first) return new Response(null, { status: 401 });
    await canRespond;
    return response(ref);
  } });
  await catalog.refresh();
  assert.deepEqual(catalog.get(second), definition(second));
  revoked = true;
  const refreshed = catalog.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(catalog.get(first), undefined);
  assert.equal(catalog.get(second), undefined);
  release();
  await refreshed;
  assert.equal(catalog.get(second), undefined);
  catalog.close();
});

test('rejects unexpected workspace, oversized data, and unsafe destination inputs', async () => {
  for (const unsafeOrigin of ['http://example.org', 'https://user:secret@cozy.example', 'https://cozy.example/path']) {
    assert.throws(() => createWorkspacePineCatalog({ origin: unsafeOrigin, token, references: [first] }));
  }
  for (const indicatorId of ['..', 'a/b', 'a\\b', 'a\n']) {
    assert.throws(() => createWorkspacePineCatalog({ origin, token, references: [{ ...first, indicatorId }] }));
  }
  assert.throws(() => createWorkspacePineCatalog({ origin, token: 'bad', references: [first] }));

  let payload = definition(second);
  const catalog = createWorkspacePineCatalog({ origin, token, references: [first], fetchImpl: async () => Response.json(payload) });
  await catalog.refresh();
  assert.equal(catalog.get(first), undefined);
  payload = { ...definition(), unwanted: 'z'.repeat(7 * 1024 * 1024) };
  await catalog.refresh();
  assert.equal(catalog.get(first), undefined);
  payload = { ...definition(), unwanted: 'secret' };
  await catalog.refresh();
  assert.deepEqual(catalog.get(first), definition());
  assert.throws(() => { catalog.get(first).indicator.inputs.in_0 = 7; }, TypeError);
  catalog.close();
});

test('closing or canceling clears availability without late publication', async () => {
  let release;
  let waitForResponse = false;
  const delayed = new Promise(resolve => { release = resolve; });
  const catalog = createWorkspacePineCatalog({ origin, token, references: [first], fetchImpl: async () => {
    if (waitForResponse) await delayed;
    return response();
  } });
  await catalog.refresh();
  waitForResponse = true;
  const controller = new AbortController();
  const running = catalog.refresh({ signal: controller.signal });
  controller.abort();
  await running;
  assert.equal(catalog.get(first), undefined);
  const stopped = catalog.refresh();
  catalog.close();
  assert.equal(catalog.get(first), undefined);
  await stopped;
  release();
  assert.equal(catalog.get(first), undefined);
});

test('a configured Pine service replaces a warm result after an edit and drops it after token revocation', async (t) => {
  const agentId = 'a0000000-0000-4000-8000-000000000001';
  const ref = { workspaceId: 'b0000000-0000-4000-8000-000000000001', indicatorId: 'saved-pine' };
  const dir = await mkdtemp(join(tmpdir(), 'cozy-workspace-pine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({
    schemaVersion: 1, origin, indicators: [{ id: 'my-pine', ...ref, plotId: 'plot_0' }],
    agents: [{ id: agentId, screeners: [{ name: 'Market', indicators: ['my-pine'] }] }],
  }));
  const config = await loadPineConfig(path);
  const request = { agentId, screeners: [{ name: 'Market', symbols: ['BTCUSDT'] }] };
  const now = () => 1_800_000_004_000;
  const { indicator: initial } = definition(ref);
  let saved = initial;
  let revoked = false;
  let unchanged = 0;
  const workspaceCatalog = createWorkspacePineCatalog({ origin: config.origin, token, references: config.workspaceReferences,
    now, fetchImpl: async (url, init) => {
      assert.equal(url, `${origin}/api/agent/v1/agents/profile-config/workspaces/${ref.workspaceId}/pine-indicators/${ref.indicatorId}`);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), `Bearer ${token}`);
      if (revoked) return new Response(null, { status: 401 });
      const payload = JSON.stringify({ workspaceId: ref.workspaceId, indicator: saved });
      const tag = `"${createHash('sha256').update(payload).digest('hex')}"`;
      if (headers.get('if-none-match') === tag) {
        unchanged++;
        return new Response(null, { status: 304, headers: { ETag: tag } });
      }
      return new Response(payload, { headers: { ETag: tag, 'Content-Type': 'application/json' } });
    },
  });
  t.after(() => workspaceCatalog.close());

  let evaluations = 0;
  const service = createPineService({ config, workspaceCatalog, now,
    candleSource: { async snapshot({ symbol, timeframe }) {
      const step = intervals[timeframe];
      const openTime = Math.floor(now() / step) * step;
      return {
        key: { symbol, timeframe, source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear' },
        historyComplete: true, liveConnected: true, liveCurrent: true,
        candles: [{ openTime, closeTime: openTime + step, eventTime: now() - 1_000,
          open: 100, high: 100, low: 100, close: 100, volume: 1, isClosed: false }],
      };
    } },
    engine: { async evaluate({ definition, snapshot }) {
      evaluations++;
      const { eventTime, openTime } = snapshot.candles[0];
      return { status: 'ready', asOf: eventTime,
        plots: [{ meta: { id: 'plot_0' }, points: [{ time: openTime, value: definition.inputs.in_0 }] }] };
    } },
  });
  const read = async () => (await service.read(request)).screeners[0];
  await workspaceCatalog.refresh();
  let screener = await read();
  assert.equal(screener.rows[0].indicators['my-pine'].value, 12);
  await workspaceCatalog.refresh();
  assert.equal((await read()).rows[0].indicators['my-pine'].value, 12);
  assert.equal(unchanged, 1);
  assert.equal(evaluations, 1);

  saved = { ...initial, name: 'Updated Pine', source: 'plot(open)', inputs: { in_0: 24 }, screenerTimeframe: '5m' };
  await workspaceCatalog.refresh();
  screener = await read();
  assert.deepEqual(screener.columns, [{ id: 'my-pine', name: 'Updated Pine', timeframe: '5m' }]);
  assert.equal(screener.rows[0].indicators['my-pine'].value, 24);
  assert.equal(evaluations, 2);
  assert.doesNotMatch(JSON.stringify(screener), /plot\(open\)|in_0/);

  revoked = true;
  await workspaceCatalog.refresh();
  assert.deepEqual(await read(), { name: 'Market', configured: true, columns: [], rows: [], complete: false });
  assert.equal(evaluations, 2);
});
