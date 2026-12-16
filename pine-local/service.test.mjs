import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadPineConfig } from './config.mjs';
import { createPineService } from './service.mjs';
import { startPineServer } from './server.mjs';
import { createLocalPineReader } from './client.mjs';

const AGENT = 'a0000000-0000-4000-8000-000000000001';
const OTHER = 'a0000000-0000-4000-8000-000000000002';
const now = 1_800_000_004_000;
const openTime = Math.floor(now / 300_000) * 300_000;

async function fixture(t, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cozy-pine-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'test.pine'), '// test-only source, never returned');
  const path = join(root, 'config.json');
  await writeFile(path, JSON.stringify({
    schemaVersion: 1,
    indicators: [{ id: 'f7', name: 'F7', timeframe: '5m', plotId: 'regime', sourceFile: 'test.pine' }],
    agents: [AGENT, OTHER].map((id) => ({ id, screeners: ['Market', 'Watch'].map((name) => ({ name, indicators: ['f7'] })) })),
    ...config,
  }));
  return { root, config: await loadPineConfig(path) };
}

const request = (agentId = AGENT, symbol = 'BTCUSDT') => ({ agentId, screeners: [{ name: 'Market', symbols: [symbol] }] });

function transport() {
  let liveCurrent = true;
  let complete = true;
  let updatedAt = now - 1_000;
  let evaluations = 0;
  let returnedAsOf;
  return {
    setLive: (data) => { liveCurrent = data; }, setComplete: (data) => { complete = data; },
    eventTime: (value) => { updatedAt = value; }, resultTime: (value) => { returnedAsOf = value; }, count: () => evaluations,
    candleSource: { async snapshot({ symbol, timeframe }) {
      return {
        key: { symbol, timeframe, source: 'nlpinfo-screener', exchange: 'bybit', market: 'linear' },
        liveConnected: true, liveCurrent, historyComplete: complete,
        candles: [{ openTime, closeTime: openTime + 300_000, eventTime: updatedAt, isClosed: false,
          open: 100, close: 100, high: 100, low: 100, volume: 0 }],
      };
    } },
    engine: { async evaluate({ snapshot }) {
      evaluations++;
      const candle = snapshot.candles.at(-1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { status: 'ready', asOf: returnedAsOf ?? candle.eventTime,
        plots: [{ meta: { id: 'regime' }, points: [{ time: candle.openTime, value: 0 }] }] };
    } },
  };
}

const cell = (result) => result.screeners[0].rows[0].indicators.f7;

test('retains 500 closed candles plus the current candle when running 4h or daily indicators', async (t) => {
  for (const [timeframe, duration] of [['4h', 14_400_000], ['1d', 86_400_000]]) {
    const { config } = await fixture(t, { indicators: [{ id: 'f7', name: 'F7', timeframe, plotId: 'regime', sourceFile: 'test.pine' }] });
    const currentOpen = Math.floor(now / duration) * duration;
    const candles = Array.from({ length: 501 }, (_, index) => {
      const openTime = currentOpen - (500 - index) * duration;
      return { openTime, closeTime: openTime + duration, eventTime: index === 500 ? now : openTime + duration,
        isClosed: index < 500, open: 100, close: 100, high: 100, low: 100, volume: 0 };
    });
    const service = createPineService({ config, now: () => now, candleSource: { async snapshot({ symbol }) {
      return { key: { symbol, timeframe }, candles, historyComplete: true, liveConnected: true, liveCurrent: true };
    } }, engine: { async evaluate({ snapshot }) {
      assert.deepEqual(snapshot.candles, candles);
      return { status: 'ready', asOf: now, plots: [{ meta: { id: 'regime' }, points: [{ time: currentOpen, value: 1 }] }] };
    } } });
    assert.equal(cell(await service.read(request())).value, 1, timeframe);
  }
});

test('a later history correction keeps the actual forming candle timestamp on the ready result', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  const baseSnapshot = provider.candleSource.snapshot;
  provider.candleSource.snapshot = async (input) => {
    const snapshot = await baseSnapshot(input);
    const current = snapshot.candles[0];
    return { ...snapshot, candles: [{ ...current, openTime: openTime - 300_000, closeTime: openTime,
      eventTime: now, isClosed: true }, current] };
  };
  provider.resultTime(now);
  const service = createPineService({ config, ...provider, now: () => now });
  assert.deepEqual(cell(await service.read(request())), {
    status: 'ready', value: 0, asOfMs: now - 1_000, candleOpenTimeMs: openTime,
  });
});

const WORKSPACE = 'b0000000-0000-4000-8000-000000000001';
const INDICATOR = 'saved-f7';
const workspaceBinding = { id: 'f7', workspaceId: WORKSPACE, indicatorId: INDICATOR, plotId: 'regime' };
const savedIndicator = (overrides = {}) => ({
  id: INDICATOR, name: 'F7 from Cozy', source: '// private saved source', revision: 3, inputs: { in_0: 1 },
  showOnChart: true, showInScreener: true, screenerTimeframe: '5m', screenerPlotIds: ['regime'], ...overrides,
});

test('workspace settings refresh code, name, inputs and timeframe without restarting or trusting a saved revision alone', async (t) => {
  const { config } = await fixture(t, { indicators: [workspaceBinding] });
  assert.deepEqual(config.workspaceReferences, [{ workspaceId: WORKSPACE, indicatorId: INDICATOR }]);
  let saved = savedIndicator();
  const workspaceCatalog = { get(reference) {
    assert.deepEqual(reference, { workspaceId: WORKSPACE, indicatorId: INDICATOR });
    return saved && { workspaceId: WORKSPACE, indicator: saved };
  } };
  const provider = transport();
  const calculated = [];
  provider.engine.evaluate = async ({ definition, snapshot }) => {
    calculated.push([definition.source, definition.inputs, definition.screenerTimeframe]);
    return { status: 'ready', asOf: snapshot.candles[0].eventTime,
      plots: [{ meta: { id: 'regime' }, points: [{ time: snapshot.candles[0].openTime, value: definition.inputs.in_0 }] }] };
  };
  const service = createPineService({ config, ...provider, workspaceCatalog, now: () => now });
  const first = await service.read(request());
  assert.equal(first.screeners[0].columns[0].name, 'F7 from Cozy');
  assert.equal(cell(first).value, 1);
  assert.doesNotMatch(JSON.stringify(first), /private saved source|in_0/);
  saved = savedIndicator({ name: 'F7 updated', source: '// revised source', inputs: { in_0: 0 }, screenerTimeframe: '1h' });
  const second = await service.read(request(OTHER));
  assert.deepEqual(second.screeners[0].columns[0], { id: 'f7', name: 'F7 updated', timeframe: '1h' });
  assert.equal(cell(second).value, 0);
  assert.deepEqual(calculated, [['// private saved source', { in_0: 1 }, '5m'], ['// revised source', { in_0: 0 }, '1h']]);
  for (const settings of [{ showInScreener: false }, { screenerPlotIds: [] }, { screenerPlotIds: ['other'] }]) {
    saved = savedIndicator(settings);
    assert.deepEqual(cell(await service.read(request())), { status: 'disabled' });
  }
  saved = undefined;
  const missing = (await service.read(request())).screeners[0];
  assert.equal(missing.configured, true, 'the binding still exists while saved settings are unavailable');
  assert.deepEqual({ columns: missing.columns, rows: missing.rows, complete: missing.complete }, { columns: [], rows: [], complete: false });
  assert.equal(calculated.length, 2);
});

test('an in-flight workspace calculation cannot publish old values after the settings change', async (t) => {
  const { config } = await fixture(t, { indicators: [workspaceBinding] });
  let indicator = savedIndicator();
  const workspaceCatalog = { get: () => ({ workspaceId: WORKSPACE, indicator }) };
  const provider = transport();
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  t.after(done.resolve);
  provider.engine.evaluate = async ({ definition, snapshot }) => {
    if (definition.revision === 3) { started.resolve(); await done.promise; }
    return { status: 'ready', asOf: snapshot.candles[0].eventTime,
      plots: [{ meta: { id: 'regime' }, points: [{ time: snapshot.candles[0].openTime, value: definition.revision }] }] };
  };
  const service = createPineService({ config, ...provider, workspaceCatalog, now: () => now });
  const first = service.read(request());
  await started.promise;
  indicator = savedIndicator({ revision: 4 });
  assert.equal(cell(await service.read(request())).value, 4);
  done.resolve();
  const result = await first;
  assert.deepEqual(cell(result), { status: 'stale' });
  assert.equal(result.screeners[0].complete, false);
});

test('a rename during calculation returns the new workspace label without invalidating the value', async (t) => {
  const { config } = await fixture(t, { indicators: [workspaceBinding] });
  let indicator = savedIndicator({ name: 'Before' });
  const workspaceCatalog = { get: () => ({ workspaceId: WORKSPACE, indicator }) };
  const provider = transport();
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  t.after(done.resolve);
  const evaluate = provider.engine.evaluate;
  provider.engine.evaluate = async (input) => { started.resolve(); await done.promise; return evaluate(input); };
  const service = createPineService({ config, ...provider, workspaceCatalog, now: () => now });
  const pending = service.read(request());
  await started.promise;
  indicator = savedIndicator({ name: 'After' });
  done.resolve();
  const result = await pending;
  assert.equal(result.screeners[0].columns[0].name, 'After');
  assert.equal(cell(result).value, 0);
});

test('one engine result is shared across agents, zero is real, revisions and stale inputs are not reused', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  const service = createPineService({ config, ...provider, now: () => now });
  const results = await Promise.all([service.read(request()), service.read(request(OTHER))]);
  assert.equal(provider.count(), 1);
  for (const result of results) {
    assert.deepEqual(cell(result), { status: 'ready', value: 0, asOfMs: now - 1_000, candleOpenTimeMs: openTime });
    assert.doesNotMatch(JSON.stringify(result), /test-only source/);
  }
  provider.eventTime(now);
  assert.equal(cell(await service.read(request())).asOfMs, now);
  assert.equal(provider.count(), 2);
  provider.setLive(false);
  assert.deepEqual(cell(await service.read(request())), { status: 'stale' });
  assert.equal(provider.count(), 2);
});

test('incomplete history or mismatched timestamps never expose a usable number', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  provider.setComplete(false);
  const service = createPineService({ config, ...provider, now: () => now });
  assert.deepEqual(cell(await service.read(request())), { status: 'insufficient-history' });
  assert.equal(provider.count(), 0);
  provider.setComplete(true);
  provider.resultTime(now - 2_000);
  assert.deepEqual(cell(await service.read(request())), { status: 'stale' });
});

test('fair read limits retain named scopes and report incomplete results', async (t) => {
  const { config } = await fixture(t, { maxSymbolsPerRead: 2 });
  const service = createPineService({ config, ...transport(), now: () => now });
  const { screeners } = await service.read({ agentId: AGENT, screeners: [
    { name: 'Market', symbols: ['BTCUSDT', 'ADAUSDT'] },
    { name: 'Watch', symbols: ['ETHUSDT', 'HYPEUSDT'] },
    { name: 'Not configured', symbols: ['XRPUSDT'] },
  ] });
  assert.deepEqual(screeners.map(({ name, complete, rows }) => [name, complete, rows.map(({ symbol }) => symbol)]), [
    ['Market', false, ['BTCUSDT']], ['Watch', false, ['ETHUSDT']], ['Not configured', false, []],
  ]);
});

test('a slow symbol does not hide ready rows or start duplicate background warming', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  const { promise, resolve } = Promise.withResolvers();
  const underlying = provider.candleSource.snapshot;
  let slowReads = 0;
  provider.candleSource.snapshot = async (item) => {
    if (item.symbol === 'ETHUSDT') { slowReads++; await promise; }
    return underlying(item);
  };
  t.after(resolve);
  const service = createPineService({ config, ...provider, now: () => now, replyBudgetMs: 35 });
  const input = { agentId: AGENT, screeners: [{ name: 'Market', symbols: ['BTCUSDT', 'ETHUSDT'] }] };
  const first = await Promise.race([service.read(input), new Promise((done) => setTimeout(() => done(null), 150))]);
  assert.ok(first, 'the reply should not wait for all candles');
  assert.equal(first.screeners[0].complete, false);
  assert.deepEqual(first.screeners[0].rows.map((entry) => entry.indicators.f7.status), ['ready', 'waiting-data']);
  const shared = service.read({ ...input, agentId: OTHER });
  resolve();
  assert.equal((await shared).screeners[0].complete, true);
  assert.equal(slowReads, 1);
});

test('a disconnected or superseded candle during a calculation does not become fresh output', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  let live = true;
  provider.candleSource.isSnapshotCurrent = () => live;
  const evaluate = provider.engine.evaluate;
  provider.engine.evaluate = async (...args) => { live = false; return evaluate(...args); };
  const service = createPineService({ config, ...provider, now: () => now });
  assert.deepEqual(cell(await service.read(request())), { status: 'stale' });
  assert.equal(provider.count(), 1);
  assert.deepEqual(cell(await service.read(request(OTHER))), { status: 'stale' });
  assert.equal(provider.count(), 1, 'already superseded snapshot must not be evaluated again');
});

test('a late read of an older revision cannot evict the cache for the same live result', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  const service = createPineService({ config, ...provider, now: () => now });
  await service.read(request());
  provider.eventTime(now);
  await service.read(request());
  provider.eventTime(now - 1_000);
  await service.read(request(OTHER));
  assert.equal(provider.count(), 2);
});

test('loopback transport needs its own credential, publishes a private endpoint file and cleans it up', async (t) => {
  const { root, config } = await fixture(t);
  const endpointFile = join(root, 'endpoint.json');
  const service = createPineService({ config, ...transport(), now: () => now });
  const server = await startPineServer({ service, endpointFile });
  t.after(() => server.close());
  const { origin, token } = JSON.parse(await readFile(endpointFile, 'utf8'));
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  if (process.platform !== 'win32') assert.equal((await stat(endpointFile)).mode & 0o777, 0o600);
  const base = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request()) };
  assert.equal((await fetch(origin + '/v1/context', base)).status, 401);
  assert.equal((await fetch(origin + '/v1/context', {
    ...base, headers: { ...base.headers, Authorization: `Bearer ${token}`, Origin: 'https://unrelated.invalid' },
  })).status, 403);
  const read = createLocalPineReader({ endpointFile });
  assert.equal(cell(await read(request())).value, 0);
  await server.close();
  await assert.rejects(readFile(endpointFile), { code: 'ENOENT' });
});

test('auxiliary history and freshness are rechecked with an unchanged primary candle', async (t) => {
  const { config } = await fixture(t);
  const primary = transport();
  const baseSnapshot = primary.candleSource.snapshot;
  let revision = 1;
  let connected = true;
  let wrongSymbol = false;
  let sourceFailed = false;
  let expireDuringCalculation = false;
  primary.candleSource.snapshot = async ({ symbol, timeframe }) => {
    if (timeframe === '5m') return baseSnapshot({ symbol, timeframe });
    if (sourceFailed) throw new Error('the closed public source failed');
    const snapshot = await baseSnapshot({ symbol: wrongSymbol ? 'OTHERUSDT' : symbol, timeframe });
    const bar = snapshot.candles[0];
    const auxOpen = Math.floor(now / 900_000) * 900_000;
    return {
      ...snapshot, revision, liveConnected: connected, liveCurrent: connected,
      candles: [{ ...bar, openTime: auxOpen, closeTime: auxOpen + 900_000, close: revision }],
    };
  };
  primary.candleSource.isSnapshotCurrent = (snapshot) => snapshot.key.timeframe === '5m' || snapshot.revision === revision;
  primary.engine.evaluate = async ({ snapshot }, { resolveSeries }) => {
    const secondary = await resolveSeries({ series: { ...snapshot.key, timeframe: '15m' }, limit: 2 }, new AbortController().signal).catch(() => undefined);
    if (expireDuringCalculation) revision++;
    return { status: 'ready', asOf: snapshot.candles[0].eventTime,
      plots: [{ meta: { id: 'regime' }, points: [{ time: snapshot.candles[0].openTime, value: secondary?.candles[0].close ?? 999 }] }] };
  };
  const service = createPineService({ config, ...primary, now: () => now });
  assert.equal(cell(await service.read(request())).value, 1);
  const dispatch = await service.read(request(), { waitForCompletion: true, retainSnapshots: true });
  assert.equal(service.areSnapshotsCurrent(dispatch), true);
  revision++;
  assert.equal(service.areSnapshotsCurrent(dispatch), false);
  assert.equal(cell(await service.read(request())).value, 2);
  connected = false;
  assert.deepEqual(cell(await service.read(request())), { status: 'waiting-data' });
  connected = true;
  wrongSymbol = true;
  assert.notEqual(cell(await service.read(request())).status, 'ready');
  wrongSymbol = false;
  sourceFailed = true;
  assert.deepEqual(cell(await service.read(request())), { status: 'unavailable' });
  sourceFailed = false;
  expireDuringCalculation = true;
  assert.deepEqual(cell(await service.read(request())), { status: 'stale' });
});

test('a selected workspace Pine column reports its exact saved reference and output ID', async () => {
  const indicator = savedIndicator({ name: 'Same display title' });
  const workspace = { workspaceId: WORKSPACE, indicatorId: INDICATOR };
  const service = createPineService({
    config: { maxSymbolsPerRead: 40, maxAgeMs: 90_000 },
    strategyBindings: [{ id: 'selection', plotId: null, workspace }],
    workspaceCatalog: { get: () => ({ workspaceId: WORKSPACE, indicator }) },
    ...transport(), now: () => now,
  });
  const { columns } = (await service.read(request())).screeners[0];
  assert.deepEqual(columns[0].reference, { ...workspace, plotId: 'regime' });
});

test('implicit coverage includes every requested row and completion waits past the partial reply deadline', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  const warmup = Promise.withResolvers();
  const started = Promise.withResolvers();
  const snapshot = provider.candleSource.snapshot;
  provider.candleSource.snapshot = async (input) => {
    started.resolve();
    await warmup.promise;
    return snapshot(input);
  };
  t.after(warmup.resolve);
  const service = createPineService({ config, ...provider, now: () => now, replyBudgetMs: 1 });
  const symbols = Array.from({ length: 41 }, (_, number) => `TEST${number}USDT`);
  const pending = service.read({ agentId: AGENT, screeners: [{ name: 'Market', symbols }] }, { waitForCompletion: true });
  await started.promise;
  let finished = false;
  void pending.then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(finished, false);
  warmup.resolve();
  const [scope] = (await pending).screeners;
  assert.equal(scope.complete, true);
  assert.deepEqual(scope.rows.map(({ symbol }) => symbol), symbols);
  assert.equal(scope.rows.at(-1).indicators.f7.status, 'ready');
});

test('canceling a sole completion waiter does not start the remaining planned rows', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  const warmup = Promise.withResolvers();
  const started = Promise.withResolvers();
  const snapshot = provider.candleSource.snapshot;
  const calls = [];
  provider.candleSource.snapshot = async (input) => {
    calls.push(input.symbol);
    if (calls.length === 4) started.resolve();
    await warmup.promise;
    return snapshot(input);
  };
  t.after(warmup.resolve);
  const service = createPineService({ config, ...provider, now: () => now, replyBudgetMs: 20 });
  const signal = new AbortController();
  const symbols = Array.from({ length: 8 }, (_, number) => `TEST${number}USDT`);
  const pending = service.read({ agentId: AGENT, screeners: [{ name: 'Market', symbols }] },
    { waitForCompletion: true, signal: signal.signal });
  await started.promise;
  signal.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  warmup.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, symbols.slice(0, 4));
  assert.equal(provider.count(), 0);
});

test('completion reads wait for a free background slot and never replace a warming request', async (t) => {
  const { config } = await fixture(t);
  const provider = transport();
  const warmup = Promise.withResolvers();
  const started = Promise.withResolvers();
  const snapshot = provider.candleSource.snapshot;
  const calls = [];
  provider.candleSource.snapshot = async (input) => {
    calls.push(input.symbol);
    if (calls.length === 4) started.resolve();
    await warmup.promise;
    return snapshot(input);
  };
  t.after(warmup.resolve);
  const service = createPineService({ config, ...provider, now: () => now, replyBudgetMs: 1 });
  const read = (symbol) => service.read(request(AGENT, symbol), { waitForCompletion: true });
  const pending = ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'].map(read);
  await started.promise;
  const queued = read('EUSDT');
  assert.equal(calls.length, 4);
  warmup.resolve();
  assert.deepEqual((await queued).screeners[0].rows.map(({ symbol }) => symbol), ['EUSDT']);
  assert.ok((await Promise.all(pending)).every(({ screeners }) => screeners[0].complete));
});
