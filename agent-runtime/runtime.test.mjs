import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentRuntime } from './runtime.mjs';
import { openState } from './state.mjs';

const agentId = '00000000-0000-0000-0000-000000000001';
const otherAgentId = '00000000-0000-0000-0000-000000000002';
const operationId = '00000000-0000-0000-0000-000000000003';
const openDecision = { action: 'open', symbol: 'BTCUSDT', positionIdx: 0, side: 'Buy', requiredMetrics: ['delta_mp'] };
const baseTime = Date.parse('2026-11-30T09:00:00.000Z');

function context(id, mode = 'trade', status = 'fresh', ageMs = status === 'stale' ? 31_000 : 0) {
  const fresh = { asOfMs: baseTime, ageMs: 0, status: 'fresh' };
  return {
    agentId: id,
    revision: 1,
    config: {
      name: id,
      mode,
      environment: 'testnet',
      strategy: 'Fixture strategy',
      checkIntervalSeconds: 10,
      limits: { entryNotionalUsdt: 20, maxTotalNotionalUsdt: 60, maxPositions: 2 },
      screenerConfig: { filters: [{ metric: 'delta_mp', min: 0 }] },
    },
    market: {
      asOfMs: baseTime,
      snapshotStatus: 'fresh',
      rowMetricSources: { current_price: 'prices', delta_mp: 'frequency_feature' },
      metricSources: { current_price: 'prices', delta_mp: 'frequency_feature' },
      sources: { prices: fresh, frequency_feature: fresh },
      rows: [
        {
          symbol: 'BTCUSDT',
          metrics: { current_price: 10, delta_mp: 0 },
          sources: { prices: fresh, frequency_feature: { asOfMs: baseTime - ageMs, ageMs, status } },
        },
      ],
    },
  };
}

function multiScreenerContext(primary, secondary) {
  return {
    ...primary,
    config: {
      ...primary.config,
      screenerConfigs: [
        { name: 'Основной', config: primary.config.screenerConfig },
        { name: 'Risk & exit', config: secondary.config.screenerConfig },
      ],
    },
    markets: [
      { name: 'Основной', market: primary.market },
      { name: 'Risk & exit', market: secondary.market },
    ],
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

async function fixture(t, agentOptions = [[agentId, 'trade']]) {
  const directory = await mkdtemp(join(tmpdir(), 'cozy-runtime-'));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const routes = new Map(agentOptions.map(([id, mode]) => [id, {
    context: context(id, mode), events: [], results: [], operations: [], manualScopes: [], enabled: true, version: 1,
    globalPause: { version: 0, paused: false }, leaseMs: 15_000, tradeAllowed: true, tradeAuthorizationMs: 15_000,
    requests: [], time: 0, auth: id === agentId ? 'first' : 'other',
  }]));
  const server = createServer(async (request, response) => {
    const [id, route, operation, last] = request.url.split('/').slice(5);
    const state = routes.get(id);
    const send = (status, payload) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(payload === undefined ? undefined : JSON.stringify(payload));
    };
    if (request.headers.authorization !== `Bearer ${state?.auth}`) return send(401);
    state.requests.push(route);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    if (route === 'heartbeat') {
      if (state.failHeartbeat) return send(503);
      if (state.heartbeatStatus) return send(state.heartbeatStatus);
      if (state.runId && state.runId !== body.runId) return send(409);
      state.onHeartbeat?.(body, request.headers);
      await state.beforeHeartbeat?.();
      state.runId = body.runId;
      const ack = body.acknowledgement;
      const { revision, config } = state.context;
      const ackMatches = ack?.commandVersion === state.version &&
        ack?.globalPauseVersion === state.globalPause.version && ack?.revision === revision;
      const serverTime = new Date(baseTime).toISOString();
      const lease = ackMatches && state.enabled && !state.globalPause.paused && config.mode === 'trade'
        ? { expiresAt: new Date(baseTime + state.leaseMs).toISOString(), durationMs: 15_000 }
        : null;
      const tradeAuthorization = ackMatches && state.tradeAllowed && !state.stopped && config.mode === 'trade'
        ? { expiresAt: new Date(baseTime + state.tradeAuthorizationMs).toISOString(), durationMs: state.tradeAuthorizationMs }
        : null;
      if (state.delayHeartbeatMs) state.time += state.delayHeartbeatMs;
      const heartbeat = {
        command: { enabled: state.enabled, version: state.version, stopped: state.stopped }, globalPause: state.globalPause,
        revision, acknowledgement: ackMatches ? ack : null, serverTime, lease, tradeAuthorization,
      };
      return send(200, state.overrideHeartbeat?.(heartbeat) ?? heartbeat);
    }
    if (route === 'context' || route?.startsWith('context?')) {
      if (state.rateLimitContext) {
        response.writeHead(429, { 'Retry-After': state.retryAfter ?? '60' });
        return response.end();
      }
      const { searchParams } = new URL(request.url, 'http://fixture');
      return state.failActiveContext ? send(503) : send(200, state.selectContext?.(searchParams) ?? state.context);
    }
    if (route === 'runtime-config') {
      const { agentId, revision, config } = state.context;
      return send(200, { agentId, revision, config });
    }
    if (route === 'journal' && body.runId === state.runId) {
      await state.beforeJournal?.(body.events);
      state.events.push(...body.events);
      return send(204);
    }
    if (route === 'operations' && operation === 'poll' && body.runId === state.runId) {
      if (state.pollStatus) return send(state.pollStatus);
      const operations = {
        operations: state.operations.filter(({ status }) => !['completed', 'failed'].includes(status)),
        manualScopes: state.manualScopes,
      };
      await state.beforePoll?.();
      return send(200, operations);
    }
    const operationState = state.operations.find(({ id }) => id === operation);
    if (last === `context?runId=${state.runId}` && operationState) {
      if (operationState.type === 'preview') return send(200, state.context);
      const { agentId, config } = state.context;
      const { revision } = operationState;
      return send(200, { agentId, revision, config: state.operationConfig ?? config });
    }
    if (last === 'result' && body.runId === state.runId && operationState) {
      state.results.push(body);
      if (state.confirmationStatus && body.status === 'acknowledged') operationState.status = state.confirmationStatus;
      else operationState.status = body.status;
      return send(200, { operation: operationState });
    }
    return send(404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.closeAllConnections());
  t.after(() => server.close());
  const apiOrigin = `http://127.0.0.1:${server.address().port}`;
  async function start(id, adapter, directoryName = id, runtimeOptions = {}) {
    const store = await openState(join(directory, directoryName), id);
    t.after(() => store.close());
    const wire = routes.get(id);
    return {
      store,
      wire,
      runtime: new AgentRuntime({ apiOrigin, agentId: id, token: wire.auth, store, adapter, now: () => wire.time,
        wallNow: () => baseTime + (wire.wallElapsed ?? 0), ...runtimeOptions }),
    };
  }
  return { start };
}

async function sync(runtime) {
  await runtime.heartbeat();
  await runtime.heartbeat();
  await runtime.poll();
}

test('a short market limit reports the scheduled retry and clears after the next sample', async (t) => {
  const { start } = await fixture(t);
  const { runtime, wire } = await start(agentId, { decide: () => ({ action: 'wait' }) });
  wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, supportsMarketRetry: true });
  wire.rateLimitContext = true;
  wire.retryAfter = '1';
  await sync(runtime);
  await runtime.cycle();
  let retry;
  wire.onHeartbeat = (body) => { retry = body.marketRetryInMs; };
  wire.time += 3000;
  await runtime.heartbeat();
  assert.equal(retry, 7000);
  wire.rateLimitContext = false;
  wire.time += 7000;
  await sync(runtime);
  await runtime.cycle();
  await runtime.heartbeat();
  assert.equal(retry, undefined);
});

test('negotiates bundled operations with the header and falls back when the next server omits them', async (t) => {
  const { start } = await fixture(t);
  const { runtime, wire } = await start(agentId, { decide() { assert.fail('Unexpected decision'); } });
  const flags = [];
  wire.onHeartbeat = (_, headers) => flags.push(headers['x-cozy-heartbeat-operations']);
  wire.overrideHeartbeat = (heartbeat) => ({
    ...heartbeat, controlProtocolVersion: 2,
    controlSchedule: { heartbeatIntervalMs: 3000, pollIntervalMs: 3000, startJitterMs: 0 },
    ...(flags.at(-1) === '1' && { operationState: { operations: [], manualScopes: [] } }),
  });
  await runtime.heartbeat();
  await runtime.heartbeat();
  assert.deepEqual(flags, [undefined, '1']);
  await runtime.poll();
  assert.equal(wire.requests.includes('operations'), false);

  wire.overrideHeartbeat = undefined;
  await runtime.heartbeat();
  assert.equal(flags.at(-1), '1');
  await runtime.poll();
  assert.equal(wire.requests.includes('operations'), true);
  await runtime.heartbeat();
  assert.equal(flags.at(-1), undefined);
});

test('a delayed separate poll cannot refresh operations from a superseded revision', async (t) => {
  const { start } = await fixture(t);
  const { runtime, wire } = await start(agentId, { decide() { assert.fail('Unexpected stale operation'); } });
  await sync(runtime);
  wire.operations = [{ id: operationId, type: 'preview', status: 'pending', revision: 1 }];
  let release;
  let started;
  const pollStarted = new Promise((resolve) => { started = resolve; });
  wire.beforePoll = () => new Promise((resolve) => { release = resolve; started(); });
  const polling = runtime.poll();
  await pollStarted;
  wire.context.revision = 2;
  await runtime.heartbeat();
  release();
  await polling;
  await runtime.processOperations();
  assert.deepEqual(wire.results, []);
});

test('a bundled heartbeat prevents a concurrent stale standalone poll from masking takeover', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  const scope = { symbol: 'BTCUSDT', positionIdx: 1 };
  account.positions.push({ ...scope, ownerAgentId: agentId, size: '1', unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 1000 });
  const { runtime, wire } = await start(agentId, { enforceRisk: true, decide() {}, broker });
  enableRisk(wire);
  let optedIn;
  wire.onHeartbeat = (_, headers) => { optedIn = headers['x-cozy-heartbeat-operations'] === '1'; };
  wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, controlProtocolVersion: 2,
    ...(optedIn && { operationState: { operations: wire.operations, manualScopes: [] } }) });
  await runtime.heartbeat();
  const received = deferred(), release = deferred();
  wire.beforeHeartbeat = async () => { received.resolve(); await release.promise; };
  const bundled = runtime.heartbeat();
  await received.promise;
  wire.time += 100;
  await runtime.poll();
  wire.operations.push({ id: operationId, type: 'takeover', status: 'pending', revision: 1, scope });
  release.resolve();
  await bundled;
  await runtime.superviseRisk();
  assert.deepEqual(calls, []);
  assert.equal(wire.requests.includes('operations'), false);
});

test('heartbeats stay unbundled until an already active standalone poll has completed', async (t) => {
  const { start } = await fixture(t);
  const { runtime, wire } = await start(agentId, { decide() {} });
  const optIns = [];
  wire.onHeartbeat = (_, headers) => optIns.push(headers['x-cozy-heartbeat-operations']);
  wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, controlProtocolVersion: 2 });
  await runtime.heartbeat();
  const received = deferred(), release = deferred();
  wire.beforePoll = async () => { received.resolve(); await release.promise; };
  const poll = runtime.poll();
  await received.promise;
  await runtime.heartbeat();
  release.resolve();
  await poll;
  await runtime.heartbeat();
  assert.deepEqual(optIns, [undefined, undefined, '1']);
});

test('an expired bundled heartbeat falls back to a fresh standalone poll', async (t) => {
  const { start } = await fixture(t);
  let previews = 0;
  const { runtime, wire } = await start(agentId, { decide() { previews++; return { action: 'wait' }; } });
  let optedIn;
  wire.onHeartbeat = (_, headers) => { optedIn = headers['x-cozy-heartbeat-operations'] === '1'; };
  wire.operations.push({ id: operationId, type: 'preview', status: 'pending', revision: 1 });
  wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, controlProtocolVersion: 2,
    ...(optedIn && { operationState: { operations: wire.operations, manualScopes: [] } }) });
  await runtime.heartbeat();
  wire.delayHeartbeatMs = 5_000;
  await runtime.heartbeat();
  await runtime.processOperations();
  assert.equal(previews, 0);
  await runtime.poll();
  await runtime.processOperations();
  assert.equal(previews, 1);
});

test('a definitive poll rejection fences an older in-flight heartbeat grant', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 1, ownerAgentId: agentId, size: '1',
    unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 1000 });
  const { runtime, wire } = await start(agentId, { enforceRisk: true, decide() {}, broker });
  enableRisk(wire);
  await sync(runtime);
  const received = deferred(), release = deferred();
  wire.beforeHeartbeat = async () => { received.resolve(); await release.promise; };
  const heartbeat = runtime.heartbeat();
  await received.promise;
  wire.pollStatus = 409;
  wire.time += 100;
  await runtime.poll();
  release.resolve();
  await heartbeat;
  wire.pollStatus = undefined;
  await runtime.poll();
  await runtime.superviseRisk();
  assert.deepEqual(calls, []);
  await runtime.heartbeat();
  await runtime.superviseRisk();
  assert.equal(calls.length, 1);
});

for (const status of [401, 403, 409, 429, 503]) {
  test(`HTTP ${status} on heartbeat ${status < 429 ? 'fences' : 'preserves'} already authorized cancellation and its older poll`, async (t) => {
    const { start } = await fixture(t);
    const { broker, account, calls } = brokerFixture();
    account.orders.push({ ownerAgentId: agentId, orderId: 'working-entry', symbol: 'BTCUSDT', open: true,
      intent: 'entry', reduceOnly: false });
    const signerQueued = deferred(), releaseSigner = deferred();
    const cancelEntry = broker.cancelEntry;
    broker.cancelEntry = async (command) => {
      signerQueued.resolve();
      await releaseSigner.promise;
      return cancelEntry(command);
    };
    const { runtime, wire } = await start(agentId, { decide() {}, broker });
    wire.operations.push({ id: operationId, type: 'cancelEntries', status: 'pending', revision: 1 });
    await sync(runtime);
    const cancel = runtime.processOperations();
    await signerQueued.promise;
    const pollQueued = deferred(), releasePoll = deferred();
    wire.beforePoll = async () => { pollQueued.resolve(); await releasePoll.promise; };
    const oldPoll = runtime.poll();
    await pollQueued.promise;
    wire.heartbeatStatus = status;
    wire.time += 100;
    await runtime.heartbeat();
    releasePoll.resolve();
    await oldPoll;
    releaseSigner.resolve();
    await cancel;
    assert.deepEqual(calls, status < 429 ? [] : ['working-entry']);
  });
}

test('a capable runtime negotiates Pine only while the server requests it', async (t) => {
  const { start } = await fixture(t);
  const { runtime, wire } = await start(agentId, { strategyPine: true, decide() { assert.fail('Heartbeat must not run a decision'); } });
  const sent = [];
  wire.onHeartbeat = ({ strategyPine }) => sent.push(strategyPine);
  wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, strategyPineRequired: true });
  await runtime.heartbeat();
  await runtime.heartbeat();
  wire.overrideHeartbeat = undefined;
  await runtime.heartbeat();
  await runtime.heartbeat();
  assert.deepEqual(sent, [undefined, true, true, undefined]);
});

test('a running broker receives owner execution settings from scoped heartbeats without a revision change', async (t) => {
  const { start } = await fixture(t);
  const updates = [];
  const broker = { setExecutionSettings(settings) { updates.push(settings); } };
  const { runtime, wire } = await start(agentId, { decide: () => assert.fail('Heartbeat must not run a strategy'), broker });
  const initial = { accountSnapshotMaxAgeMs: 3000, orderbookMaxAgeMs: 3000, marketSlippageBps: 20 };
  const changed = { accountSnapshotMaxAgeMs: 6000, orderbookMaxAgeMs: 2000, marketSlippageBps: 50 };
  const respondWith = (executionSettings) => {
    wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, executionSettings });
  };
  respondWith(initial);
  await runtime.heartbeat();
  await runtime.heartbeat();
  respondWith({ ...changed, orderbookMaxAgeMs: 30001 });
  await runtime.heartbeat();
  respondWith(undefined);
  await runtime.heartbeat();
  respondWith(changed);
  await runtime.heartbeat();
  respondWith({ ...changed, marketSlippageBps: '0' });
  await runtime.heartbeat();

  assert.deepEqual(updates, [initial, changed]);
  assert(wire.requests.every((route) => route === 'heartbeat'));
  assert.equal(wire.context.revision, 1);
});

function brokerFixture() {
  const calls = [];
  const account = { environment: 'testnet', ready: true, exclusive: true, positions: [], orders: [] };
  return {
    calls,
    account,
    broker: {
      environment: 'testnet',
      snapshot: async () => account,
      submit: async ({ intent, authorize, report }) => {
        authorize();
        calls.push(intent);
        await report({ status: 'accepted', orderLinkId: 'agent-order' });
        await report({ status: 'filled', orderLinkId: 'agent-order' });
      },
      cancelEntry: async ({ order, authorize }) => {
        authorize();
        calls.push(order.orderId);
        return { status: 'cancelled', filledQuantity: '0.25' };
      },
    },
  };
}

const hardLimits = { maxLossUsdt: 2, maxHoldSeconds: 30 };
function enableRisk(wire) { Object.assign(wire.context.config.limits, hardLimits); }

const restingLimit = { price: '9.75', quantity: '1', timeInForce: 'PostOnly' };
const restingEntry = { ownerAgentId: agentId, symbol: 'BTCUSDT', positionIdx: 0, orderId: 'limit-entry',
  open: true, intent: 'entry', reduceOnly: false, remainingNotionalUsdt: '9.75', timeInForce: 'PostOnly' };

test('a custom strategy sends the explicit limit terms and the broker authorizes the exact notional', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  broker.submit = async ({ intent, authorize }) => {
    authorize(account, { entryNotionalUsdt: '9.75' });
    calls.push(intent);
  };
  const decision = { ...openDecision, limitOrder: restingLimit };
  const { runtime, wire } = await start(agentId, { decide: async () => decision, broker });
  wire.context.config.limits.maxTotalNotionalUsdt = 10;
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(calls, [{ action: 'open', symbol: 'BTCUSDT', positionIdx: 0, side: 'Buy',
    notionalUsdt: 20, limitOrder: restingLimit }]);

  wire.context.config.limits.maxTotalNotionalUsdt = 9;
  await runtime.cycle();
  assert.equal(calls.length, 1);
  assert.equal(wire.events.at(-1)?.reason, 'limitReached');

  wire.context.config.limits.maxTotalNotionalUsdt = 10;
  broker.submit = async ({ authorize }) => {
    authorize();
    assert.fail('Exact sizing must be attested by the broker before dispatch');
  };
  await runtime.cycle();
  assert.equal(wire.events.at(-1)?.reason, 'accountUncertain');
});

test('strategy cancellation reaches only its own working limit order and is allowed during entry pause', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.orders = [restingEntry, { ...restingEntry, orderId: 'manual-entry', ownerAgentId: otherAgentId }];
  broker.cancelOrder = async ({ order, operationId: id, authorize }) => {
    authorize();
    calls.push({ order, id });
    return { status: 'cancelled' };
  };
  let orderId = 'manual-entry';
  const { runtime, wire } = await start(agentId, { broker,
    decide: () => ({ action: 'cancel', symbol: 'BTCUSDT', positionIdx: 0, orderId }) });
  wire.enabled = false;
  await sync(runtime);
  await runtime.cycle();
  assert.equal(calls.length, 0);

  orderId = restingEntry.orderId;
  account.ready = false;
  account.ordersReady = true;
  await runtime.cycle();
  assert.deepEqual(calls.map(({ order }) => order), [restingEntry]);
  assert.equal(wire.events.at(-1)?.status, 'cancelled');
  assert.equal(wire.events.at(-1)?.decisionId, calls[0].id);
});

test('risk supervision withdraws agent-owned resting entries when new entries pause', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.orders = [restingEntry, { ...restingEntry, orderId: 'limit-take-profit', intent: 'exit', reduceOnly: true },
    { ...restingEntry, orderId: 'manual-entry', ownerAgentId: otherAgentId }];
  broker.cancelOrder = async ({ order, authorize }) => {
    authorize();
    calls.push(order.orderId);
    return { status: 'cancelled' };
  };
  const { runtime, wire } = await start(agentId, { broker, enforceRisk: true, decide: () => ({ action: 'wait' }) });
  enableRisk(wire);
  await sync(runtime);
  await runtime.superviseRisk();
  assert.deepEqual(calls, []);

  wire.enabled = false;
  wire.version += 1;
  await sync(runtime);
  await runtime.superviseRisk();
  assert.deepEqual(calls, ['limit-entry']);
  assert.equal(wire.events.at(-1)?.status, 'cancelled');
});

test('a blocked protective exit does not strand a paused entry in another slot', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.orders = [restingEntry];
  account.positions = [{ ownerAgentId: agentId, symbol: 'ETHUSDT', positionIdx: 0, side: 'Buy',
    size: '1', notionalUsdt: '10', unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 1000 }];
  broker.submit = async ({ intent, authorize, report }) => {
    authorize();
    calls.push(intent.symbol);
    await report({ status: 'rejected' });
  };
  broker.cancelOrder = async ({ order, authorize }) => {
    authorize();
    calls.push(order.orderId);
    return { status: 'cancelled' };
  };
  const { runtime, wire } = await start(agentId, { broker, enforceRisk: true, decide: () => ({ action: 'wait' }) });
  enableRisk(wire);
  wire.enabled = false;
  await sync(runtime);
  await runtime.superviseRisk();
  assert.deepEqual(calls, ['ETHUSDT', 'limit-entry']);
});

test('the bundled strategy sends a reduce-only limit after active revision opt-in', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions = [{ ownerAgentId: agentId, symbol: 'BTCUSDT', positionIdx: 0, size: '2', side: 'Buy',
    notionalUsdt: '20', unrealizedPnlUsdt: '0', openedAtMs: baseTime - 1000 }];
  const proposal = { action: 'reduce', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long',
    requiredMetrics: ['delta_mp'], limitOrder: restingLimit };
  const { runtime, wire } = await start(agentId, { broker, liveDecisions: true, enforceRisk: true,
    decide: () => proposal, revalidateDecision: () => true });
  enableRisk(wire);
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.equal(calls.length, 0);

  wire.context.revision += 1;
  wire.context.config.customParameters = [{ name: 'AllowRestingLimits', value: 1, description: 'Working Bybit limit orders' }];
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(calls, [{ action: 'reduce', symbol: 'BTCUSDT', positionIdx: 0, reduceOnly: true, limitOrder: restingLimit }]);
});

test('a custom resting exit cannot target a replacement position in the same slot', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  const position = { ownerAgentId: agentId, symbol: 'BTCUSDT', positionIdx: 0, side: 'Buy', size: '1',
    notionalUsdt: '10', openedAtMs: baseTime - 1000 };
  account.positions = [position];
  broker.snapshot = async ({ scope }) => scope ? { ...account, positions: [{ ...position, side: 'Sell' }] } : account;
  const { runtime, wire } = await start(agentId, { broker,
    decide: () => ({ action: 'close', symbol: 'BTCUSDT', positionIdx: 0, limitOrder: restingLimit }) });
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1)?.reason, 'accountUncertain');
});

function mockLiveDecisionDeadline(t) {
  const timeout = AbortSignal.timeout;
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => ms === 30_000 ? deadline.signal : timeout(ms));
  return () => deadline.abort(new DOMException('Deadline reached', 'TimeoutError'));
}

test('a bounded live window checks wall time at exchange dispatch and keeps protective exits armed after cutoff', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  const pending = deferred(), release = deferred(), ended = deferred();
  let modelCalls = 0;
  const adapter = { enforceRisk: true, liveDecisions: true, broker, revalidateDecision: () => true,
    async decide() {
      modelCalls++;
      pending.resolve(); await release.promise;
      return { action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'] };
    } };
  broker.resolveScope = async () => ({ symbol: 'BTCUSDT', positionIdx: 0 });
  const { runtime, wire } = await start(agentId, adapter, agentId, { entryWindowMs: 60_000, onWindowEnd: () => ended.resolve() });
  enableRisk(wire);
  t.after(() => runtime.close());
  await sync(runtime);
  await runtime.superviseRisk();
  runtime.start();
  try {
    await pending.promise;
    wire.wallElapsed = 60_000; // Wall time advanced, monotonic clock did not (sleep).
    release.resolve();
    await ended.promise;
    assert.deepEqual(calls, []);
    await runtime.cycle();
    assert.equal(modelCalls, 1);
    account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '1',
      unrealizedPnlUsdt: '-2', openedAtMs: baseTime + 55_000 });
    await runtime.superviseRisk();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'close');
    assert.equal(calls[0].reduceOnly, true);
  } finally { release.resolve(); await runtime.close(); }
});

test('enforces a reduce-only loss exit while the screener is down and entry is paused', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '1',
    unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 5_000 });
  const { runtime, wire } = await start(agentId, { enforceRisk: true, decide() { assert.fail('model should not be called'); }, broker });
  enableRisk(wire);
  wire.failActiveContext = true;
  wire.globalPause = { version: 1, paused: true };
  await sync(runtime);
  await runtime.superviseRisk();
  assert.deepEqual(calls, [{ action: 'close', symbol: 'BTCUSDT', positionIdx: 0, reduceOnly: true }]);
  assert(!wire.requests.includes('context'));
  assert.equal(wire.events.find((event) => event.kind === 'decision').reason, 'riskLossLimit');
  assert.equal(wire.events.find((event) => event.kind === 'decision').explanation,
    'Защитный выход — достигнут лимит убытка 2 USDT.');
});

test('both risk limits disabled leaves strategy exits and account verification active', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, side: 'Buy', size: '1',
    notionalUsdt: '20', unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 300_000 });
  const { runtime, wire } = await start(agentId, {
    enforceRisk: true, liveDecisions: true, broker, revalidateDecision: () => true,
    async decide({ account: current, entriesAllowed }) {
      assert.equal(current, account);
      assert.equal(entriesAllowed, true);
      return { action: 'close', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'] };
    },
  });
  Object.assign(wire.context.config.limits, { maxLossUsdt: 'disabled', maxHoldSeconds: 'unlimited' });
  await sync(runtime);
  await runtime.superviseRisk();
  assert.deepEqual(calls, []);
  await runtime.cycle();
  assert.deepEqual(calls, [{ action: 'close', symbol: 'BTCUSDT', positionIdx: 0, reduceOnly: true }]);
  assert.deepEqual(wire.events.filter(({ kind }) => kind === 'decision').map(({ reason }) => reason), ['strategy']);
});

test('a pending decision journal does not delay a protective submission', async (t) => {
  const { start } = await fixture(t);
  const { broker, account } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '1',
    unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 5_000 });
  const journal = deferred();
  let submitted = false;
  broker.submit = async ({ authorize, report }) => {
    authorize();
    submitted = true;
    journal.resolve();
    await report({ status: 'filled' });
  };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, decide() {}, broker });
  enableRisk(wire);
  wire.beforeJournal = async (events) => {
    if (events[0]?.kind !== 'decision') return;
    await journal.promise;
  };
  await sync(runtime);
  const supervisor = runtime.superviseRisk();
  try {
    await Promise.race([supervisor, new Promise((resolve) => setTimeout(resolve, 120))]);
    assert.equal(submitted, true);
  } finally { journal.resolve(); await supervisor; }
});

test('revoking trade authorization while a protective exit is queued prevents any submission', async (t) => {
  const { start } = await fixture(t);
  const { broker, account } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '1',
    unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 5_000 });
  const ready = deferred(), release = deferred();
  let dispatched = false;
  broker.submit = async ({ authorize }) => {
    ready.resolve();
    await release.promise;
    authorize();
    dispatched = true;
  };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, decide() {}, broker });
  enableRisk(wire);
  await sync(runtime);
  const task = runtime.superviseRisk();
  await ready.promise;
  wire.tradeAllowed = false;
  await runtime.heartbeat();
  release.resolve();
  await task;
  assert.equal(dispatched, false);
  assert(wire.events.some(({ kind, reason }) => kind === 'block' && reason === 'tradeNotAuthorized'));
});

test('strategy recovery fences independent risk before sending any exit for held positions', async (t) => {
  const { start } = await fixture(t);
  const { broker, account } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '1',
    unrealizedPnlUsdt: '-2', openedAtMs: baseTime - 5_000 });
  let submissions = 0;
  broker.submit = async () => { submissions++; };
  const recovery = { async reconcile() { return false; }, canWrite() { return false; } };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, decide() {}, broker, recovery });
  enableRisk(wire);
  await sync(runtime);
  await runtime.superviseRisk();
  assert.equal(submissions, 0);
});

test('a stateful take-profit uses the full-close limit contract for the verified position size', async (t) => {
  const { start } = await fixture(t);
  const { broker, account } = brokerFixture();
  const scope = { symbol: 'BTCUSDT', positionIdx: 0 };
  account.positions.push({ ...scope, ownerAgentId: agentId, side: 'Buy', size: '1', notionalUsdt: '100',
    unrealizedPnlUsdt: '0', openedAtMs: baseTime - 5_000 });
  let submitted;
  broker.strategyLimitTerms = async () => ({ quantity: '1', price: '110', timeInForce: 'PostOnly' });
  broker.submit = async ({ intent }) => { submitted = intent; };
  const recovery = {
    async reconcile() { return true; }, canWrite() { return true; }, checkFor() { return {}; },
    async decide() { return { scope, proposal: { action: 'take_profit', cause: 'take_profit',
      request: { side: 'Sell', price: '110', quantity: '1' } } }; },
    stage() { return { decisionId: 'c0ffee00-1000-4000-8000-000000000022', staged: true }; },
  };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, decide() {}, broker, recovery });
  enableRisk(wire);
  wire.context.config.customParameters = [{ name: 'AllowRestingLimits', value: 1 }];
  await sync(runtime);
  await runtime.superviseRisk();
  assert.equal(submitted?.action, 'close');
  assert.deepEqual(submitted?.limitOrder, { quantity: '1', price: '110', timeInForce: 'PostOnly' });
  assert.equal(submitted?.reduceOnly, true);
});

test('enforces the hold limit while the model is pending and interrupts that turn', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  const inFlight = deferred(), interruption = deferred();
  const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
    async decide({ signal }) {
      inFlight.resolve();
      signal.addEventListener('abort', () => interruption.resolve(), { once: true });
      await interruption.promise;
      return { action: 'wait', symbol: null };
    } });
  enableRisk(wire);
  await sync(runtime);
  await runtime.superviseRisk();
  const pending = runtime.cycle();
  await inFlight.promise;
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, side: 'Buy', size: '1',
    unrealizedPnlUsdt: '0.2', openedAtMs: baseTime - 30_000 });
  await runtime.superviseRisk();
  await pending;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'close');
  assert.equal(wire.events.find((event) => event.kind === 'decision').reason, 'riskHoldLimit');
});

test('a live wait journals its existing explanation without another decision or an order', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  let decisions = 0;
  const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
    async decide() {
      decisions++;
      return { action: 'wait', reason: '  Данные проверены,\r\n сигнал не подтверждён.\u0000  ' };
    },
  });
  enableRisk(wire);
  await sync(runtime);
  await runtime.cycle();

  assert.equal(decisions, 1);
  assert.deepEqual(calls, []);
  assert.deepEqual(wire.events.map(({ kind, status, reason, explanation }) => ({ kind, status, reason, explanation })), [
    { kind: 'decision', status: 'wait', reason: 'strategy', explanation: 'Данные проверены, сигнал не подтверждён.' },
  ]);
});

test('a live wait does not send an empty explanation and caps non-empty text', async (t) => {
  const { start } = await fixture(t);
  const reasons = ['\n\u0000  ', 'А'.repeat(499) + '💬'];
  const { runtime, wire } = await start(agentId, { liveDecisions: true,
    decide: async () => ({ action: 'wait', reason: reasons.shift() }),
  });
  await sync(runtime);
  await runtime.cycle();
  wire.time += 1_000;
  await runtime.cycle();

  assert.equal(wire.events.length, 2);
  assert.equal(Object.hasOwn(wire.events[0], 'explanation'), false);
  assert.equal(wire.events[1].explanation, 'А'.repeat(499));
});

test('decision journal reports only measured turn latency and valid per-turn usage', async (t) => {
  const { start } = await fixture(t);
  let turn = 0;
  const { runtime, wire } = await start(agentId, { liveDecisions: true, async decide({ onModelStart, onModelUsage }) {
    if (++turn === 1) {
      wire.time += 60; // Adapter preparation is not part of the measured turn.
      onModelStart();
      wire.time += 1_234;
      onModelUsage(12_100);
      onModelUsage(-1);
    }
    return { action: 'wait', modelDurationMs: 99, modelTotalTokens: 99 };
  } });
  await sync(runtime);
  await runtime.cycle();
  await runtime.cycle();
  assert.deepEqual(wire.events.map(({ modelDurationMs, modelTotalTokens }) => [modelDurationMs, modelTotalTokens]),
    [[1_234, 12_100], [undefined, undefined]]);
});

test('a live hold or close preserves the proposal explanation without an additional model call', async (t) => {
  for (const action of ['hold', 'close']) {
    const { start } = await fixture(t);
    const { broker, calls, account } = brokerFixture();
    account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, side: 'Buy', size: '1',
      notionalUsdt: '20', unrealizedPnlUsdt: '0', openedAtMs: baseTime });
    let turns = 0;
    const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker, revalidateDecision: () => true,
      async decide() {
        turns++;
        return { action, symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'],
          reason: ' Цена и активность проверены.\n Сигнал зафиксирован. ' };
      },
    });
    enableRisk(wire);
    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();
    const decision = wire.events.find((event) => event.kind === 'decision');
    assert.equal(decision.status, action);
    assert.equal(decision.explanation, 'Цена и активность проверены. Сигнал зафиксирован.');
    assert.equal(turns, 1);
    assert.equal(calls.length, action === 'close' ? 1 : 0);
    assert(!wire.requests.some((route) => route.startsWith('context?')));
  }
});

test('a full-screener adapter sees candidates beyond the first page before guarded entry', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  broker.resolveScope = async ({ symbol }) => ({ symbol, positionIdx: 0 });
  const { runtime, wire } = await start(agentId, {
    enforceRisk: true, liveDecisions: true, fullScreener: true, accountRuleExits: true, broker,
    revalidateDecision: () => true,
    async decide({ context: sample, accountAsOfMs }) {
      assert.equal(accountAsOfMs, baseTime);
      if (sample.market.rows.at(-1)?.symbol !== 'LATEUSDT') return { action: 'wait' };
      assert.equal(sample.market.rows.length, 101);
      return { action: 'open', symbol: 'LATEUSDT', direction: 'long', screener: 'Скринер', requiredMetrics: ['delta_mp'] };
    },
  });
  enableRisk(wire);
  const rows = [...Array.from({ length: 100 }, (_, index) => ({ ...wire.context.market.rows[0], symbol: `X${index}USDT` })),
    { ...wire.context.market.rows[0], symbol: 'LATEUSDT' }];
  wire.selectContext = (query) => {
    const offset = Number(query.get('offset'));
    const limit = Number(query.get('limit')) || 20;
    return { ...wire.context, market: { ...wire.context.market, schemaVersion: 1, snapshotId: 'generation',
      rows: rows.slice(offset, offset + limit), page: { offset, limit, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null } } };
  };

  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();

  assert.deepEqual(calls, [{ action: 'open', symbol: 'LATEUSDT', positionIdx: 0, side: 'Buy', notionalUsdt: 20 }]);
  assert(wire.requests.includes('context?offset=100&limit=100'));
});

test('Dynamics skips new signals at the slot limit and still evaluates position exits', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  const long = { symbol: 'BTCUSDT', positionIdx: 1, ownerAgentId: agentId, side: 'Buy', size: '1',
    notionalUsdt: '20', unrealizedPnlUsdt: '0', openedAtMs: baseTime };
  const manualEntry = { symbol: 'BTCUSDT', positionIdx: 2, open: true, remainingNotionalUsdt: '10' };
  account.positions = [long];
  account.orders = [manualEntry, { ...manualEntry, positionIdx: 1, ownerAgentId: agentId },
    { ...manualEntry, symbol: 'ETHUSDT', reduceOnly: true }];
  const permissions = [];
  let action = 'hold';
  const { runtime, wire } = await start(agentId, {
    enforceRisk: true, liveDecisions: true, fullScreener: true, accountRuleExits: true, broker,
    revalidateAccountExit: () => true,
    async decide({ entriesAllowed }) {
      permissions.push(entriesAllowed);
      return { action, symbol: long.symbol, positionIdx: long.positionIdx, exposedSide: long.side,
        direction: 'long', requiredMetrics: [], reason: 'Порог выхода не достигнут.' };
    },
  });
  enableRisk(wire);
  wire.selectContext = () => ({ ...wire.context, market: { ...wire.context.market,
    schemaVersion: 1, snapshotId: 'generation', page: { offset: 0, limit: 100, total: 1, nextOffset: null } } });
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(permissions, [false]);
  assert.match(wire.events.at(-1).explanation, /Порог выхода не достигнут\. .*2 из 2/u);

  manualEntry.open = false;
  wire.time = wire.wallElapsed = 1_000;
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(permissions, [false, true]);
  assert.equal(wire.events.at(-1).explanation, 'Порог выхода не достигнут.');

  manualEntry.open = true;
  action = 'close';
  wire.time = wire.wallElapsed = 2_000;
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(permissions, [false, true, false]);
  assert.deepEqual(calls, [{ action: 'close', symbol: 'BTCUSDT', positionIdx: 1, reduceOnly: true }]);
});

test('Dynamics rules use three paginated generations and send a lone later-page entry without model ranking', async (t) => {
  const { createDynamicsLiveAdapter } = await import('./decisions/dynamics-live-adapter.mjs');
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  broker.resolveScope = async ({ symbol }) => ({ symbol, positionIdx: 0 });
  const phases = [];
  let now = baseTime;
  const adapter = createDynamicsLiveAdapter({ agentId }, {
    now: () => now,
    createModel({ phase }) {
      return { async decide() {
        phases.push(phase);
        assert.equal(phase, 'compile');
        return { version: 1, entry: { samples: 3, minActivity: 50, minDeviation: 0.5, maxLastMovePct: 1.5, reversal: false },
          exit: { targetNetPct: 2, roundTripFeePct: 0.2, relaxAfterSeconds: 300 } };
      }, async close() {} };
    },
  });
  const { runtime, wire } = await start(agentId, { ...adapter, broker, enforceRisk: true });
  enableRisk(wire);
  const screener = 'Динамика';
  const config = wire.context.config;
  config.name = 'Динамика 2';
  config.targetHoldSeconds = 300;
  config.screenerConfigs = [{ name: screener, config: config.screenerConfig }];
  delete config.screenerConfig;
  config.customParameters = Object.entries({ MinActivity: 50, MinActivityDeviation: 0.5, MaxLastMovePct: 1.5,
    AllowReversal: 0, RoundTripFeePct: 0.2, TakeProfitPct: 2 }).map(([name, value]) => ({ name, value }));
  let frame = 0;
  const selectedPages = [];
  wire.selectContext = (query) => {
    const offset = Number(query.get('offset'));
    const limit = Number(query.get('limit')) || 20;
    selectedPages.push([query.get('screener'), offset]);
    const source = { asOfMs: now, ageMs: 0, status: 'fresh' };
    const row = (symbol, active) => ({ symbol, sources: { prices: source, frequency_feature: source }, metrics: {
      current_price: active ? [100, 100.8, 101.4][frame] : 100, market_din: active ? [55, 59, 64][frame] : 4,
      dev_din: 0.7, delta_mp: 0.8,
    } });
    const rows = [...Array.from({ length: 100 }, (_, index) => row(`X${index}USDT`, false)), row('LATEUSDT', true)];
    const market = { schemaVersion: 1, snapshotId: `frame-${frame}`, snapshotStatus: 'fresh', asOfMs: now,
      rows: rows.slice(offset, offset + limit), page: { offset, limit, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null },
      rowMetricSources: { current_price: 'prices', market_din: 'frequency_feature', dev_din: 'frequency_feature', delta_mp: 'frequency_feature' } };
    return { ...wire.context, market, markets: [{ name: screener, market }] };
  };

  await adapter.prepare({ revision: 1, config });
  for (frame = 0; frame < 3; frame++) {
    wire.time = wire.wallElapsed = frame * 10_000;
    now = baseTime + wire.wallElapsed;
    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();
  }

  assert.deepEqual(selectedPages, Array.from({ length: 3 }, () => [[screener, 0], [screener, 100]]).flat());
  assert.deepEqual(wire.events.filter(({ kind }) => kind === 'decision').map(({ status }) => status), ['wait', 'wait', 'open']);
  assert.deepEqual(calls, [{ action: 'open', symbol: 'LATEUSDT', positionIdx: 0, side: 'Buy', notionalUsdt: 20,
    entrySetup: 'continuation' }]);
  assert.deepEqual(phases, ['compile']);
});

test('an account-rule exit has exact hedge scope and revalidates the final account without market data', async (t) => {
  for (const outcome of ['still eligible', 'final PNL no longer qualifies', 'scope was taken over']) await t.test(outcome, async (t) => {
    const { start } = await fixture(t);
    const { broker, calls, account } = brokerFixture();
    const long = { symbol: 'BTCUSDT', positionIdx: 1, ownerAgentId: agentId, side: 'Buy', size: '1',
      notionalUsdt: '20', unrealizedPnlUsdt: '1', openedAtMs: baseTime };
    const short = { ...long, positionIdx: 2, side: 'Sell' };
    account.positions.push(long, short);
    broker.submit = async ({ intent, authorize, report }) => {
      if (outcome === 'scope was taken over') {
        wire.manualScopes = [{ symbol: 'BTCUSDT', positionIdx: 1 }];
        await runtime.poll();
      }
      const finalProfit = outcome === 'final PNL no longer qualifies' ? '0' : '1';
      authorize({ ...account, positions: [{ ...long, unrealizedPnlUsdt: finalProfit }, short] });
      calls.push(intent);
      await report({ status: 'filled' });
    };
    const { runtime, wire } = await start(agentId, {
      enforceRisk: true, liveDecisions: true, fullScreener: true, accountRuleExits: true, broker,
      revalidateDecision: () => assert.fail('Account exits do not need a market check'),
      revalidateAccountExit(proposal, { account, accountAsOfMs, nowMs, onRejection }) {
        assert(accountAsOfMs <= nowMs);
        assert.equal(proposal.positionIdx, 1);
        if (account.positions.find(({ positionIdx }) => positionIdx === 1).unrealizedPnlUsdt === '1') return true;
        onRejection('Позиция больше не соответствует условию выхода.');
        return false;
      },
      async decide({ context: sample, accountAsOfMs, entriesAllowed }) {
        assert.equal(sample.config.mode, 'trade');
        assert.equal(sample.market, undefined);
        assert.equal(entriesAllowed, false);
        assert.equal(accountAsOfMs, baseTime);
        return { action: 'close', symbol: 'BTCUSDT', positionIdx: 1, exposedSide: 'Buy', direction: 'long', requiredMetrics: [],
          profitExit: { targetNetPct: 2, roundTripFeePct: 0.2 } };
      },
    });
    enableRisk(wire);
    wire.failActiveContext = true;

    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();

    assert.deepEqual(calls, outcome === 'still eligible' ? [{ action: 'close', symbol: 'BTCUSDT', positionIdx: 1, reduceOnly: true,
      profitExit: { targetNetPct: 2, roundTripFeePct: 0.2 } }] : []);
    assert.equal(wire.events.at(-1)?.status, outcome === 'still eligible' ? 'filled' : 'blocked');
    if (outcome === 'final PNL no longer qualifies') assert.match(wire.events.at(-1).explanation, /больше не соответствует/u);
    if (outcome === 'scope was taken over') assert.equal(wire.events.at(-1).reason, 'entryPaused');
  });
});

test('market quota backoff still runs account-only exit rules without another market request', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 1, ownerAgentId: agentId, side: 'Buy', size: '1',
    notionalUsdt: '20', unrealizedPnlUsdt: '1', openedAtMs: baseTime });
  let decisions = 0;
  const { runtime, wire } = await start(agentId, {
    broker, enforceRisk: true, liveDecisions: true, fullScreener: true, accountRuleExits: true,
    revalidateAccountExit: () => true,
    async decide({ context: sample, entriesAllowed }) {
      assert.equal(sample.market, undefined);
      assert.equal(entriesAllowed, false);
      if (++decisions === 1) return { action: 'wait' };
      return { action: 'close', symbol: 'BTCUSDT', positionIdx: 1, exposedSide: 'Buy', direction: 'long', requiredMetrics: [],
        profitExit: { targetNetPct: 2, roundTripFeePct: 0.2 } };
    },
  });
  enableRisk(wire);
  wire.rateLimitContext = true;
  wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, supportsMarketRetry: true });
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  await runtime.cycle();
  assert.equal(decisions, 2);
  assert.equal(wire.requests.filter((route) => route.startsWith('context')).length, 1);
  let retry;
  wire.onHeartbeat = (body) => { retry = body.marketRetryInMs; };
  await runtime.heartbeat();
  assert.ok(retry > 59000 && retry <= 60250);
  assert.equal(calls[0]?.action, 'close');
  assert.equal(calls[0]?.reduceOnly, true);
});

test('links decision, book, dispatch and exact execution clocks in the local trading log', async (t) => {
  const { start } = await fixture(t);
  const { broker, account } = brokerFixture();
  account.positions.push({ symbol: 'BTCUSDT', positionIdx: 1, ownerAgentId: agentId, side: 'Buy', size: '1',
    notionalUsdt: '20', unrealizedPnlUsdt: '1', openedAtMs: baseTime });
  const log = [];
  broker.submit = async ({ authorize, report, onTiming }) => {
    authorize();
    onTiming?.({ stage: 'orderbook', atMs: baseTime + 1, orderLinkId: 'scoped-order' });
    onTiming?.({ stage: 'submission', atMs: baseTime + 2, orderLinkId: 'scoped-order' });
    onTiming?.({ stage: 'execution', atMs: baseTime + 3, lastAtMs: baseTime + 4,
      orderLinkId: 'scoped-order', orderId: 'bybit-order', raw: 'private' });
    await report({ status: 'filled' });
  };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, accountRuleExits: true,
    broker, revalidateAccountExit: () => true,
    decide: () => ({ action: 'close', symbol: 'BTCUSDT', direction: 'long', positionIdx: 1,
      exposedSide: 'Buy', requiredMetrics: [] }) }, agentId, { logTradeTiming: true, log: (line) => log.push(line) });
  enableRisk(wire);
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  const records = log.filter((line) => line.startsWith('{')).map(JSON.parse);
  assert.deepEqual(records.map(({ stage, clock, time }) => [stage, clock, Date.parse(time) - baseTime]), [
    ['decision', 'local', 0], ['orderbook', 'bybit', 1], ['submission', 'local', 2], ['execution', 'bybit', 3],
  ]);
  assert.equal(records.at(-1).lastTime, new Date(baseTime + 4).toISOString());
  assert(records.every((event) => event.decisionId === wire.events[0].id && event.symbol === 'BTCUSDT'));
  assert.equal(records.at(-1).orderId, 'bybit-order');
  assert.doesNotMatch(JSON.stringify(records), /private/u);
});

test('a legacy decision preserves a safe explanation but does not publish obvious credential text', async (t) => {
  const { start } = await fixture(t, [[agentId, 'observe']]);
  let reason = 'Проверили выборку.';
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait', reason }) });
  await sync(runtime);
  await runtime.cycle();
  reason = 'Unexpected error. token=fixture-should-not-be-published';
  await runtime.cycle();
  assert.equal(wire.events[0].explanation, 'Проверили выборку.');
  assert.equal(Object.hasOwn(wire.events[1], 'explanation'), false);
});

test('a live decision timeout journals one static wait even if the adapter returns a late trade', async (t) => {
  for (const outcome of ['open', 'close', 'reject']) await t.test(outcome, async (t) => {
    const expire = mockLiveDecisionDeadline(t);
    const { start } = await fixture(t);
    const { broker, calls, account } = brokerFixture();
    if (outcome === 'close') account.positions.push({ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, side: 'Buy',
      size: '1', notionalUsdt: '20', unrealizedPnlUsdt: '0', openedAtMs: baseTime });
    broker.resolveScope = async () => ({ symbol: 'BTCUSDT', positionIdx: 0 });
    const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker, revalidateDecision: () => true,
      async decide({ onModelStart }) {
        onModelStart();
        wire.time += 30_000;
        expire();
        if (outcome === 'reject') throw new Error('provider details must not be journaled');
        return { action: outcome, symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'] };
      },
    });
    enableRisk(wire);
    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();

    assert.deepEqual(calls, []);
    assert.equal(wire.events.length, 1);
    assert.equal(wire.events[0].modelDurationMs, 30_000);
    assert.equal(Object.hasOwn(wire.events[0], 'modelTotalTokens'), false);
    const { kind, status, reason, explanation, symbol, revision } = wire.events[0];
    assert.deepEqual({ kind, status, reason, explanation, symbol, revision }, {
      kind: 'decision', status: 'wait', reason: 'strategy', explanation: 'Модель не ответила за отведённое время.',
      symbol: undefined, revision: 1,
    });
  });
});

test('a live timeout is not journaled once the decision is no longer current', { timeout: 5000 }, async (t) => {
  for (const constraint of ['pause', 'pause after timeout', 'revision', 'stop', 'cutoff', 'shutdown']) {
    await t.test(constraint, async (t) => {
      const expire = mockLiveDecisionDeadline(t);
      const { start } = await fixture(t);
      const inFlight = deferred(), release = deferred();
      const { runtime, wire } = await start(agentId, { liveDecisions: true, async decide() {
        inFlight.resolve();
        await release.promise;
        return { action: 'open', symbol: 'BTCUSDT', direction: 'long' };
      } }, agentId, { entryWindowMs: 60_000 });
      await sync(runtime);
      runtime.start();
      const pending = runtime.cycle();
      let closing;
      try {
        await runtime.heartbeat();
        await inFlight.promise;
        if (constraint !== 'pause') expire();
        if (constraint.startsWith('pause')) wire.globalPause = { version: 1, paused: true };
        if (constraint === 'revision') wire.context.revision = 2;
        if (constraint === 'stop') wire.stopped = true;
        if (constraint === 'cutoff') wire.wallElapsed = 60_000;
        if (constraint === 'shutdown') closing = runtime.close();
        else await runtime.heartbeat();
      } finally {
        release.resolve();
        await pending;
        await (closing ?? runtime.close());
      }
      assert.deepEqual(wire.events, []);
    });
  }
});

test('a bundled model proposal resolves exchange scope without a second market check', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const checks = [];
  const proposal = { action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', setup: 'continuation', requiredMetrics: ['delta_mp'],
    reason: 'Рост цены подтвердился.' };
  broker.resolveScope = async (target) => { checks.push('mode'); assert.equal(target.direction, 'long'); return { symbol: target.symbol, positionIdx: 1 }; };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
    decide: async () => { wire.time = 6_000; await sync(runtime); return proposal; },
    revalidateDecision(candidate) { checks.push('evidence'); assert.equal(candidate, proposal); return true; } });
  enableRisk(wire);
  wire.selectContext = (query) => {
    const data = structuredClone(wire.context);
    if (query.get('symbol')) data.market.rows[0].metrics.current_price = 9;
    return data;
  };
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(checks, ['evidence', 'mode']);
  assert(!wire.requests.some((route) => route.startsWith('context?')));
  assert.equal(calls[0]?.positionIdx, 1);
  assert.equal(calls[0]?.side, 'Buy');
  assert.equal(calls[0]?.entrySetup, 'continuation');
  assert.equal(wire.events.find((event) => event.kind === 'decision').explanation, 'Рост цены подтвердился.');
});

test('confirmed entry amplitude reaches the broker only for a new position slot', async (t) => {
  const cases = [
    { name: 'flat slot', delta: 0.25, sends: true },
    { name: 'other hedge slot', delta: 1e6, occupied: 'opposite', sends: true },
    { name: 'already occupied at preparation', delta: 0.25, occupied: 'prepared' },
    { name: 'occupied before dispatch', delta: 0.25, occupied: 'dispatch' },
    { name: 'ordinary open cannot bypass the increase policy', occupied: 'dispatch' },
    { name: 'zero amplitude', delta: 0, invalid: true },
    { name: 'above maximum', delta: 1e6 + 1, invalid: true },
    { name: 'non-finite amplitude', delta: Infinity, invalid: true },
    { name: 'unverified string amplitude', delta: '0.25', invalid: true },
  ];
  for (const { name, delta, occupied, sends, invalid } of cases) await t.test(name, async (t) => {
    const { start } = await fixture(t);
    const { broker, account, calls } = brokerFixture();
    const position = { symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', ownerAgentId: agentId,
      size: '1', notionalUsdt: '20', unrealizedPnlUsdt: '0', openedAtMs: baseTime };
    broker.resolveScope = async () => ({ symbol: 'BTCUSDT', positionIdx: 1 });
    broker.snapshot = async ({ scope } = {}) => ({ ...account, positions: scope && occupied === 'prepared' ? [position] : [] });
    broker.submit = async ({ intent, authorize, report }) => {
      const positions = occupied === 'dispatch' ? [position] : occupied === 'opposite' ?
        [{ ...position, positionIdx: 2, side: 'Sell' }] : [];
      authorize({ ...account, positions }, { entryNotionalUsdt: '20' });
      calls.push(intent);
      await report({ status: 'filled' });
    };
    const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
      decide: async () => ({ action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long',
        requiredMetrics: ['delta_mp'], ...(delta !== undefined && { entryPriceDeltaPct: delta }) }),
      revalidateDecision: () => true,
    });
    enableRisk(wire);
    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();
    assert.equal(calls.length, sends ? 1 : 0);
    if (sends) {
      assert.equal(calls[0].entryPriceDeltaPct, delta);
      assert.equal(Object.hasOwn(calls[0], 'entryPriceDeltaPct'), delta !== undefined);
    } else {
      assert.equal(wire.events.at(-1).kind, 'block');
      assert.equal(wire.events.at(-1).reason, invalid ? 'dataStale' : 'limitReached');
    }
  });
});

test('a live block journals the exact failed check tied to its proposal, not an order', async (t) => {
  const cases = [
    { type: 'scope', reason: 'accountUncertain', explanation: 'Bybit не подтвердил нужную сторону позиции.' },
    { type: 'ownership', reason: 'accountUncertain', explanation: 'С действием пересекается позиция или заявка, которой агент не управляет.' },
    { type: 'metric', reason: 'dataStale', explanation: 'К моменту решения модели метрика «Изменение цены» устарела. Возраст 31 с, лимит 30 с.' },
  ];
  for (const { type, reason, explanation } of cases) {
    const { start } = await fixture(t);
    const { broker, calls, account } = brokerFixture();
    broker.resolveScope = async ({ onRejection }) => {
      if (type !== 'scope') return { symbol: 'BTCUSDT', positionIdx: 1 };
      onRejection?.(explanation);
    };
    if (type === 'ownership') broker.snapshot = async ({ scope } = {}) => scope ? {
      ...account, exclusive: false, allowedScopes: [], positions: [{ ...scope, size: '1' }],
    } : account;
    let decisions = 0;
    const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
      async decide() {
        decisions++;
        return { action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'] };
      },
      revalidateDecision(_decision, { onRejection }) {
        if (type !== 'metric') return true;
        onRejection?.(explanation);
        return false;
      },
    });
    enableRisk(wire);
    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();
    assert.equal(decisions, 1);
    assert.deepEqual(calls, []);
    assert.deepEqual(wire.events.map(({ kind, status }) => [kind, status]), [['decision', 'open'], ['block', 'blocked']]);
    const [proposal, block] = wire.events;
    assert.equal(block.decisionId, proposal.id);
    assert.equal(block.reason, reason);
    assert.equal(block.explanation, explanation);
  }
});

test('live freshness checks original decision evidence once, regardless of broker delay', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const proposal = { action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'] };
  let allowed = false;
  let scopeReads = 0;
  let evidenceChecks = 0;
  broker.resolveScope = async () => { scopeReads++; return { symbol: 'BTCUSDT', positionIdx: 1 }; };
  broker.submit = async ({ intent, authorize, report }) => {
    wire.time += 4_000;
    wire.wallElapsed += 4_000;
    authorize();
    calls.push(intent);
    await report({ status: 'rejected', explanation: 'Cozy не отправил заявку. Не прошла проверка размера.' });
  };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
    async decide() { wire.wallElapsed = 10_000; return proposal; },
    revalidateDecision(candidate, { onRejection }) {
      evidenceChecks++;
      assert.equal(candidate, proposal);
      if (!allowed) onRejection('К моменту решения динамике 31 с при лимите 30 с.');
      return allowed;
    },
  });
  enableRisk(wire);
  wire.selectContext = (query) => query.get('symbol') ? context(agentId, 'trade', 'stale', 20_000) : wire.context;
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.equal(scopeReads, 0);
  assert.equal(wire.events.at(-1).explanation, 'К моменту решения динамике 31 с при лимите 30 с.');
  allowed = true;
  await runtime.cycle();
  assert.equal(scopeReads, 1);
  assert.equal(evidenceChecks, 2);
  assert(!wire.requests.some((route) => route.startsWith('context?')));
  assert.equal(calls.length, 1);
  assert.equal(wire.events.at(-1).kind, 'trade');
  assert.equal(wire.events.at(-1).explanation, 'Cozy не отправил заявку. Не прошла проверка размера.');
});

test('F7 refreshes the exact decision inside broker preflight and checks its receipt at dispatch', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const proposal = { action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'] };
  const checks = [];
  broker.resolveScope = async () => ({ symbol: 'BTCUSDT', positionIdx: 1 });
  broker.submit = async ({ intent, authorize, refreshEntry }) => {
    checks.push('preflight');
    assert.equal(await refreshEntry(), true);
    authorize();
    calls.push(intent);
  };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
    decide: async () => proposal,
    async refreshF7Entry(candidate) { assert.equal(candidate, proposal); checks.push('refresh'); return true; },
    revalidateDecision(candidate, { atDispatch }) {
      assert.equal(candidate, proposal);
      if (atDispatch) checks.push('dispatch');
      return true;
    },
  });
  enableRisk(wire);
  wire.context.config.customIndicators = [{ workspaceId: otherAgentId, indicatorId: 'my-pine' }];
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(checks, ['preflight', 'refresh', 'dispatch']);
  assert.equal(calls.length, 1);
});

test('a live Pine entry verifies its original indicator data again before sending an order', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const proposal = { action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long', requiredMetrics: ['delta_mp'] };
  let samePineEvidence = true;
  broker.resolveScope = async () => ({ symbol: 'BTCUSDT', positionIdx: 1 });
  broker.submit = async ({ intent, authorize }) => {
    samePineEvidence = false;
    authorize();
    calls.push(intent);
  };
  const { runtime, wire } = await start(agentId, { enforceRisk: true, liveDecisions: true, broker,
    decide: async () => proposal,
    revalidateDecision(candidate, { onRejection }) {
      assert.equal(candidate, proposal);
      if (!samePineEvidence) onRejection('Свеча кастомного индикатора изменилась.');
      return samePineEvidence;
    },
  });
  enableRisk(wire);
  wire.context.config.customIndicators = [{ workspaceId: otherAgentId, indicatorId: 'my-pine' }];
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(calls, []);
  const block = wire.events.at(-1);
  assert.equal(block.kind, 'block');
  assert.equal(block.reason, 'dataStale');
  assert.equal(block.explanation, 'Свеча кастомного индикатора изменилась.');
});

test('two agents send isolated journals and only the trade agent submits', async (t) => {
  const { start } = await fixture(t, [[agentId, 'trade'], [otherAgentId, 'observe']]);
  const first = brokerFixture();
  const other = brokerFixture();
  const trader = await start(agentId, { decide: async () => openDecision, broker: first.broker });
  const observer = await start(otherAgentId, { decide: async () => openDecision, broker: other.broker });
  await Promise.all([sync(trader.runtime), sync(observer.runtime)]);
  await Promise.all([trader.runtime.cycle(), observer.runtime.cycle()]);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].notionalUsdt, 20);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(trader.wire.events.map(({ status }) => status), ['open', 'accepted', 'filled']);
  assert.deepEqual(observer.wire.events.map(({ status }) => status), ['open']);
  assert.equal(trader.wire.events[2].decisionId, trader.wire.events[0].id);
});

test('a trade decision is verified against the exact selected exchange scope', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  account.exclusive = false;
  const scopes = [];
  broker.snapshot = async ({ scope }) => {
    scopes.push(scope);
    return { ...account, allowedScopes: scope ? [scope] : [] };
  };
  const { runtime } = await start(agentId, { decide: async () => openDecision, broker });
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(scopes, [undefined, { symbol: 'BTCUSDT', positionIdx: 0 }]);
  assert.equal(calls.length, 1);
});

test('fresh market-wide data cannot substitute for stale symbol data but zero is usable', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const { runtime, wire } = await start(agentId, { decide: async () => openDecision, broker });
  wire.context = context(agentId, 'trade', 'stale');
  await sync(runtime);
  await runtime.cycle();
  assert.equal(wire.events.at(-1).reason, 'dataStale');
  assert.deepEqual(calls, []);
  wire.context = context(agentId);
  await runtime.cycle();
  assert.equal(calls.length, 1);
});

test('named trade decisions use freshness from their own screener and reject ambiguous or unknown scope', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const seen = [];
  let decision = { ...openDecision, screener: 'Risk & exit' };
  const { runtime, wire } = await start(agentId, {
    decide: async ({ freshRows, freshMarkets }) => { seen.push({ freshRows, freshMarkets }); return decision; }, broker,
  });
  wire.context = multiScreenerContext(context(agentId), context(agentId, 'trade', 'stale'));
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(seen[0], {
    freshRows: [{ symbol: 'BTCUSDT', metrics: { current_price: 10, delta_mp: 0 } }],
    freshMarkets: [
      { name: 'Основной', rows: [{ symbol: 'BTCUSDT', metrics: { current_price: 10, delta_mp: 0 } }] },
      { name: 'Risk & exit', rows: [{ symbol: 'BTCUSDT', metrics: { current_price: 10 } }] },
    ],
  });
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'dataStale');

  wire.context = multiScreenerContext(context(agentId, 'trade', 'stale'), context(agentId));
  decision = openDecision;
  await runtime.cycle();
  decision = { ...openDecision, screener: 'Not configured' };
  await runtime.cycle();
  assert.deepEqual(calls, []);
  decision = { ...openDecision, screener: 'risk & exit' };
  await runtime.cycle();
  assert.equal(calls.length, 1);
});

test('a named symbol lookup never substitutes data fetched from another screener', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  const requested = [];
  let fetchFrom = 'Основной';
  account.positions = [{ symbol: 'ETHUSDT', positionIdx: 2, ownerAgentId: agentId, size: '0.1' }];
  const { runtime, wire } = await start(agentId, {
    broker,
    decide: async ({ marketForSymbol }) => {
      const row = await marketForSymbol('ETHUSDT', fetchFrom);
      assert.equal(row?.metrics.delta_mp, 0);
      return { action: 'reduce', symbol: 'ETHUSDT', positionIdx: 2, screener: 'Risk & exit', requiredMetrics: ['delta_mp'] };
    },
  });
  wire.context = multiScreenerContext(context(agentId), context(agentId));
  wire.selectContext = (params) => {
    if (!params.has('symbol')) return wire.context;
    requested.push(Object.fromEntries(params));
    const source = wire.context.markets.find(({ name }) => name === params.get('screener'));
    const market = { ...source.market, rows: source.market.rows.map((row) => ({ ...row, symbol: 'ETHUSDT' })) };
    return { ...wire.context, market, markets: [{ name: source.name, market }] };
  };
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'dataStale');
  fetchFrom = 'Risk & exit';
  await runtime.cycle();
  assert.deepEqual(requested, [
    { symbol: 'ETHUSDT', screener: 'Основной' },
    { symbol: 'ETHUSDT', screener: 'Risk & exit' },
  ]);
  assert.deepEqual(calls, [{ action: 'reduce', symbol: 'ETHUSDT', positionIdx: 2, reduceOnly: true }]);
});

test('an expired response cannot establish an entry lease', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const { runtime, wire } = await start(agentId, { decide: async () => openDecision, broker });
  await runtime.heartbeat();
  wire.leaseMs = 4_000;
  wire.delayHeartbeatMs = 4_000;
  await runtime.heartbeat();
  await runtime.poll();
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'entryPaused');
});

test('the next scheduled decision is skipped during analysis and a fresh pause blocks its late entry', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const entered = deferred();
  const release = deferred();
  let decisions = 0;
  const { runtime, wire } = await start(agentId, {
    broker,
    decide: async () => {
      decisions++;
      entered.resolve();
      await release.promise;
      return openDecision;
    },
  });
  await sync(runtime);
  const cycle = runtime.cycle();
  await entered.promise;
  wire.time = 10_000;
  await runtime.cycle();
  assert.equal(decisions, 1);
  wire.enabled = false;
  wire.version++;
  await runtime.heartbeat();
  await runtime.poll();
  release.resolve();
  await cycle;
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'entryPaused');
});

test('preview forces observe even when the server fixture supplies trade and uses no broker', async (t) => {
  const { start } = await fixture(t);
  const { runtime, wire } = await start(agentId, {
    decide: async ({ purpose, context: selected, account, freshMarkets }) => {
      assert.equal(purpose, 'preview');
      assert.equal(selected.config.mode, 'observe');
      assert.equal(account, undefined);
      assert.deepEqual(freshMarkets.map(({ name }) => name), ['Основной', 'Risk & exit']);
      assert.equal(freshMarkets[1].rows[0].metrics.delta_mp, undefined);
      return { ...openDecision, reason: 'Fixture matched' };
    },
    broker: { environment: 'testnet', snapshot() { assert.fail('broker called during preview'); } },
  });
  wire.context = multiScreenerContext(context(agentId), context(agentId, 'trade', 'stale'));
  wire.operations.push({ id: operationId, type: 'preview', status: 'pending', revision: 1 });
  await runtime.heartbeat();
  await runtime.poll();
  await runtime.processOperations();
  assert.deepEqual(wire.results.map(({ status }) => status), ['acknowledged', 'completed']);
  assert.deepEqual(wire.results.at(-1).result.decision, { action: 'open', symbol: 'BTCUSDT', reason: 'Fixture matched' });
});

test('preview rejects a cancellation with a server-supported operation result', async (t) => {
  const { start } = await fixture(t);
  const { runtime, wire } = await start(agentId, {
    decide: () => ({ action: 'cancel', symbol: 'BTCUSDT', positionIdx: 0, orderId: 'limit-entry' }),
  });
  wire.operations.push({ id: operationId, type: 'preview', status: 'pending', revision: 1 });
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(wire.results.map(({ status }) => status), ['acknowledged', 'failed']);
  assert.equal(wire.results.at(-1)?.result.decision, undefined);
});

test('owner cancellation works without trade permission and never repeats an interrupted intervention', async (t) => {
  const { start } = await fixture(t);
  const first = brokerFixture();
  const order = { ownerAgentId: agentId, symbol: 'BTCUSDT', open: true, intent: 'entry', reduceOnly: false };
  first.account.orders = [
    { ...order, orderId: 'working-entry' },
    { ...order, orderId: 'somebody-elses-entry', ownerAgentId: otherAgentId },
    { ...order, orderId: 'protective', intent: 'protection', reduceOnly: true },
  ];
  const adapter = { decide: async () => ({ action: 'wait' }), broker: first.broker };
  const original = await start(agentId, adapter);
  const interruptedId = '00000000-0000-0000-0000-000000000004';
  original.wire.operations.push({ id: operationId, type: 'cancelEntries', status: 'pending', revision: 1 });
  const interrupted = { id: interruptedId, type: 'cancelEntries', status: 'acknowledged', revision: 1 };
  await original.store.save(interruptedId, { phase: 'started' });
  await original.store.close();
  const { runtime, wire } = await start(agentId, adapter);
  wire.tradeAllowed = false;
  wire.operations.push(interrupted);
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(first.calls, ['working-entry']);
  assert.deepEqual(wire.results[1].result.orders, [{ symbol: 'BTCUSDT', orderId: 'working-entry', status: 'cancelled', filledQuantity: '0.25' }]);
  assert.equal(wire.results.at(-1).status, 'uncertain');
  await runtime.poll();
  await runtime.processOperations();
  assert.deepEqual(first.calls, ['working-entry']);
});

test('a manual position blocks actions for its side even while entries are enabled', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const { runtime, wire } = await start(agentId, { decide: async () => openDecision, broker });
  wire.manualScopes = [{ symbol: 'BTCUSDT', positionIdx: 0 }];
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(calls, []);
});


test('an acknowledgement replay that returns a final server result never starts a cancellation', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  account.orders = [{ ownerAgentId: agentId, symbol: 'BTCUSDT', orderId: 'working-entry', open: true, intent: 'entry', reduceOnly: false }];
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait' }), broker });
  wire.confirmationStatus = 'completed';
  wire.operations.push({ id: operationId, type: 'cancelEntries', status: 'pending', revision: 1 });
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(calls, []);
  assert.equal(wire.results.length, 1);
});

test('the broker checks the lease again after preparing the exchange request', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const prepared = deferred();
  const resume = deferred();
  broker.submit = async ({ authorize, intent }) => {
    prepared.resolve();
    await resume.promise;
    authorize();
    calls.push(intent);
  };
  const { runtime, wire } = await start(agentId, { decide: async () => openDecision, broker });
  wire.leaseMs = 1_000;
  await sync(runtime);
  const pending = runtime.cycle();
  await prepared.promise;
  wire.time = 1_000;
  resume.resolve();
  await pending;
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'entryPaused');
});

test('stop persists across runtime restarts until a later enable command', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  broker.stop = async () => ({ status: 'completed' });
  const adapter = { decide: async () => openDecision, broker };
  const original = await start(agentId, adapter);
  original.wire.enabled = false;
  original.wire.version++;
  original.wire.operations.push({ id: operationId, type: 'stop', status: 'pending', revision: 1 });
  await sync(original.runtime);
  await original.runtime.processOperations();
  await original.store.close();
  const { runtime, wire } = await start(agentId, adapter);
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(wire.events, []);
  assert.equal(wire.results.at(-1).status, 'completed');
  wire.enabled = true;
  wire.version++;
  await sync(runtime);
  await runtime.cycle();
  assert.equal(calls.length, 1);
});

test('a paused agent can still reduce its own position outside the screener', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions = [{ symbol: 'ETHUSDT', positionIdx: 2, ownerAgentId: agentId, size: '0.1' }];
  const { runtime, wire } = await start(agentId, {
    decide: async () => ({ action: 'reduce', symbol: 'ETHUSDT', positionIdx: 2 }), broker,
  });
  wire.enabled = false;
  wire.globalPause = { version: 1, paused: true };
  await sync(runtime);
  const firstRequest = wire.requests.length;
  await runtime.cycle();
  assert.deepEqual(calls, [{ action: 'reduce', symbol: 'ETHUSDT', positionIdx: 2, reduceOnly: true }]);
  assert.deepEqual(wire.requests.slice(firstRequest), ['context', 'journal', 'journal', 'journal']);
});

test('an entry lease alone does not permit the strategy to enter', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const entryPermissions = [];
  const { runtime, wire } = await start(agentId, {
    decide: async ({ entriesAllowed }) => {
      entryPermissions.push(entriesAllowed);
      return openDecision;
    },
    broker,
  });
  wire.tradeAllowed = false;
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(entryPermissions, [false]);
  assert.deepEqual(calls, []);
});

for (const action of ['open', 'reduce', 'close']) {
  test(`revocation during broker preparation blocks an automated ${action}`, async (t) => {
    const { start } = await fixture(t);
    const { broker, account, calls } = brokerFixture();
    account.positions = action === 'open' ? [] : [{ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '0.1', notionalUsdt: 10 }];
    const prepared = deferred();
    const resume = deferred();
    const { runtime, wire } = await start(agentId, { decide: async () => ({ ...openDecision, action }), broker });
    broker.submit = async ({ authorize, intent }) => {
      prepared.resolve(true);
      await resume.promise;
      authorize(account);
      calls.push(intent);
    };
    await sync(runtime);
    const pending = runtime.cycle();
    assert.equal(await Promise.race([prepared.promise, pending]), true);
    try {
      wire.tradeAllowed = false;
      await runtime.heartbeat();
    } finally {
      resume.resolve();
    }
    await pending;
    assert.deepEqual(calls, []);
    assert.equal(wire.events.at(-1).reason, 'tradeNotAuthorized');
  });
}

for (const [label, override] of [
  ['omitted', { tradeAuthorization: undefined }],
  ['null', { tradeAuthorization: null }],
  ['malformed duration', { tradeAuthorization: { durationMs: '15000', expiresAt: new Date(baseTime + 15_000).toISOString() } }],
  ['overlong duration', { tradeAuthorization: { durationMs: 15_001, expiresAt: new Date(baseTime + 15_001).toISOString() } }],
  ['malformed expiry', { tradeAuthorization: { durationMs: 15_000, expiresAt: 'tomorrow' } }],
  ['non-ISO expiry', { tradeAuthorization: { durationMs: 15_000, expiresAt: '2026-11-30 09:00:15 GMT' } }],
  ['already expired', { tradeAuthorization: { durationMs: 15_000, expiresAt: new Date(baseTime).toISOString() } }],
  ['invalid server time', { serverTime: 'yesterday' }],
  ['wrong acknowledgement', { acknowledgement: { commandVersion: 0, globalPauseVersion: 0, revision: 1 } }],
]) {
  test(`an automated close is blocked when heartbeat authorization is ${label}`, async (t) => {
    const { start } = await fixture(t);
    const { broker, account, calls } = brokerFixture();
    account.positions = [{ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '0.1' }];
    const { runtime, wire } = await start(agentId, {
      decide: async () => ({ action: 'close', symbol: 'BTCUSDT', positionIdx: 0 }), broker,
    });
    await sync(runtime);
    wire.overrideHeartbeat = (heartbeat) => ({ ...heartbeat, ...override });
    await runtime.heartbeat();
    await runtime.cycle();
    assert.deepEqual(calls, []);
    assert.equal(wire.events.at(-1).reason, 'tradeNotAuthorized');
  });
}

test('a trade permission expires from the monotonic start of a slow heartbeat', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions = [{ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '0.1' }];
  const { runtime, wire } = await start(agentId, {
    decide: async () => ({ action: 'reduce', symbol: 'BTCUSDT', positionIdx: 0 }), broker,
  });
  await runtime.heartbeat();
  wire.tradeAuthorizationMs = 1_000;
  wire.delayHeartbeatMs = 1_000;
  await runtime.heartbeat();
  await runtime.poll();
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'tradeNotAuthorized');
});

test('expired trade permission is checked again after broker preparation', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions = [{ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '0.1' }];
  const { runtime, wire } = await start(agentId, {
    decide: async () => ({ action: 'close', symbol: 'BTCUSDT', positionIdx: 0 }), broker,
  });
  wire.tradeAuthorizationMs = 1_000;
  broker.submit = async ({ authorize, intent }) => {
    wire.time = 1_000;
    authorize(account);
    calls.push(intent);
  };
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'tradeNotAuthorized');
});

test('a heartbeat error invalidates the previously valid trade permission', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions = [{ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '0.1' }];
  const { runtime, wire } = await start(agentId, {
    decide: async () => ({ action: 'close', symbol: 'BTCUSDT', positionIdx: 0 }), broker,
  });
  await sync(runtime);
  wire.failHeartbeat = true;
  await runtime.heartbeat();
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'tradeNotAuthorized');
});

test('a new revision needs its own acknowledgement without needing new owner approval', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions = [{ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '0.1' }];
  const { runtime, wire } = await start(agentId, {
    decide: async () => ({ action: 'close', symbol: 'BTCUSDT', positionIdx: 0 }), broker,
  });
  await sync(runtime);
  wire.context.revision = 2;
  wire.overrideHeartbeat = (heartbeat) => ({
    ...heartbeat,
    acknowledgement: { commandVersion: 1, globalPauseVersion: 0, revision: 2 },
    tradeAuthorization: { durationMs: 15_000, expiresAt: new Date(baseTime + 15_000).toISOString() },
  });
  await runtime.heartbeat();
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'tradeNotAuthorized');

  wire.overrideHeartbeat = undefined;
  await runtime.heartbeat();
  await runtime.cycle();
  assert.deepEqual(calls, [], 'an acknowledgement alone does not refresh operations from the old revision');

  await runtime.poll();
  await runtime.cycle();
  assert.deepEqual(calls, [{ action: 'close', symbol: 'BTCUSDT', positionIdx: 0, reduceOnly: true }]);
  assert.equal(wire.events.at(-1).revision, 2);
});

test('an in-flight decision remains fenced once a new revision is observed', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.positions = [{ symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: agentId, size: '0.1' }];
  const { runtime, wire } = await start(agentId, {
    decide: async () => ({ action: 'close', symbol: 'BTCUSDT', positionIdx: 0 }), broker,
  });
  const prepared = deferred();
  const resume = deferred();
  broker.submit = async ({ authorize, intent }) => {
    prepared.resolve(true);
    await resume.promise;
    authorize(account);
    calls.push(intent);
  };
  await sync(runtime);
  const pending = runtime.cycle();
  assert.equal(await Promise.race([prepared.promise, pending]), true);
  try {
    wire.context.revision = 2;
    await runtime.heartbeat();
    await runtime.heartbeat();
  } finally {
    resume.resolve();
  }
  await pending;
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'entryPaused');
});

test('owned pending entries count toward the notional limit and absent ownership blocks entry', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  const { runtime, wire } = await start(agentId, { decide: async () => openDecision, broker });
  account.orders = [{ ownerAgentId: agentId, symbol: 'ETHUSDT', positionIdx: 0, open: true, intent: 'entry', reduceOnly: false, remainingNotionalUsdt: 41 }];
  await sync(runtime);
  await runtime.cycle();
  assert.equal(wire.events.at(-1).reason, 'limitReached');
  account.orders[0].remainingNotionalUsdt = 40;
  account.exclusive = false;
  await runtime.cycle();
  assert.equal(wire.events.at(-1).reason, 'accountUncertain');
  account.allowedScopes = [{ symbol: 'BTCUSDT', positionIdx: 0 }];
  await runtime.cycle();
  assert.equal(calls.length, 1);
});

test('whole-account exposure includes pending manual entries in another symbol', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  const { runtime, wire } = await start(agentId, { decide: async () => openDecision, broker });
  account.orders = [{ symbol: 'ETHUSDT', positionIdx: 0, open: true, intent: 'entry', reduceOnly: false, remainingNotionalUsdt: 41 }];
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'limitReached');

  account.orders[0].remainingNotionalUsdt = 40;
  await runtime.cycle();
  assert.equal(calls.length, 1);
});

test('a live close for a long cannot close a short that replaced it in the same one-way slot', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  const long = { ownerAgentId: agentId, symbol: 'BTCUSDT', positionIdx: 0, side: 'Buy', size: '1',
    notionalUsdt: 10, openedAtMs: baseTime - 1000, unrealizedPnlUsdt: '0' };
  account.positions = [long];
  broker.snapshot = async ({ scope } = {}) => ({ ...account, positions: scope ? [{ ...long, side: 'Sell' }] : [long] });
  const { runtime, wire } = await start(agentId, {
    enforceRisk: true, liveDecisions: true, broker, revalidateDecision: () => true,
    decide: async () => ({ action: 'close', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long' }),
  });
  enableRisk(wire);
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();

  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'accountUncertain');
  assert.match(wire.events.at(-1).explanation, /позиция.*для закрытия.*не подтверждается/iu);
});

test('final authorization charges the rounded order against the hard total limit', async (t) => {
  for (const live of [true, false]) {
    const { start } = await fixture(t);
    const { broker, calls, account } = brokerFixture();
    broker.resolveScope = async ({ symbol }) => ({ symbol, positionIdx: 0 });
    const { runtime, wire } = await start(agentId, live ? {
      enforceRisk: true, liveDecisions: true, broker, revalidateDecision: () => true,
      decide: async () => ({ action: 'open', symbol: 'BTCUSDT', screener: 'Скринер', direction: 'long' }),
    } : { broker, decide: async () => openDecision });
    let orderAmount = '44.25';
    broker.submit = async ({ authorize, config, intent, report }) => {
      assert.equal(intent.notionalUsdt, 20);
      authorize(account, { entryNotionalUsdt: orderAmount });
      calls.push(config.limits.maxTotalNotionalUsdt);
      await report({ status: 'accepted', orderLinkId: 'agent-order' });
    };
    enableRisk(wire);
    wire.context.config.limits.maxTotalNotionalUsdt = 20;
    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();
    assert.deepEqual(calls, []);
    assert.equal(wire.events.at(-1).reason, 'limitReached');
    assert.match(wire.events.at(-1).explanation, /44,25.*20/u);

    wire.context.config.limits.maxTotalNotionalUsdt = 60;
    wire.context.revision++;
    account.positions = [{ ownerAgentId: agentId, symbol: 'ETHUSDT', positionIdx: 0, size: '1', notionalUsdt: 12,
      unrealizedPnlUsdt: '0', openedAtMs: baseTime - 1000 }];
    account.orders = [{ ownerAgentId: agentId, symbol: 'ETHUSDT', positionIdx: 0, open: true, intent: 'entry', reduceOnly: false,
      remainingNotionalUsdt: '4' }];
    await sync(runtime);
    await runtime.superviseRisk();
    await runtime.cycle();
    assert.deepEqual(calls, []);
    assert.equal(wire.events.at(-1).reason, 'limitReached');
    assert.match(wire.events.at(-1).explanation, /44,25.*16.*60/u);

    account.orders[0].remainingNotionalUsdt = '3.75';
    orderAmount = '44.250000000000000001';
    await runtime.superviseRisk();
    await runtime.cycle();
    assert.deepEqual(calls, []);
    assert.equal(wire.events.at(-1).reason, 'limitReached');

    orderAmount = '44.25';
    await runtime.superviseRisk();
    await runtime.cycle();
    assert.deepEqual(calls, [60]);
  }
});

test('position count includes distinct pending scopes and rejects unknown notional', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls, account } = brokerFixture();
  const { runtime, wire } = await start(agentId, { decide: async () => openDecision, broker });
  account.positions = [{ ownerAgentId: agentId, symbol: 'ETHUSDT', positionIdx: 0, size: '0.2', notionalUsdt: 1 }];
  account.orders = [{ ownerAgentId: agentId, symbol: 'SOLUSDT', positionIdx: 0, open: true, intent: 'entry', reduceOnly: false }];
  await sync(runtime);
  await runtime.cycle();
  assert.equal(wire.events.at(-1).reason, 'accountUncertain');
  account.orders[0].remainingNotionalUsdt = 1;
  await runtime.cycle();
  assert.equal(wire.events.at(-1).reason, 'limitReached');
  account.orders[0].symbol = 'ETHUSDT';
  await runtime.cycle();
  assert.equal(calls.length, 1);
});

test('takeover and handback pass the exact hedge side to the broker', async (t) => {
  const { start } = await fixture(t);
  const { broker } = brokerFixture();
  const scope = { symbol: 'BTCUSDT', positionIdx: 2 };
  const calls = [];
  broker.takeover = async ({ operationId, scope, authorize }) => {
    authorize();
    calls.push({ operationId, scope });
    return { status: 'completed', orders: [{ symbol: 'BTCUSDT', status: 'open', orderId: 'protective' }] };
  };
  broker.handback = async ({ operationId, scope, authorize }) => {
    authorize();
    calls.push({ operationId, scope });
    return { status: 'completed', positions: [{ ...scope, size: '0.2' }] };
  };
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait' }), broker });
  const handbackId = '00000000-0000-0000-0000-000000000005';
  wire.operations.push({ id: operationId, type: 'takeover', status: 'pending', scope, revision: 1 });
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(wire.results.at(-1).result.orders, [{ symbol: 'BTCUSDT', status: 'open', orderId: 'protective' }]);
  wire.manualScopes = [scope];
  wire.operations.push({ id: handbackId, type: 'handback', status: 'pending', scope, revision: 1 });
  await runtime.poll();
  await runtime.processOperations();
  assert.deepEqual(wire.results.at(-1).result.positions, [{ ...scope, size: '0.2' }]);
  assert.deepEqual(calls, [{ operationId, scope }, { operationId: handbackId, scope }]);
});

test('an uncertain exchange cancellation resolves by read-only reconciliation without repeating it', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.orders = [{ ownerAgentId: agentId, symbol: 'BTCUSDT', orderId: 'working-entry', open: true, intent: 'entry', reduceOnly: false }];
  broker.cancelEntry = async ({ order, authorize }) => {
    authorize();
    calls.push(order.orderId);
    throw new Error('Response lost');
  };
  broker.reconcileOperation = async ({ operation, previousResult }) => {
    assert.equal(operation.id, operationId);
    assert.equal(previousResult.orders[0].status, 'uncertain');
    return { status: 'completed', orders: [{ symbol: 'BTCUSDT', orderId: 'working-entry', status: 'cancelled', filledQuantity: '0' }] };
  };
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait' }), broker });
  wire.operations.push({ id: operationId, type: 'cancelEntries', status: 'pending', revision: 1 });
  await sync(runtime);
  await runtime.processOperations();
  assert.equal(wire.results.at(-1).status, 'uncertain');
  await runtime.poll();
  await runtime.processOperations();
  assert.equal(wire.results.at(-1).status, 'completed');
  assert.deepEqual(calls, ['working-entry']);
});

test('a fresh lease does not revive per-symbol inputs that expired during analysis', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const entered = deferred();
  const release = deferred();
  const { runtime, wire } = await start(agentId, {
    broker,
    decide: async () => {
      entered.resolve();
      await release.promise;
      return openDecision;
    },
  });
  wire.context = context(agentId, 'trade', 'fresh', 100);
  await sync(runtime);
  const decision = runtime.cycle();
  await entered.promise;
  wire.time = 5_000;
  await runtime.heartbeat();
  await runtime.poll();
  release.resolve();
  await decision;
  assert.deepEqual(calls, []);
  assert.equal(wire.events.at(-1).reason, 'dataStale');
});

test('a handback without a confirmed broker result remains uncertain', async (t) => {
  const { start } = await fixture(t);
  const { broker } = brokerFixture();
  broker.handback = async () => undefined;
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait' }), broker });
  const scope = { symbol: 'BTCUSDT', positionIdx: 1 };
  wire.manualScopes = [scope];
  wire.operations.push({ id: operationId, type: 'handback', status: 'pending', scope, revision: 1 });
  await sync(runtime);
  await runtime.processOperations();
  assert.equal(wire.results.at(-1).status, 'uncertain');
});

test('shutdown holds the runtime lock until its in-flight decision finishes and fences submissions', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const entered = deferred();
  const release = deferred();
  const { runtime, wire, store } = await start(agentId, {
    broker,
    decide: async () => {
      entered.resolve();
      await release.promise;
      return openDecision;
    },
  });
  await sync(runtime);
  const decision = runtime.cycle();
  await entered.promise;
  let closed = false;
  const shutdown = runtime.close().then(() => { closed = true; });
  try {
    await new Promise((finish) => setTimeout(finish, 50));
    assert.equal(closed, false);
    await store.save(operationId, { phase: 'accepting' });
  } finally {
    release.resolve();
    await Promise.all([shutdown, decision]);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(wire.events.map(({ status }) => status), ['open', 'blocked']);
  await assert.rejects(store.save(operationId, { phase: 'started' }), /state is closed/);
});


test('interventions use the pinned configuration with no active market context', async (t) => {
  const { start } = await fixture(t);
  const { broker } = brokerFixture();
  const reached = [];
  broker.takeover = async ({ config, authorize }) => {
    authorize();
    reached.push(config.strategy);
    return { status: 'completed' };
  };
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait' }), broker });
  wire.failActiveContext = true;
  wire.operationConfig = { ...wire.context.config, strategy: 'Pinned revision' };
  wire.operations.push({ id: operationId, type: 'takeover', status: 'pending', revision: 4, scope: { symbol: 'BTCUSDT', positionIdx: 1 } });
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(reached, ['Pinned revision']);
  assert.equal(wire.results.at(-1).status, 'completed');
});

test('an acknowledged preview interrupted in the same run can safely render again', async (t) => {
  const { start } = await fixture(t);
  const adapter = { decide: async () => ({ action: 'wait', reason: 'Replayed safely' }) };
  const interrupted = await start(agentId, adapter);
  await interrupted.runtime.heartbeat();
  interrupted.wire.operations.push({ id: operationId, type: 'preview', status: 'acknowledged', revision: 1 });
  await interrupted.store.save(operationId, { phase: 'started' });
  await interrupted.runtime.close();
  const { runtime, wire, store } = await start(agentId, adapter);
  assert.equal(store.runId, interrupted.store.runId);
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(wire.results.map(({ status }) => status), ['completed']);
  assert.equal(wire.results.at(-1).result.decision.reason, 'Replayed safely');
});

test('an uncertain preview replays on a newly bound run without old local state', async (t) => {
  const { start } = await fixture(t);
  const adapter = { decide: async () => ({ action: 'wait', reason: 'Rendered by replacement' }) };
  const interrupted = await start(agentId, adapter);
  await interrupted.runtime.heartbeat();
  interrupted.wire.operations.push({ id: operationId, type: 'preview', status: 'uncertain', revision: 1 });
  await interrupted.runtime.close();
  interrupted.wire.runId = undefined;
  const { runtime, wire, store } = await start(agentId, adapter, 'new-run');
  assert.notEqual(store.runId, interrupted.store.runId);
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(wire.results.map(({ status }) => status), ['completed']);
  assert.equal(wire.results.at(-1).result.decision.reason, 'Rendered by replacement');
});

test('a transfer remains uncertain once a broker step may have applied before authorization expires', async (t) => {
  const { start } = await fixture(t);
  const { broker } = brokerFixture();
  const brokerSteps = [];
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait' }), broker });
  broker.takeover = async ({ authorize }) => {
    authorize();
    brokerSteps.push('first write');
    wire.time = 5_000;
    authorize();
    brokerSteps.push('second write');
    return { status: 'completed' };
  };
  wire.operations.push({ id: operationId, type: 'takeover', status: 'pending', revision: 1, scope: { symbol: 'BTCUSDT', positionIdx: 1 } });
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(brokerSteps, ['first write']);
  assert.equal(wire.results.at(-1).status, 'uncertain');
});

test('reconciliation cannot release a scope using a broker in the wrong environment', async (t) => {
  const { start } = await fixture(t);
  const { broker } = brokerFixture();
  const reconciled = [];
  broker.environment = 'mainnet';
  broker.reconcileOperation = async ({ config }) => {
    reconciled.push(config?.strategy);
    return { status: 'completed' };
  };
  const { runtime, wire } = await start(agentId, { decide: async () => ({ action: 'wait' }), broker });
  wire.failActiveContext = true;
  wire.operationConfig = { ...wire.context.config, strategy: 'Pinned for reconciliation' };
  wire.operations.push({ id: operationId, type: 'takeover', status: 'uncertain', revision: 1, scope: { symbol: 'BTCUSDT', positionIdx: 1 } });
  await sync(runtime);
  await runtime.processOperations();
  assert.deepEqual(reconciled, []);
  assert.deepEqual(wire.results, []);
  broker.environment = 'testnet';
  await runtime.poll();
  await runtime.processOperations();
  assert.deepEqual(reconciled, ['Pinned for reconciliation']);
  assert.equal(wire.results.at(-1).status, 'completed');
});


test('a replacement run with a fresh directory honors persisted stop until explicitly enabled', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const adapter = { decide: async () => openDecision, broker };
  const original = await start(agentId, adapter);
  original.wire.enabled = false;
  original.wire.stopped = true;
  original.wire.version++;
  original.wire.operations.push({ id: operationId, type: 'stop', status: 'pending', revision: 1 });
  await sync(original.runtime);
  await original.runtime.processOperations();
  await original.runtime.close();
  original.wire.runId = undefined;
  original.wire.version++;
  const { runtime, wire, store } = await start(agentId, adapter, 'replacement');
  assert.notEqual(store.runId, original.store.runId);
  await sync(runtime);
  await runtime.cycle();
  assert.deepEqual(wire.events, []);
  assert.deepEqual(calls, []);
  wire.enabled = true;
  wire.stopped = false;
  wire.version++;
  await sync(runtime);
  await runtime.cycle();
  assert.equal(calls.length, 1);
});

test('prepared F7 receives all pages of each named scope and avoids partial fallback when a page fails', async (t) => {
  const { start } = await fixture(t);
  const { broker, calls } = brokerFixture();
  const snapshots = [];
  const { runtime, wire } = await start(agentId, {
    enforceRisk: true, liveDecisions: true, fullScreener: true, strategyScreeners: true, accountRuleExits: true, broker,
    async decide({ context, entriesAllowed }) {
      snapshots.push({ entriesAllowed, lengths: context.markets?.map(({ market }) => market.rows.length) });
      return { action: 'wait' };
    },
  });
  enableRisk(wire);
  wire.context = multiScreenerContext(wire.context, wire.context);
  let broken = false;
  wire.selectContext = (query) => {
    const offset = Number(query.get('offset'));
    const limit = Number(query.get('limit')) || 20;
    const name = query.get('screener');
    const total = name === 'Основной' ? 101 : 121;
    const market = { ...wire.context.market, schemaVersion: 1, snapshotId: 'generation',
      snapshotStatus: broken && offset > 0 ? 'stale' : 'fresh',
      rows: Array.from({ length: Math.min(limit, total - offset) }, (_, index) =>
        ({ ...wire.context.market.rows[0], symbol: `X${index + offset}USDT` })),
      page: { offset, limit, total, nextOffset: offset + limit < total ? offset + limit : null } };
    return { ...wire.context, market, markets: [{ name, market }] };
  };
  await sync(runtime);
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(snapshots, [{ entriesAllowed: true, lengths: [101, 121] }]);
  assert.equal(wire.requests.filter((route) => route.startsWith('context?offset=100&limit=100&screener=')).length, 2);
  broken = true;
  wire.time = wire.wallElapsed = 1_000;
  await runtime.superviseRisk();
  await runtime.cycle();
  assert.deepEqual(snapshots.at(-1), { entriesAllowed: false, lengths: undefined });
  assert.deepEqual(calls, []);
});

test('increases keep their slot but revalidate position, budget, signals and authority up to dispatch', async (t) => {
  for (const change of ['none', 'missing', 'changedSize', 'changedTime', 'wrongRevision', 'paused', 'wrongSide', 'cooldown',
    'exhausted', 'oversize', 'budget', 'noAmount', 'working', 'manual', 'risk', 'wrongSlot', 'unconfirmed']) {
    await t.test(change, async (t) => {
      const { start } = await fixture(t);
      const { broker, account, calls } = brokerFixture();
      const long = { symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', ownerAgentId: agentId, size: '2', entryPrice: '10',
        markPrice: '10', notionalUsdt: '20', unrealizedPnlUsdt: '0', openedAtMs: baseTime - 3000,
        scaleIn: { revision: 1, adds: 1, firstEntryPrice: '10', lastFillAtMs: baseTime - 2000 } };
      account.positions = [long];
      const fresh = structuredClone(account);
      const current = fresh.positions[0];
      if (change === 'changedTime') current.openedAtMs++;
      if (change === 'changedSize') current.size = '1';
      if (change === 'missing') delete current.scaleIn;
      if (change === 'wrongRevision') current.scaleIn.revision = 2;
      if (change === 'cooldown') current.scaleIn.lastFillAtMs = baseTime - 999;
      if (change === 'exhausted') current.scaleIn.adds = 2;
      if (change === 'wrongSide') current.side = 'Sell';
      if (change === 'budget') current.notionalUsdt = '54.000000000000000001';
      if (change === 'risk') current.unrealizedPnlUsdt = '-2';
      if (change === 'working') fresh.orders.push({ ...restingEntry, positionIdx: 1 });
      let confirmed = false, permissions;
      broker.submit = async ({ intent, authorize, refreshEntry }) => {
        confirmed = await refreshEntry();
        authorize(fresh, change === 'noAmount' ? undefined : { entryNotionalUsdt: change === 'oversize' ? '6.001' : '6' });
        calls.push(intent);
      };
      const { runtime, wire } = await start(agentId, {
        enforceRisk: true, liveDecisions: true, fullScreener: true, accountRuleExits: true, broker,
        revalidateDecision: (_, options) => !options.atDispatch || Boolean(options.account === fresh && confirmed),
        refreshF7Entry: async () => change !== 'unconfirmed',
        async decide({ entriesAllowed, openingsAllowed, exposure }) {
          permissions = { entriesAllowed, openingsAllowed, exposure };
          return { action: 'increase', symbol: long.symbol, positionIdx: change === 'wrongSlot' ? 2 : 1,
            direction: 'long', screener: 'Скринер', requiredMetrics: ['delta_mp'] };
        },
      });
      enableRisk(wire);
      Object.assign(wire.context.config.limits, { maxPositions: 1, scaleIn: { maxAdds: 2, notionalUsdt: 6, cooldownSeconds: 1 } });
      if (change === 'paused') wire.enabled = false;
      if (change === 'manual') wire.manualScopes = [{ symbol: long.symbol, positionIdx: 1 }];
      wire.selectContext = () => ({ ...wire.context, market: { ...wire.context.market,
        schemaVersion: 1, snapshotId: 'generation', page: { offset: 0, limit: 100, total: 1, nextOffset: null } } });
      await sync(runtime);
      await runtime.superviseRisk();
      await runtime.cycle();
      if (change === 'none') {
        assert.deepEqual(permissions, { entriesAllowed: true, openingsAllowed: false,
          exposure: { reservedNotionalUsdt: '0', remainingNotionalUsdt: '40' } });
        assert.deepEqual(calls, [{ action: 'increase', symbol: long.symbol, positionIdx: 1, side: 'Buy', notionalUsdt: 6 }]);
        assert.equal(wire.events[0].status, 'increase');
      } else {
        assert.deepEqual(calls, []);
        assert.equal(wire.events.at(-1)?.kind, 'block');
      }
    });
  }
});

test('risk supervision cancels a resting increase whose position was manually closed even while entries are enabled', async (t) => {
  const { start } = await fixture(t);
  const { broker, account, calls } = brokerFixture();
  account.orders = [{ ...restingEntry, withdrawIncrease: true }];
  broker.cancelOrder = async ({ order, authorize }) => {
    authorize();
    calls.push(order.orderId);
    return { status: 'cancelled' };
  };
  const { runtime, wire } = await start(agentId, { broker, enforceRisk: true, decide: () => ({ action: 'wait' }) });
  enableRisk(wire);
  await sync(runtime);
  await runtime.superviseRisk();
  assert.deepEqual(calls, [restingEntry.orderId]);
});
