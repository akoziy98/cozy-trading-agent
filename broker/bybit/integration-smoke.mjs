import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBybitBroker } from './broker.mjs';
import { createCozyBybitBroker } from './adapter.mjs';

const runtimeFile = (name) => process.env.COZY_TEST_RUNTIME_DIR
  ? pathToFileURL(resolve(process.env.COZY_TEST_RUNTIME_DIR, name))
  : new URL('../../agent-runtime/' + name, import.meta.url);
const { AgentRuntime } = await import(runtimeFile('runtime.mjs').href);
const { openState } = await import(runtimeFile('state.mjs').href);
const { prepareRuntimeLaunch } = await import(runtimeFile('runtime-launch.mjs').href);
const { createAdapter: createLiveAdapter } = await import(runtimeFile('decisions/live-adapter.mjs').href);
const { buildStrategyPreparation } = await import(runtimeFile('decisions/strategy-preparation.mjs').href);
const { createDynamicsLiveAdapter } = await import(runtimeFile('decisions/dynamics-live-adapter.mjs').href);
const { referenceDynamicsProgram } = await import(runtimeFile('decisions/dynamics-rules.mjs').href);

const agentId = 'c0ffee00-1000-4000-8000-000000000001';
const apiOrigin = 'http://127.0.0.1:31415';
const routePrefix = '/api/agent/v1/agents/' + agentId;
const token = 'mock-cozy-scoped-token';
const apiKey = 'fake-bybit-key';
const apiSecret = 'fake-bybit-secret';
const orderId = 'mock-exchange-order';
const symbol = 'BTCUSDT';
const epoch = Date.parse('2026-11-30T09:00:00.000Z');
const freshSource = { asOfMs: epoch, ageMs: 0, status: 'fresh' };
const context = {
  agentId, revision: 1,
  config: {
    name: 'Mock trade', mode: 'trade', environment: 'testnet', strategy: 'Mock fixed decision',
    checkIntervalSeconds: 10, limits: { entryNotionalUsdt: 40, maxTotalNotionalUsdt: 100, maxPositions: 3 },
    screenerConfig: { filters: [{ metric: 'delta_mp', min: 0 }] },
  },
  market: {
    asOfMs: epoch, snapshotStatus: 'fresh',
    rowMetricSources: { current_price: 'prices', delta_mp: 'frequency_feature' },
    metricSources: { current_price: 'prices', delta_mp: 'frequency_feature' },
    sources: { prices: freshSource, frequency_feature: freshSource },
    rows: [{ symbol, metrics: { current_price: 10, delta_mp: 0 },
      sources: { prices: freshSource, frequency_feature: freshSource } }],
  },
};
const orderInstrument = {
  symbol, status: 'Trading', contractType: 'LinearPerpetual', settleCoin: 'USDT', quoteCoin: 'USDT',
  priceFilter: { tickSize: '0.01', minPrice: '0.01', maxPrice: '500000' },
  lotSizeFilter: { qtyStep: '0.1', minOrderQty: '0.1', maxOrderQty: '1000', minNotionalValue: '5' },
};

test('one Cozy profile token connects the bundled broker to a saved Bybit account without local exchange credentials', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'cozy-linked-bybit-'));
  let launch;
  t.after(async () => {
    await launch?.adapter.broker.close();
    await launch?.store.close();
    await rm(temp, { force: true, recursive: true });
  });
  const profile = 'cozy_agent_' + 'a'.repeat(43);
  const worker = 'b'.repeat(43);
  const connectionId = 'c'.repeat(16);
  const origin = 'https://api.bybit.eu';
  const target = { id: agentId, command: { version: 1, enabled: true, stopped: false }, globalPause: { version: 0, paused: false },
    tradeAllowed: true, active: { revision: 1, config: { mode: 'trade', environment: 'mainnet' } } };
  const endpoint = apiOrigin + routePrefix;
  const steps = [];
  const env = { COZY_MCP_TOKEN: profile, COZY_API_ORIGIN: apiOrigin, COZY_RUNTIME_STATE_DIR: temp };
  let runId;
  launch = await prepareRuntimeLaunch(env, {
    connectionCheck: true,
    async fetchImpl(url, request) {
      const step = new URL(url).pathname.split('/').at(-1);
      steps.push(step);
      const bearer = new Headers(request.headers).get('authorization');
      const json = request.body && JSON.parse(request.body);
      if (step === 'agents') {
        assert.equal(bearer, `Bearer ${profile}`);
        return Response.json({ agents: [target] });
      }
      assert.equal(url, endpoint + '/' + step);
      if (step === 'worker-access') {
        assert.equal(bearer, `Bearer ${profile}`);
        runId = json.runId;
        assert.equal(json.expectedCommandVersion, 1);
        return Response.json({ agent: target, token: worker });
      }
      assert.equal(bearer, `Bearer ${worker}`);
      assert.equal(json.runId, runId);
      if (step === 'heartbeat') return Response.json({ ...target, revision: 1, acknowledgement: json.acknowledgement,
        serverTime: new Date(epoch).toISOString(), lease: { durationMs: 15_000, expiresAt: new Date(epoch + 15_000).toISOString() } });
      assert.equal(step, 'bybit-credentials');
      assert.deepEqual(Object.keys(json), ['runId']);
      return Response.json({ environment: 'mainnet', apiKey, apiSecret, connectionId, origin });
    },
    loadBroker(_path, params) {
      return createCozyBybitBroker(params, { fetchImpl: async (url, request) => {
        assert.equal(request.method, 'GET');
        assert.equal(new URL(url).origin, origin);
        const keyInfo = url.endsWith('/v5/user/query-api');
        steps.push(keyInfo ? 'bybit-key-info' : 'bybit-account');
        const headers = new Headers(request.headers);
        assert.equal(headers.get('X-BAPI-API-KEY'), apiKey);
        assert.equal(headers.get('X-BAPI-SIGN'), createHmac('sha256', apiSecret)
          .update(`${headers.get('X-BAPI-TIMESTAMP')}${apiKey}5000`).digest('hex'));
        return Response.json({ retCode: 0, result: keyInfo ?
          { userID: 456, isMaster: true, readOnly: 0, permissions: { ContractTrade: ['Order', 'Position'] } } :
          { unifiedMarginStatus: 5, marginMode: 'REGULAR_MARGIN' } });
      } });
    },
  });
  assert.equal(launch.agentId, agentId);
  assert.equal(launch.adapter.broker.environment, 'mainnet');
  assert.equal((await launch.adapter.decide()).action, 'wait');
  assert.deepEqual(steps, ['agents', 'worker-access', 'heartbeat', 'bybit-credentials', 'bybit-key-info', 'bybit-key-info', 'bybit-account']);
  assert.equal('COZY_MCP_TOKEN' in env, false);
});

const selectOpening = async ({ account, entriesAllowed, freshRows, purpose }) => {
  assert.equal(purpose, 'live');
  assert.equal(account.ready, true);
  assert.equal(entriesAllowed, true, 'strategy must begin with approval before the dispatch-case change');
  assert.deepEqual(freshRows, [{ symbol, metrics: { current_price: 10, delta_mp: 0 } }]);
  return { action: 'open', symbol, positionIdx: 1, side: 'Buy', requiredMetrics: ['delta_mp'] };
};

async function fixture(t, { terminal = true, dispatchChange, duration = 15_000, staleMatchingEngine = false, live = false,
  riskExit = live, limits, executionSettings, lotSizeFilter, initialPositions = [], existingManagedPosition,
  screenerOfflineAfterDecision = false, modelDelayMs = 0, profitCloseBid, countertrend = false, restingLimit = false } = {}) {
  const profitClose = profitCloseBid !== undefined;
  const scaleIn = limits?.scaleIn;
  const executions = [];
  const temp = await mkdtemp(join(tmpdir(), 'cozy-bybit-stack-'));
  let store, broker, runtime;
  const originalFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = originalFetch;
    try {
      if (runtime) await runtime.close();
      else {
        await broker?.close();
        await store?.close();
      }
    } finally { await rm(temp, { recursive: true, force: true }); }
  });
  const errors = [];
  const checked = (implementation) => async (...args) => {
    try { return await implementation(...args); }
    catch (error) { errors.push(error); throw error; }
  };

  let elapsed = 0, tradeAllowed = true, manualScopes = [], pendingOrder, appliedChange = false, orderNumber = 0;
  let position = existingManagedPosition && structuredClone(existingManagedPosition);
  const active = structuredClone(context);
  Object.assign(active.config.limits, { maxLossUsdt: 2, maxHoldSeconds: 30 }, limits);
  if (scaleIn) active.config.checkIntervalSeconds = 1;
  if (restingLimit) active.config.customParameters = [{ name: 'AllowRestingLimits', value: 1 }];
  let strategyPreparation;
  if (countertrend) {
    Object.assign(active.config.limits, { maxLossUsdt: 10, maxHoldSeconds: 432_000 });
    active.config.customParameters = [{ name: 'MinEntryDeviationPct', value: 2 }, { name: 'RecoveryTargetPct', value: 70 }];
    active.market.rowMetricSources.price_delta_per = 'prices';
    active.market.rows[0].metrics.price_delta_per = -3;
    strategyPreparation = buildStrategyPreparation({ metrics: ['current_price', 'price_delta_per'], historySamples: 0,
      countertrendExit: { stopAfterSeconds: 3600, profitableAfterSeconds: 86_400,
        minEntryParameter: 'MinEntryDeviationPct', recoveryParameter: 'RecoveryTargetPct' },
    }, { agentId, revision: 1, config: active.config });
  }
  if (profitClose) Object.assign(active.config, { name: 'Динамика 2', targetHoldSeconds: 300,
    customParameters: Object.entries({ MinActivity: 50, MinActivityDeviation: 0.5, MaxLastMovePct: 1.5,
      AllowReversal: 1, MinReversalBouncePct: 0.2, RoundTripFeePct: 0.2, TakeProfitPct: 2 })
      .map(([name, value]) => ({ name, value })) });
  const events = [], journal = [], writes = [], logs = [], ackedTradeApprovals = [], marketRoutes = [], postDecisionScreenerReads = [];
  store = await openState(temp, agentId);
  globalThis.fetch = checked(async (address, init) => {
    const url = new URL(address);
    assert.equal(url.origin, apiOrigin, 'no real HTTP or alternate Cozy fixture');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
    assert.equal(init.redirect, 'error');
    const body = init.body && JSON.parse(init.body);
    if (body) assert.equal(body.runId, store.runId);
    switch (url.pathname.slice(routePrefix.length)) {
      case '/heartbeat': {
        assert.equal(url.pathname, routePrefix + '/heartbeat');
        assert.equal(init.method, 'POST');
        const ack = body.acknowledgement;
        const matching = ack?.commandVersion === 1 && ack?.globalPauseVersion === 0 && ack?.revision === 1;
        const start = epoch + elapsed;
        const deadline = (durationMs) => ({ durationMs, expiresAt: new Date(start + durationMs).toISOString() });
        const tradeAuthorization = matching && tradeAllowed ? deadline(duration) : null;
        ackedTradeApprovals.push(Boolean(tradeAuthorization));
        return Response.json({
          command: { enabled: true, version: 1, stopped: false },
          globalPause: { paused: false, version: 0 },
          revision: 1, acknowledgement: matching ? ack : null,
          serverTime: new Date(start).toISOString(), lease: matching ? deadline(15_000) : null, tradeAuthorization,
          executionSettings,
        });
      }
      case '/operations/poll':
        assert.equal(url.pathname, routePrefix + '/operations/poll');
        assert.equal(init.method, 'POST');
        return Response.json({ operations: [], manualScopes });
      case '/context':
        assert.equal(url.pathname, routePrefix + '/context');
        assert.equal(init.method, 'GET');
        if (profitClose) return new Response(null, { status: 503 });
        if (journal.some(({ kind, status }) => kind === 'decision' && status === 'open')) {
          postDecisionScreenerReads.push(url.search);
          if (screenerOfflineAfterDecision) return new Response(null, { status: 503 });
        }
        return Response.json(active);
      case '/runtime-config':
        assert(live);
        assert.equal(init.method, 'GET');
        return Response.json({ agentId, revision: 1, config: active.config });
      case '/journal':
        assert.equal(url.pathname, routePrefix + '/journal');
        assert.equal(init.method, 'POST');
        for (const event of body.events) {
          journal.push(event);
          events.push('journal:' + event.kind + ':' + event.status);
        }
        return new Response(null, { status: 204 });
      default:
        assert.fail('Unexpected Cozy fixture route ' + url.pathname);
    }
  });

  function bybit(result) { return Response.json({ retCode: 0, retMsg: 'OK', result, time: epoch + elapsed }); }
  function linear(list) { return bybit({ category: 'linear', nextPageCursor: '', list }); }
  const restingSnapshots = [];
  let restingStatus;
  const restingRow = () => ({
    ...pendingOrder, orderId, orderStatus: restingStatus,
    cumExecQty: restingStatus === 'New' ? '0' : '0.4',
    leavesQty: restingStatus === 'New' ? '1' : restingStatus === 'PartiallyFilled' ? '0.6' : '0',
    leavesValue: restingStatus === 'New' ? '9.5' : restingStatus === 'PartiallyFilled' ? '5.7' : '0',
    avgPrice: restingStatus === 'New' ? '' : '9.5',
    updatedTime: String(epoch + elapsed),
  });
  const fakeExchangeFetch = checked(async (address, init) => {
    const url = new URL(address);
    assert.equal(url.origin, 'https://api-testnet.bybit.com');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    const headers = new Headers(init.headers);
    assert.equal(headers.has('authorization'), false);
    if (url.pathname.startsWith('/v5/market/')) {
      marketRoutes.push(url.pathname);
      assert.equal(headers.has('x-bapi-api-key'), false);
    } else {
      assert.equal(headers.get('x-bapi-api-key'), apiKey);
      const stamp = headers.get('x-bapi-timestamp');
      const window = headers.get('x-bapi-recv-window');
      assert.equal(stamp, String(epoch + elapsed));
      assert.equal(window, '5000');
      const wirePayload = init.method === 'POST' ? init.body : url.search.slice(1);
      const signature = createHmac('sha256', apiSecret).update(stamp + apiKey + window + wirePayload).digest('hex');
      assert.equal(headers.get('x-bapi-sign'), signature);
    }
    const query = url.searchParams;
    if (init.method === 'POST') {
      // Count all post attempts, including unexpected routes.
      writes.push({ path: url.pathname, body: JSON.parse(init.body) });
      if (restingLimit && url.pathname === '/v5/order/cancel') {
        assert.equal(restingStatus, 'PartiallyFilled');
        assert.deepEqual(writes.at(-1).body, { category: 'linear', symbol, orderId });
        restingStatus = 'Cancelled';
        return bybit({ orderId, orderLinkId: pendingOrder.orderLinkId });
      }
      assert.equal(url.pathname, '/v5/order/create');
      assert(writes.length <= (scaleIn ? 3 : live ? 2 : 1));
      orderNumber++;
      const exchangeId = orderNumber === 1 ? orderId : scaleIn && orderNumber === 2 ? 'mock-increase' : 'mock-risk-close';
      pendingOrder = { ...writes.at(-1).body, orderId: exchangeId };
      if (restingLimit) {
        assert.equal(restingStatus, undefined);
        restingStatus = 'New';
      } else if (live) {
        const seq = 500 + orderNumber;
        assert.equal(pendingOrder.reduceOnly, !!existingManagedPosition || orderNumber > (scaleIn ? 2 : 1));
        if (scaleIn) executions.push({ symbol, orderId: exchangeId, orderLinkId: pendingOrder.orderLinkId,
          side: pendingOrder.side, execType: 'Trade', execId: 'fill-' + orderNumber,
          execQty: pendingOrder.qty, execPrice: '10', execTime: String(epoch + elapsed) });
        if (pendingOrder.reduceOnly) position = undefined;
        else if (position) position = { ...position, seq, size: String(Number(position.size) + Number(pendingOrder.qty)) };
        else position = { symbol, positionIdx: 1, side: 'Buy', size: pendingOrder.qty, markPrice: '10',
          avgPrice: '10', leverage: '1', unrealisedPnl: '0', positionStatus: 'Normal', openTime: epoch + elapsed, seq };
      }
      events.push('bybit:POST');
      return bybit({ orderId: exchangeId, orderLinkId: pendingOrder.orderLinkId });
    }
    assert.equal(init.method, 'GET');
    switch (url.pathname) {
      case '/v5/user/query-api':
        return bybit({ userID: 456, parentUid: '789', isMaster: false, readOnly: 0,
          permissions: { ContractTrade: ['Order', 'Position'] } });
      case '/v5/account/info':
        return bybit({ unifiedMarginStatus: 5, marginMode: 'REGULAR_MARGIN', isMasterTrader: false });
      case '/v5/account/user-setting-config':
        assert(restingLimit);
        return bybit({ lpaPerp: true });
      case '/v5/account/fee-rate':
        assert(profitClose);
        assert.deepEqual(Object.fromEntries(query), { category: 'linear', symbol });
        return bybit({ list: [{ symbol, takerFeeRate: '0.001' }] });
      case '/v5/position/list': {
        assert.equal(query.get('category'), 'linear');
        if (query.has('symbol')) {
          assert.equal(query.get('symbol'), symbol);
          return linear(position ? [position] : [{ symbol, positionIdx: 1, size: '0', side: '' }]);
        }
        assert.equal(query.get('settleCoin'), 'USDT');
        return linear(position ? [...initialPositions, position] : initialPositions);
      }
      case '/v5/execution/list':
        assert(scaleIn, 'Position management without scale-in must not query execution history');
        assert.equal(query.get('category'), 'linear');
        assert.equal(query.get('symbol'), symbol);
        if (query.has('orderId')) return linear(executions.filter((row) => row.orderId === query.get('orderId')));
        return linear(executions.filter(({ execTime }) => Number(execTime) >= Number(query.get('startTime')) &&
          Number(execTime) <= Number(query.get('endTime'))));
      case '/v5/order/realtime':
      case '/v5/order/history':
        assert.equal(query.get('category'), 'linear');
        if (!query.has('orderLinkId')) {
          assert.equal(query.get('openOnly'), '0');
          if (query.has('symbol')) assert.equal(query.get('symbol'), symbol);
          else assert.equal(query.get('settleCoin'), 'USDT');
          return linear(restingLimit && ['New', 'PartiallyFilled'].includes(restingStatus) ? [restingRow()] : []);
        }
        assert.equal(query.get('symbol'), symbol);
        assert.equal(query.get('orderLinkId'), pendingOrder.orderLinkId);
        events.push('bybit:lookup:' + url.pathname);
        if (restingLimit) return linear([restingRow()]);
        return linear(terminal ? [{ ...pendingOrder, orderStatus: 'Filled', ...(scaleIn && { avgPrice: '10' }),
          cumExecQty: pendingOrder.qty, leavesQty: '0', leavesValue: '0', updatedTime: String(epoch + elapsed) }] : []);
      case '/v5/market/instruments-info':
        assert.equal(query.get('symbol'), symbol);
        if (!appliedChange && dispatchChange) {
          appliedChange = true;
          if (dispatchChange === 'revoke') {
            tradeAllowed = false;
            await runtime.heartbeat();
          } else if (dispatchChange === 'expire') {
            elapsed = duration + 1;
          } else if (dispatchChange === 'manual') {
            manualScopes = [{ symbol, positionIdx: 1 }];
            await runtime.poll();
          } else assert.fail('Unexpected authorization scenario ' + dispatchChange);
        }
        return linear([{ ...orderInstrument, lotSizeFilter: { ...orderInstrument.lotSizeFilter, ...lotSizeFilter } }]);
      case '/v5/market/orderbook':
        assert.equal(query.get('category'), 'linear');
        assert.equal(query.get('symbol'), symbol);
        if (profitClose) {
          assert.equal(query.get('limit'), '50');
          return bybit({ s: symbol, b: [[profitCloseBid, '3']], a: [[(Number(profitCloseBid) + 0.01).toFixed(2), '3']], cts: epoch + elapsed });
        }
        assert.equal(query.get('limit'), '1');
        return bybit({ s: symbol, b: [['9.99', '1']], a: [['10', '1']], cts: epoch + elapsed - (staleMatchingEngine ? 4_000 : 0) });
      case '/v5/market/tickers':
        assert.equal(query.get('symbol'), symbol);
        return linear([{ symbol, bid1Price: '9.99', ask1Price: '10', markPrice: '10' }]);
      default:
        assert.fail('Unexpected exchange fixture route ' + url.pathname);
    }
  });

  broker = await createBybitBroker({ environment: 'testnet', agentId, stateDirectory: temp,
    accountUid: '456', exclusive: true, ...(!live && { positionMode: 'hedge' }), slippageBps: 20,
    apiKey, apiSecret, fetchImpl: fakeExchangeFetch, now: () => epoch + elapsed, monotonic: () => elapsed });
  const dynamics = profitClose ? createDynamicsLiveAdapter({ agentId }, {
    now: () => epoch + elapsed,
    createModel: ({ phase }) => ({ close() {}, decide() {
      assert.equal(phase, 'compile');
      return referenceDynamicsProgram(active.config);
    } }),
  }) : undefined;
  await dynamics?.prepare({ config: active.config, revision: 1 });
  const adapter = dynamics ? { ...dynamics, enforceRisk: true, broker } : live ? { ...createLiveAdapter({ agentId }, {
    strategyPreparation,
    now: () => epoch + elapsed, createModel: () => ({ close() {}, decide: checked(async (input) => {
      if (restingLimit && restingStatus === 'PartiallyFilled') {
        assert.equal(input.entriesAllowed, false);
        assert.deepEqual(input.screeners, []);
        assert.deepEqual(input.workingOrders, [{ orderId, symbol, positionIdx: 1, side: 'Buy', reduceOnly: false,
          timeInForce: 'PostOnly', price: '9.5', quantity: '1', filledQuantity: '0.4', remainingQuantity: '0.6' }]);
        return { action: 'cancel', symbol, screener: null, direction: null, setup: null, requiredMetrics: [],
          orderId, limitOrder: null, reason: 'Cancel the verified remainder.' };
      }
      assert.equal(input.entriesAllowed, true);
      assert(!JSON.stringify(input).includes(apiSecret));
      if (scaleIn && input.positions.length) {
        assert.equal(input.openingsAllowed, false);
        assert.equal(input.positions[0].scaleIn.adds, 0);
        return { action: 'increase', symbol, screener: 'Скринер', direction: 'long', setup: null,
          requiredMetrics: ['current_price', 'delta_mp'], reason: 'Fixture increase.' };
      }
      if (modelDelayMs) {
        elapsed += modelDelayMs;
        await runtime.heartbeat();
        await runtime.poll();
      }
      return { action: 'open', symbol, screener: 'Скринер', direction: 'long', setup: countertrend ? null : 'continuation',
        requiredMetrics: countertrend ? ['current_price'] : ['current_price', 'delta_mp'], reason: 'Fixture entry.',
        ...(restingLimit && { orderId: null, limitOrder: { price: '9.5', quantity: '1', timeInForce: 'PostOnly' } }) };
    }) }),
  }), enforceRisk: true, broker } : { decide: checked(selectOpening), broker };
  runtime = new AgentRuntime({ apiOrigin, agentId, token, store, adapter,
    now: () => elapsed, wallNow: () => epoch + elapsed, log: (message) => logs.push(message) });
  await runtime.heartbeat();
  await runtime.heartbeat();
  await runtime.poll();
  assert.deepEqual(ackedTradeApprovals, [false, true]);
  if (live) await runtime.superviseRisk();
  if (!existingManagedPosition || profitClose) await runtime.cycle();
  if (restingLimit) {
    assert.equal(restingStatus, 'New', JSON.stringify(journal.map(({ status, explanation }) => ({ status, explanation }))));
    const snapshot = () => broker.snapshot({ config: active.config });
    restingSnapshots.push(await snapshot());
    restingStatus = 'PartiallyFilled';
    elapsed += 2_500;
    position = { symbol, positionIdx: 1, side: 'Buy', size: '0.4', markPrice: '9.5', avgPrice: '9.5', leverage: '1',
      unrealisedPnl: '0', positionStatus: 'Normal', openTime: epoch + elapsed };
    await runtime.heartbeat();
    await runtime.poll();
    await runtime.superviseRisk();
    restingSnapshots.push(await snapshot());
    await runtime.cycle();
    restingSnapshots.push(await snapshot());
    await runtime.superviseRisk();
  }
  if (riskExit && !existingManagedPosition) {
    assert.equal(writes.length, 1);
    if (scaleIn) {
      elapsed += 1_000;
      await runtime.heartbeat();
      await runtime.poll();
      await runtime.superviseRisk();
      await runtime.cycle();
      assert.equal(writes.length, 2, JSON.stringify({ journal, logs, errors }));
    }
    const [opened] = (await broker.snapshot({ config: active.config })).positions;
    assert.equal(opened.openedAtMs, epoch);
    assert.equal(opened.entrySetup, 'continuation');
    if (scaleIn) assert.equal(opened.scaleIn.adds, 1);
    elapsed += 2_500;
    position.seq += 17; // An exchange bookkeeping update cannot remove this account position from supervision.
    position.unrealisedPnl = '-2';
    await runtime.heartbeat();
    await runtime.poll();
    await runtime.superviseRisk();
  }
  if (countertrend) {
    assert.equal(writes.length, 1);
    const [opened] = (await broker.snapshot({ config: active.config })).positions;
    assert.equal(opened.entryPriceDeltaPct, -3);
    assert.equal(Object.hasOwn(opened, 'entrySetup'), false);
    position.markPrice = '9.69';
    position.unrealisedPnl = '-1.24';
    elapsed = 3_599_000;
    await runtime.heartbeat();
    await runtime.poll();
    await runtime.superviseRisk();
    await runtime.cycle();
    assert.equal(writes.length, 1);
    elapsed = 3_600_000;
    await runtime.heartbeat();
    await runtime.poll();
    await runtime.superviseRisk();
    assert.equal(writes.length, 1, 'the independent USDT loss stop has not fired');
    await runtime.cycle();
  }

  assert.deepEqual(errors, []);
  if (!profitClose) assert.deepEqual(logs, []);
  assert.equal(appliedChange, Boolean(dispatchChange));
  return { events, writes, journal, ackedTradeApprovals, broker, marketRoutes, postDecisionScreenerReads, restingSnapshots };
}

test('bundled model opens one signed hedge order and the independent risk loop signs only a full reduce-only close', async (t) => {
  const { writes, journal } = await fixture(t, { live: true });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body.side, 'Buy');
  assert.equal(writes[1].body.side, 'Sell');
  assert.equal(writes[1].body.reduceOnly, true);
  assert.equal(writes[1].body.positionIdx, 1);
  assert.equal(writes[1].body.qty, writes[0].body.qty);
  assert.equal(writes.some(({ body }) => Object.hasOwn(body, 'entrySetup')), false);
  assert.deepEqual(journal.filter(({ kind }) => kind === 'decision').map(({ status, reason }) => [status, reason]),
    [['open', 'strategy'], ['close', 'riskLossLimit']]);
});

test('bundled model increases at full capacity within 6 USDT and risk closes the entire enlarged position', async (t) => {
  const { writes, journal } = await fixture(t, { live: true,
    limits: { maxPositions: 1, scaleIn: { maxAdds: 1, notionalUsdt: 6, cooldownSeconds: 1 } } });
  assert.deepEqual(writes.map(({ body }) => [body.symbol, body.positionIdx, body.side, body.qty, body.reduceOnly]), [
    [symbol, 1, 'Buy', '3.9', false], [symbol, 1, 'Buy', '0.5', false], [symbol, 1, 'Sell', '4.4', true],
  ]);
  const increase = writes[1].body;
  assert.equal(increase.price, '10.02');
  assert(Number(increase.qty) * Number(increase.price) <= 6);
  const decisions = journal.filter(({ kind }) => kind === 'decision');
  assert.deepEqual(decisions.map(({ status, reason }) => [status, reason]),
    [['open', 'strategy'], ['increase', 'strategy'], ['close', 'riskLossLimit']]);
  for (const [index, decision] of decisions.entries()) {
    const trades = journal.filter(({ kind, decisionId }) => kind === 'trade' && decisionId === decision.id);
    assert.deepEqual(trades.map(({ status }) => status), ['accepted', 'filled']);
    assert(trades.every(({ orderLinkId }) => orderLinkId === writes[index].body.orderLinkId));
  }
});

test('a confirmed countertrend entry retains its deviation and the strategy stop signs a close after one hour', async (t) => {
  const { writes, journal } = await fixture(t, { live: true, riskExit: false, countertrend: true, screenerOfflineAfterDecision: true });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body.side, 'Buy');
  assert.equal(Object.hasOwn(writes[0].body, 'entryPriceDeltaPct'), false);
  assert.equal(writes[1].body.side, 'Sell');
  assert.equal(writes[1].body.reduceOnly, true);
  assert.equal(writes[1].body.qty, writes[0].body.qty);
  assert.match(journal.find(({ kind, status }) => kind === 'decision' && status === 'close')?.explanation ?? '', /Стоп стратегии/u);
});

test('independent risk closes a pre-existing account position with no agent order or position sequence', async (t) => {
  const { writes, journal } = await fixture(t, {
    live: true,
    existingManagedPosition: { symbol, positionIdx: 1, side: 'Buy', size: '2.7', markPrice: '9', avgPrice: '10',
      positionStatus: 'Normal', unrealisedPnl: '-2.7', openTime: epoch - 60_000 },
  });
  assert.equal(writes.length, 1);
  const [{ body }] = writes;
  assert.equal(body.symbol, symbol);
  assert.equal(body.positionIdx, 1);
  assert.equal(body.side, 'Sell');
  assert.equal(body.qty, '2.7');
  assert.equal(body.reduceOnly, true);
  assert.deepEqual(journal.filter(({ kind }) => kind === 'decision').map(({ status, reason }) => [status, reason]),
    [['close', 'riskLossLimit']]);
});

test('Dynamics profit exits reprice the mark signal against the executable book before any signed order', async (t) => {
  for (const [bid, executes] of [['10.02', false], ['10.23', true]]) await t.test(`bid ${bid}`, async (t) => {
    const { writes, journal } = await fixture(t, { live: true, riskExit: false, profitCloseBid: bid,
      existingManagedPosition: { symbol, positionIdx: 1, side: 'Buy', size: '2.7', markPrice: '10.30', avgPrice: '10',
        positionStatus: 'Normal', unrealisedPnl: '0.81', openTime: epoch - 1_000 } });
    assert.equal(journal[0].status, 'close');
    assert.equal(writes.length, executes ? 1 : 0);
    if (executes) {
      assert.equal(writes[0].body.price, '10.23');
      assert.equal(writes[0].body.reduceOnly, true);
      assert.equal(journal.at(-1).status, 'filled');
    } else {
      assert.equal(journal.at(-1).status, 'rejected');
      assert.match(journal.at(-1).explanation, /10[,.]02/u);
    }
  });
});

test('a bundled decision can send one signed order without rereading the screener', async (t) => {
  const { journal, writes, marketRoutes, postDecisionScreenerReads } = await fixture(t,
    { live: true, riskExit: false, screenerOfflineAfterDecision: true });
  assert.deepEqual(postDecisionScreenerReads, [], 'order dispatch must not request the screener again after a model decision');
  assert.deepEqual(marketRoutes, ['/v5/market/instruments-info', '/v5/market/orderbook']);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, '/v5/order/create');
  assert.equal(writes[0].body.reduceOnly, false);
  assert.deepEqual(journal.map(({ kind, status }) => [kind, status]),
    [['decision', 'open'], ['trade', 'accepted'], ['trade', 'filled']]);
});

test('a bundled model posts a signed maker order, sees its partial fill, and cancels that exact order', async (t) => {
  const { writes, journal, restingSnapshots } = await fixture(t, {
    live: true, riskExit: false, restingLimit: true, screenerOfflineAfterDecision: true,
  });
  assert.deepEqual(writes.map(({ path }) => path), ['/v5/order/create', '/v5/order/cancel']);
  const [{ body }, { body: cancellation }] = writes;
  assert.deepEqual(body, { category: 'linear', symbol, side: 'Buy', positionIdx: 1, orderType: 'Limit',
    timeInForce: 'PostOnly', qty: '1', price: '9.5', orderLinkId: body.orderLinkId, reduceOnly: false });
  assert.deepEqual(cancellation, { category: 'linear', symbol, orderId });
  const [working, partiallyFilled, cancelled] = restingSnapshots;
  assert.equal(working.ready, true);
  assert.equal(working.positions.length, 0);
  assert.equal(working.orders[0]?.ownerAgentId, agentId);
  assert.equal(working.orders[0]?.orderStatus, 'New');
  assert.equal(working.orders[0]?.remainingNotionalUsdt, '9.5');
  assert.equal(partiallyFilled.ready, true);
  assert.equal(partiallyFilled.positions[0]?.size, '0.4');
  assert.equal(partiallyFilled.orders[0]?.filledQuantity, '0.4');
  assert.equal(partiallyFilled.orders[0]?.remainingQuantity, '0.6');
  assert.equal(partiallyFilled.orders[0]?.remainingNotionalUsdt, '5.7');
  assert.equal(cancelled.ready, true);
  assert.deepEqual(cancelled.orders, []);
  assert.equal(cancelled.positions[0]?.size, '0.4');
  const entryDecision = journal.find(({ kind, status }) => kind === 'decision' && status === 'open');
  assert(entryDecision);
  assert.deepEqual(journal.filter(({ kind }) => kind === 'decision').map(({ status }) => status), ['open', 'hold']);
  const trades = journal.filter(({ kind }) => kind === 'trade');
  assert(trades.some(({ status, orderId: id, decisionId }) => status === 'accepted' && id === orderId && decisionId === entryDecision.id));
  assert(trades.some(({ status, orderId: id, decisionId }) => status === 'partial' && id === orderId && decisionId === entryDecision.id));
  assert(trades.some(({ status, orderId: id }) => status === 'cancelled' && id === orderId));
  assert(trades.every(({ status }) => !['filled', 'uncertain', 'rejected'].includes(status)));
  assert(trades.every(({ explanation }) => explanation === undefined));
});

test('a bundled decision with expired original evidence still cannot reach Bybit order pricing', async (t) => {
  const { journal, writes, marketRoutes, postDecisionScreenerReads } = await fixture(t,
    { live: true, riskExit: false, screenerOfflineAfterDecision: true, modelDelayMs: 30_001 });
  assert.deepEqual(postDecisionScreenerReads, []);
  assert.deepEqual(marketRoutes, []);
  assert.deepEqual(writes, []);
  assert.deepEqual(journal.map(({ kind, status }) => [kind, status]), [['decision', 'open'], ['block', 'blocked']]);
  assert.equal(journal[1].reason, 'dataStale');
  assert.match(journal[1].explanation, /К моменту решения модели/u);
});

test('approved active hedge open emits one signed Limit IOC and reports acceptance before separately verified fill', async (t) => {
  const { events, writes, journal } = await fixture(t);
  assert.deepEqual(events, [
    'journal:decision:open', 'bybit:POST', 'journal:trade:accepted', 'bybit:lookup:/v5/order/realtime', 'journal:trade:filled',
  ]);
  assert.equal(writes.length, 1);
  const expectedLink = 'cz' + createHash('sha256').update(agentId).digest('hex').slice(0, 10)
    + createHash('sha256').update(journal[0].id).digest('hex').slice(0, 24);
  assert.deepEqual(writes[0], { path: '/v5/order/create', body: {
    category: 'linear', symbol, positionIdx: 1, side: 'Buy', orderType: 'Limit', timeInForce: 'IOC',
    qty: '3.9', price: '10.02', orderLinkId: expectedLink, reduceOnly: false,
  } });
  for (const entry of journal.slice(1)) {
    assert.equal(entry.decisionId, journal[0].id);
    assert.equal(entry.orderId, orderId);
    assert.equal(entry.orderLinkId, expectedLink);
  }
});

for (const live of [true, false]) {
  const adapterName = live ? 'bundled model' : 'custom strategy';
  const minimum = { live, riskExit: false, lotSizeFilter: { minOrderQty: '3', qtyStep: '1' } };

  test(adapterName + ' sends one signed order of the exchange minimum when the target is too small', async (t) => {
    const { writes, journal } = await fixture(t, { ...minimum, limits: { entryNotionalUsdt: 20, maxTotalNotionalUsdt: 50 } });
    assert.equal(writes.length, 1);
    const [{ path, body }] = writes;
    assert.equal(path, '/v5/order/create');
    assert.equal(body.qty, '3');
    assert.equal(body.price, '10.02');
    assert.equal(body.timeInForce, 'IOC');
    assert.equal(body.reduceOnly, false);
    assert.deepEqual(journal.map(({ kind, status }) => [kind, status]),
      [['decision', 'open'], ['trade', 'accepted'], ['trade', 'filled']]);
  });

  test(adapterName + ' never sends that exchange minimum beyond the total exposure ceiling', async (t) => {
    const { writes, journal } = await fixture(t, { ...minimum, limits: { entryNotionalUsdt: 20, maxTotalNotionalUsdt: 30.05 } });
    assert.deepEqual(writes, []);
    assert.deepEqual(journal.map(({ kind, status }) => [kind, status]), [['decision', 'open'], ['block', 'blocked']]);
    assert.equal(journal[1].reason, 'limitReached');
    assert.equal(journal[1].decisionId, journal[0].id);
    assert.match(journal[1].explanation, /30[.,]06/u);
    assert.match(journal[1].explanation, /30[.,]05/u);
  });
}

test('the total exposure ceiling adds the exchange minimum to the existing position value', async (t) => {
  const { writes, journal } = await fixture(t, {
    limits: { entryNotionalUsdt: 20, maxTotalNotionalUsdt: 40 },
    lotSizeFilter: { minOrderQty: '3', qtyStep: '1' },
    initialPositions: [{ symbol: 'ETHUSDT', positionIdx: 1, side: 'Buy', size: '1', markPrice: '10' }],
  });
  assert.deepEqual(writes, []);
  assert.deepEqual(journal.map(({ kind, status }) => [kind, status]), [['decision', 'open'], ['block', 'blocked']]);
  assert.equal(journal[1].reason, 'limitReached');
  assert.equal(journal[1].decisionId, journal[0].id);
});

test('acceptance alone is not a fill and unresolved intent blocks account readiness', async (t) => {
  const { events, writes, broker } = await fixture(t, { terminal: false });
  assert.equal(writes.length, 1);
  assert.deepEqual(events, [
    'journal:decision:open', 'bybit:POST', 'journal:trade:accepted',
    'bybit:lookup:/v5/order/realtime', 'bybit:lookup:/v5/order/history',
  ]);
  assert.equal((await broker.snapshot({ config: context.config })).ready, false);
});

for (const [dispatchChange, reason, duration] of [
  ['revoke', 'tradeNotAuthorized', 15_000], ['expire', 'tradeNotAuthorized', 1_000], ['manual', 'entryPaused', 15_000],
]) {
  test(dispatchChange + ' during fresh exchange reads after initial approval prevents any POST', async (t) => {
    const { events, journal, writes, ackedTradeApprovals } = await fixture(t, { dispatchChange, duration });
    assert.deepEqual(writes, []);
    assert.deepEqual(events, ['journal:decision:open', 'journal:block:blocked']);
    assert.equal(journal[1].reason, reason);
    assert.equal(journal[1].decisionId, journal[0].id);
    if (dispatchChange === 'revoke') assert.deepEqual(ackedTradeApprovals, [false, true, false]);
  });
}

for (const live of [true, false]) {
  test((live ? 'bundled model' : 'custom strategy') + ' cannot use a stale matching-engine quote despite a fresh HTTP envelope', async (t) => {
    const { events, journal, writes, marketRoutes } = await fixture(t, {
      staleMatchingEngine: true, live, riskExit: false,
      executionSettings: { accountSnapshotMaxAgeMs: 30_000, orderbookMaxAgeMs: 3_000, marketSlippageBps: 20 },
    });
    assert.deepEqual(marketRoutes, ['/v5/market/instruments-info', '/v5/market/orderbook', '/v5/market/orderbook']);
    assert.deepEqual(writes, []);
    assert.deepEqual(events, ['journal:decision:open', 'journal:trade:rejected']);
    assert.match(journal.at(-1).explanation, /Стакан Bybit.*предел 3000 мс/);
  });
}
