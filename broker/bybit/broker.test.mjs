import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createBybitBroker } from './broker.mjs';
import { openBrokerLedger } from './ledger.mjs';
import { BybitRequestError } from './v5-client.mjs';

const agentId = 'c0ffee00-1000-4000-8000-000000000001';
const decisionId = 'c0ffee00-1000-4000-8000-000000000002';
const secondId = 'c0ffee00-1000-4000-8000-000000000003';
const operationId = 'c0ffee00-1000-4000-8000-000000000004';
const config = { mode: 'trade', environment: 'testnet', limits: { entryNotionalUsdt: 40, maxTotalNotionalUsdt: 100, maxPositions: 3 } };
const intent = { action: 'open', symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', notionalUsdt: 40 };
const flat = { symbol: 'BTCUSDT', positionIdx: 1, size: '0', side: '' };
const position = { symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', size: '2', markPrice: '10', positionValue: '20', positionStatus: 'Normal' };
const instrument = { symbol: 'BTCUSDT', status: 'Trading', contractType: 'LinearPerpetual', settleCoin: 'USDT', quoteCoin: 'USDT',
  priceFilter: { tickSize: '0.01', minPrice: '0.01', maxPrice: '500000' },
  lotSizeFilter: { qtyStep: '0.1', minOrderQty: '0.1', maxOrderQty: '1000', minNotionalValue: '5' } };
const accountInfo = { unifiedMarginStatus: 5, marginMode: 'REGULAR_MARGIN', isMasterTrader: false };
const keyInfo = { userID: 456, parentUid: '789', isMaster: false, readOnly: 0, permissions: { ContractTrade: ['Order', 'Position'] } };
const restingOpen = { ...intent, limitOrder: { price: '9.5', quantity: '2', timeInForce: 'PostOnly' } };

function orderFrom(body, orderStatus = 'Filled', cumExecQty = body.qty) {
  return { ...body, orderId: 'exchange-order', orderStatus, cumExecQty, leavesQty: '0', leavesValue: '0' };
}

async function setup(t, overrides = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'cozy-broker-test-'));
  const brokers = [];
  t.after(async () => {
    await Promise.all(brokers.map((broker) => broker.close()));
    await rm(stateDirectory, { recursive: true, force: true });
  });
  const events = [];
  let row;
  let clock = 0;
  let tickerTime = 1700000000000;
  const client = {
    getKeyInfo: async () => keyInfo,
    getAccountInfo: async () => accountInfo,
    getTradeBehaviour: async () => ({ lpaPerp: true }),
    getPositions: async ({ symbol } = {}) => symbol ? [flat] : [],
    getOpenOrders: async () => [],
    getInstrument: async () => instrument,
    getBestQuote: async () => ({ symbol: 'BTCUSDT', bid1Price: '9.99', ask1Price: '10', markPrice: '10', serverTime: tickerTime }),
    getOrder: async () => row,
    placeOrder: async (body, beforeSend) => {
      events.push('prepared');
      beforeSend();
      events.push(['write', body]);
      row = orderFrom(body);
      return { orderId: row.orderId, orderLinkId: body.orderLinkId };
    },
    cancelOrder: async (_body, beforeSend) => {
      beforeSend();
      events.push('cancel');
      row = { ...row, orderStatus: 'Cancelled' };
      return { orderId: row.orderId, orderLinkId: row.orderLinkId };
    },
  };
  Object.assign(client, overrides);
  const options = {
    agentId, stateDirectory, environment: 'testnet', accountUid: '456', exclusive: true, positionMode: 'hedge',
    slippageBps: 20, client, now: () => 1700000000000, monotonic: () => clock,
  };
  const make = async (overrides = {}) => {
    const broker = await createBybitBroker({ ...options, ...overrides });
    brokers.push(broker);
    return broker;
  };
  const write = (broker, patch) => broker.submit({ intent, config, decisionId, authorize(account) {
    assert.equal(account.ready, true);
    events.push('authorize');
  }, report: async (result) => events.push(['report', result.status]), ...patch });
  return { make, write, events, client, stateDirectory, setRow: (value) => { row = value; }, setClock: (value) => { clock = value; },
    setTickerTime: (value) => { tickerTime = value; } };
}

async function seedResting(h, { reduceOnly = false, acknowledged = true, timeInForce = 'PostOnly', revision } = {}) {
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const orderLinkId = 'cz' + hash(agentId).slice(0, 10) + hash(decisionId).slice(0, 24);
  const body = { category: 'linear', symbol: 'BTCUSDT', positionIdx: 1, orderLinkId,
    side: reduceOnly ? 'Sell' : 'Buy', reduceOnly, orderType: 'Limit', timeInForce, qty: '2', price: '9.5' };
  const ledger = await openBrokerLedger({ stateDirectory: h.stateDirectory, identity: 'testnet:456:' + agentId });
  const ref = 'c-' + orderLinkId;
  await ledger.put({ ref, kind: 'create', symbol: body.symbol, orderLinkId, decisionId, body, preparedAt: 1699999999000,
    ...(revision !== undefined && { revision }),
    ...(!reduceOnly && { entrySetup: 'continuation' }) });
  if (acknowledged) await ledger.noteOrderId(ref, 'exchange-order');
  await ledger.close();
  return body;
}

test('the last asynchronous entry check runs after the quote and before synchronous dispatch', async (t) => {
  for (const confirmed of [false, true]) {
    const h = await setup(t);
    const quote = h.client.getBestQuote;
    h.client.getBestQuote = async () => { h.events.push('quote'); return quote(); };
    const broker = await h.make();
    await h.write(broker, { refreshEntry: async () => {
      await Promise.resolve();
      h.events.push('confirm');
      return confirmed;
    } });
    assert.deepEqual(h.events.filter(item => typeof item === 'string'),
      confirmed ? ['quote', 'confirm', 'prepared', 'authorize'] : ['quote', 'confirm']);
    assert.equal(h.events.some(event => event[0] === 'write'), confirmed);
    if (!confirmed) assert.equal((await broker.snapshot({ config })).ready, true);
  }
});

test('strategy recovery reports external amendments without treating them as authenticated original terms', async (t) => {
  const h = await setup(t, { getExecutions: async () => [] });
  const original = await seedResting(h);
  const live = { ...orderFrom(original, 'New', '0'), price: '9.4', leavesQty: '2', leavesValue: '18.8' };
  h.client.getOpenOrders = async () => [live];
  h.client.getOrder = async () => live;
  const broker = await h.make({ strategyTracking: true });
  const evidence = await broker.strategyEvidence({ config, symbol: 'BTCUSDT', sinceMs: 1699999998000,
    intents: [{ decisionId, action: 'open' }] });
  assert.equal(evidence.positionMode, 'hedge');
  assert.equal(evidence.orders[0].price, '9.4');
  assert.equal(evidence.outcomes[0].amended, true);
  assert.equal(evidence.outcomes[0].status, 'unknown');
  const snapshot = await broker.snapshot({ config });
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.orders[0].remainingNotionalUsdt, '18.8');
  assert.equal(h.events.length, 0);
});

test('stateful terminal IOC and missing dispatch evidence survive broker restart', async (t) => {
  const h = await setup(t, { getExecutions: async () => [] });
  const first = await h.make({ strategyTracking: true });
  await h.write(first, { strategyCheck: { request: { symbol: 'BTCUSDT' }, verify: ({ positions }) => positions.length === 0 } });
  await first.close();
  const restarted = await h.make({ strategyTracking: true });
  const evidence = await restarted.strategyEvidence({ config, symbol: 'BTCUSDT', sinceMs: 1699999998000,
    intents: [{ decisionId, action: 'open' }, { decisionId: secondId, action: 'open' }] });
  assert.deepEqual(evidence.outcomes.map(({ decisionId, status }) => [decisionId, status]),
    [[decisionId, 'filled'], [secondId, 'not_dispatched']]);
  assert.equal(h.events.filter((event) => event[0] === 'write').length, 1);
});

test('a manually amended order is retired only after exact terminal evidence and a flat scope', async (t) => {
  const h = await setup(t, { getExecutions: async () => [] });
  const original = await seedResting(h);
  let live = { ...orderFrom(original, 'New', '0'), price: '9.4', leavesQty: '2', leavesValue: '18.8' };
  h.client.getOpenOrders = async () => live.orderStatus === 'New' ? [live] : [];
  h.client.getOrder = async () => live;
  const broker = await h.make({ strategyTracking: true });
  const request = { config, symbol: 'BTCUSDT', positionIdx: 1, intents: [{ decisionId, action: 'enter' }] };
  await assert.rejects(broker.retireStrategyOrders(request));
  live = { ...live, orderStatus: 'Cancelled', leavesQty: '0' };
  const { outcomes } = await broker.strategyEvidence(request);
  assert.equal(outcomes[0].externalTerminal.status, 'cancelled');
  await broker.retireStrategyOrders(request);
  const settled = await broker.strategyEvidence(request);
  assert.equal(settled.outcomes[0].externalTerminal.status, 'cancelled');
  assert.equal((await broker.snapshot({ config })).ready, true);
  assert.equal(h.events.length, 0);
});

test('operator cancellation does not look like a lost strategy decision after restart', async (t) => {
  const h = await setup(t, { getExecutions: async () => [] });
  const original = await seedResting(h);
  let live = { ...orderFrom(original, 'New', '0'), leavesQty: '2', leavesValue: '19.0' };
  h.client.getOpenOrders = async () => live.orderStatus === 'New' ? [live] : [];
  h.client.getOrder = async () => live;
  h.client.cancelOrder = async (_body, authorize) => {
    authorize();
    live = { ...live, orderStatus: 'Cancelled', leavesQty: '0', cancelType: 'CancelByUser' };
    return { orderId: live.orderId, orderLinkId: live.orderLinkId };
  };
  const broker = await h.make({ strategyTracking: true });
  const { orders } = await broker.snapshot({ config });
  assert.equal((await broker.cancelEntry({ order: orders[0], operationId, config, authorize() {} })).status, 'cancelled');
  await broker.close();
  const restarted = await h.make({ strategyTracking: true });
  await restarted.snapshot({ config });
  const evidence = await restarted.strategyEvidence({ config, symbol: 'BTCUSDT', checkpoint: 1699999998000,
    intents: [{ decisionId, action: 'enter' }] });
  assert.equal(evidence.outcomes[0].status, 'cancelled');
  assert.deepEqual(evidence.unmatchedCompleted, []);
});

test('a manual position stop found at the final scope read blocks the stateful close', async (t) => {
  let exactReads = 0;
  const h = await setup(t, {
    getPositions: async ({ symbol } = {}) => [{ ...position, stopLoss: symbol && ++exactReads > 1 ? '9' : '0' }],
    getExecutions: async () => [],
  });
  const broker = await h.make({ strategyTracking: true });
  await h.write(broker, { intent: { ...intent, action: 'close', reduceOnly: true },
    strategyCheck: { request: { symbol: intent.symbol }, verify: ({ positions }) => positions[0].protection.stopLoss === '0' } });
  assert.equal(exactReads, 2);
  assert.equal(h.events.some((event) => event[0] === 'write'), false);
});

test('a live resting entry is reserved after restart and its partial fill retains the entry setup', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h, { revision: 3 });
  let live = { ...orderFrom(body, 'New', '0'), leavesQty: '2', leavesValue: '19.0' };
  h.client.getOpenOrders = async () => [live];
  h.client.getOrder = async () => live;
  const broker = await h.make();
  const first = await broker.snapshot({ config });
  assert.equal(first.ready, true);
  assert.equal(first.orders[0].remainingNotionalUsdt, '19');
  assert.equal(first.orders[0].timeInForce, 'PostOnly');
  assert.equal(first.orders[0].price, '9.5');
  assert.equal(first.orders[0].quantity, '2');
  assert.equal(first.orders[0].decisionId, decisionId);
  assert.equal(first.orders[0].revision, 3);
  live = { ...live, orderStatus: 'PartiallyFilled', cumExecQty: '1', leavesQty: '1', leavesValue: '9.5', updatedTime: '1699999999500' };
  h.client.getPositions = async () => [{ ...position, size: '1', openTime: 1699999999500 }];
  const partial = await broker.snapshot({ config });
  assert.equal(partial.ready, true);
  assert.equal(partial.positions[0].entrySetup, 'continuation');
  assert.equal(partial.orders[0].remainingNotionalUsdt, '9.5');
  assert.equal(partial.orders[0].filledQuantity, '1');
  await broker.close();
  const restarted = await h.make();
  assert.equal((await restarted.snapshot({ config })).positions[0].entrySetup, 'continuation');
  live = { ...live, orderStatus: 'Cancelled' };
  h.client.getOpenOrders = async () => [];
  assert.equal((await restarted.snapshot({ config })).positions[0].entrySetup, 'continuation');
});

test('an acknowledged resting order missing from the account list cannot release risk reservations', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h);
  h.setRow({ ...orderFrom(body, 'New', '0'), leavesQty: '2', leavesValue: '19' });
  const broker = await h.make();
  assert.equal((await broker.snapshot({ config })).ready, false);
  h.client.getOpenOrders = async () => [{ ...orderFrom(body, 'New', '0'), price: '9.4', leavesQty: '2', leavesValue: '18.8' }];
  assert.equal((await broker.snapshot({ config })).ready, false);
  h.setRow(orderFrom(body, 'Cancelled', '0'));
  h.client.getOpenOrders = async () => [];
  assert.equal((await broker.snapshot({ config })).ready, true);
});

test('reports resting order transitions after restart and retries delivery without duplicating acknowledged events', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h, { acknowledged: false });
  let live = { ...orderFrom(body, 'PartiallyFilled', '1'), leavesQty: '1', leavesValue: '9.5', updatedTime: '1699999999500' };
  h.client.getOpenOrders = async () => live.orderStatus === 'PartiallyFilled' ? [live] : [];
  h.client.getOrder = async () => live;
  h.client.getPositions = async () => [{ ...position, size: '1', openTime: 1699999999500 }];
  const initial = await h.make();
  assert.equal((await initial.snapshot({ config })).ready, true);
  await initial.close();
  const broker = await h.make();
  const reports = [];
  assert.equal((await broker.snapshot({ config, report: (event) => reports.push(event) })).ready, true);
  await broker.snapshot({ config, report: (event) => reports.push(event) });
  assert.deepEqual(reports, [{ decisionId, symbol: 'BTCUSDT', status: 'partial', orderId: 'exchange-order',
    orderLinkId: body.orderLinkId, filledQuantity: '1' }]);
  live = { ...live, orderStatus: 'Cancelled' };
  await broker.snapshot({ config, report: () => { throw new Error('Journal unavailable'); } });
  await broker.close();
  const restarted = await h.make();
  await restarted.snapshot({ config, report: (event) => reports.push(event) });
  assert.deepEqual(reports.at(-1), { ...reports[0], status: 'cancelled' });
});

test('a stale open row cannot roll back a durably observed cancellation', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h);
  const ledger = await openBrokerLedger({ stateDirectory: h.stateDirectory, identity: 'testnet:456:' + agentId });
  // Simulate process exit after persisting the terminal exchange event and before compacting its create record.
  await ledger.noteOrderEvent('c-' + body.orderLinkId, { status: 'cancelled', filledQuantity: '0' });
  await ledger.close();
  const live = { ...orderFrom(body, 'New', '0'), leavesQty: '2', leavesValue: '19' };
  h.client.getOpenOrders = async () => [live];
  const broker = await h.make();
  const reports = [];
  assert.equal((await broker.snapshot({ config, report: (event) => reports.push(event) })).ready, false);
  assert.deepEqual(reports.map((event) => event.status), ['cancelled']);
});

test('cancels the exact journaled resting exit and cannot cancel foreign orders', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h, { reduceOnly: true, timeInForce: 'GTC' });
  const foreign = { ...orderFrom(body, 'New', '0'), orderId: 'foreign-exit', orderLinkId: 'foreign', leavesQty: '2', leavesValue: '19' };
  let live = { ...orderFrom(body, 'New', '0'), leavesQty: '2', leavesValue: '19' };
  h.client.getPositions = async () => [position];
  h.client.getOpenOrders = async () => [foreign, ...(live.orderStatus === 'New' ? [live] : [])];
  h.client.getOrder = async ({ orderId }) => orderId === 'exchange-order' ? live : foreign;
  h.client.cancelOrder = async (request, authorize) => {
    assert.deepEqual(request, { category: 'linear', symbol: 'BTCUSDT', orderId: live.orderId });
    authorize();
    live = { ...live, orderStatus: 'Cancelled', leavesQty: '0', leavesValue: '0' };
    h.events.push('cancel');
  };
  const broker = await h.make();
  const { orders: [manual, order] } = await broker.snapshot({ config });
  const authorize = () => h.events.push('authorized');
  assert.equal((await broker.cancelOrder({ config, order: { ...manual, ownerAgentId: agentId }, operationId, authorize })).status, 'uncertain');
  assert.deepEqual(await broker.cancelOrder({ config, order, operationId, authorize }),
    { status: 'cancelled', orderId: 'exchange-order', orderLinkId: body.orderLinkId, filledQuantity: '0' });
  assert.equal((await broker.cancelOrder({ config, order, operationId, authorize })).status, 'cancelled');
  assert.deepEqual(h.events, ['authorized', 'cancel']);
});

test('reserves an unaccounted partial fill and still permits cancellation after the position disappears', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h);
  let live = { ...orderFrom(body, 'PartiallyFilled', '1'), leavesQty: '1', leavesValue: '9.5' };
  h.client.getOpenOrders = async () => live.orderStatus === 'PartiallyFilled' ? [live] : [];
  h.client.getOrder = async () => live;
  h.client.cancelOrder = async (_request, authorize) => {
    authorize();
    live = { ...live, orderStatus: 'Cancelled' };
  };
  const broker = await h.make();
  const snapshot = await broker.snapshot({ config });
  assert.equal(snapshot.ready, false);
  assert.equal(snapshot.ordersReady, true);
  assert.equal(snapshot.orders[0].remainingNotionalUsdt, '19');
  assert.equal((await broker.cancelOrder({ config, order: snapshot.orders[0], operationId, authorize: () => true })).status, 'cancelled');
});

test('a late cancellation confirmation reports both original order and selected cancellation after restart', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h, { reduceOnly: true, timeInForce: 'GTC', revision: 7 });
  let live = { ...orderFrom(body, 'New', '0'), leavesQty: '2', leavesValue: '19' };
  h.client.getOpenOrders = async () => live.orderStatus === 'New' ? [live] : [];
  h.client.getOrder = async () => live;
  h.client.cancelOrder = async (_request, authorize) => {
    authorize();
    h.events.push('cancel');
    throw new Error('Cancel acknowledgement was lost');
  };
  const initial = await h.make();
  const { orders: [order] } = await initial.snapshot({ config });
  const request = { config, order, operationId, revision: 8, authorize: () => true };
  assert.equal((await initial.cancelOrder(request)).status, 'uncertain');
  await initial.close();
  live = { ...live, orderStatus: 'Cancelled' };
  const restarted = await h.make();
  const reports = [];
  assert.equal((await restarted.snapshot({ config, report: (event) => reports.push(event) })).ready, true);
  assert.deepEqual(reports.map((event) => [event.decisionId, event.status, event.revision]),
    [[decisionId, 'cancelled', 7], [operationId, 'cancelled', 8]]);
  assert.deepEqual(h.events, ['cancel']);
});

test('a definitive cancellation rejection still reports an order that raced to a terminal fill', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h, { reduceOnly: true });
  let live = { ...orderFrom(body, 'New', '0'), leavesQty: '2', leavesValue: '19' };
  h.client.getOpenOrders = async () => live.orderStatus === 'New' ? [live] : [];
  h.client.getOrder = async () => live;
  h.client.cancelOrder = async (_request, authorize) => {
    authorize();
    live = orderFrom(body);
    throw new BybitRequestError({ retCode: 110017 });
  };
  const broker = await h.make();
  const { orders: [order] } = await broker.snapshot({ config });
  const outcome = await broker.cancelOrder({ config, order, operationId, revision: 3, authorize: () => true });
  assert.equal(outcome.status, 'filled');
  assert.equal(outcome.filledQuantity, '2');
});

test('reconciles an exchange-reduced resting exit and keeps its authorized price fixed', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h, { reduceOnly: true, timeInForce: 'GTC' });
  let live = { ...orderFrom(body, 'New', '0'), qty: '1', leavesQty: '1', leavesValue: '9.5' };
  h.client.getOpenOrders = async () => live.orderStatus === 'New' ? [live] : [];
  h.client.getOrder = async () => live;
  const broker = await h.make();
  const snapshot = await broker.snapshot({ config });
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.orders[0].quantity, '1');
  live = { ...live, price: '9.4' };
  assert.equal((await broker.snapshot({ config })).ready, false);
  live = { ...live, price: body.price, orderStatus: 'Filled', cumExecQty: '1' };
  assert.equal((await broker.snapshot({ config })).ready, true);
});

test('keeps the approved remaining GTC sell exposure after reconnecting to a smaller exchange estimate', async (t) => {
  const sell = { ...restingOpen, positionIdx: 2, side: 'Sell', limitOrder: { ...restingOpen.limitOrder, timeInForce: 'GTC' } };
  const h = await setup(t, {
    getPositions: async ({ symbol } = {}) => symbol ? [{ ...flat, positionIdx: 2 }] : [],
  });
  let live;
  h.client.placeOrder = async (body, authorize) => {
    authorize();
    live = { ...orderFrom(body, 'New', '0'), leavesQty: '2', leavesValue: '19' };
    return { orderId: live.orderId, orderLinkId: live.orderLinkId };
  };
  h.client.getOrder = async () => live;
  h.client.getOpenOrders = async () => live ? [live] : [];
  const broker = await h.make();
  await h.write(broker, { intent: sell, authorize(_snapshot, planned) { assert.equal(planned.entryNotionalUsdt, '20.04'); } });
  await broker.close();
  const restarted = await h.make();
  assert.equal((await restarted.snapshot({ config })).orders[0].remainingNotionalUsdt, '20.04');
});

test('a protective close confirms cancellation then sizes the IOC from the latest position after a racing fill', async (t) => {
  const h = await setup(t);
  const body = await seedResting(h);
  let live = { ...orderFrom(body, 'PartiallyFilled', '1'), leavesQty: '1', leavesValue: '9.5', updatedTime: '1699999999500' };
  const closeTransport = h.client.placeOrder;
  h.client.getPositions = async () => [{ ...position, size: live.cumExecQty, openTime: 1699999999500 }];
  h.client.getOpenOrders = async () => live.orderStatus === 'PartiallyFilled' ? [live] : [];
  h.client.getOrder = async ({ orderLinkId }) => orderLinkId === body.orderLinkId ? live : undefined;
  h.client.cancelOrder = async (_request, authorize) => {
    authorize();
    h.events.push('cancel');
    live = { ...live, orderStatus: 'Filled', cumExecQty: '2', leavesQty: '0', leavesValue: '0' };
  };
  h.client.placeOrder = async (request, authorize) => {
    assert.equal(live.orderStatus, 'Filled');
    return closeTransport(request, authorize);
  };
  const broker = await h.make();
  await h.write(broker, { decisionId: secondId, protective: true, intent: { action: 'close', symbol: 'BTCUSDT', positionIdx: 1 } });
  const [submitted] = h.events.filter((event) => event[0] === 'write').map(([, request]) => request);
  assert.equal(submitted?.timeInForce, 'IOC');
  assert.equal(submitted.qty, '2');
  assert.equal(submitted.reduceOnly, true);
  assert.equal(h.events.filter((event) => event === 'authorize').length, 2);
});

test('rejects explicit limit dispatch when the account could silently adjust the price', async (t) => {
  const reports = [];
  const h = await setup(t, { getTradeBehaviour: async () => ({ lpaPerp: false }) });
  const broker = await h.make();
  await h.write(broker, { intent: restingOpen, report: (event) => reports.push(event) });
  assert.equal(reports[0]?.status, 'rejected');
  assert.match(reports[0]?.explanation, /цен/u);
  assert.deepEqual(h.events, []);
  await h.write(broker, { decisionId: secondId });
  assert.equal(h.events.filter((event) => event[0] === 'write').length, 1);
});

test('records the matching-engine quote time, actual dispatch and exact fills without waiting in the order path', async (t) => {
  const observed = [];
  const requested = Promise.withResolvers();
  const results = Promise.withResolvers();
  t.after(() => results.resolve([]));
  const h = await setup(t, {
    getOrderExecutions(query) { requested.resolve(query); return results.promise; },
  });
  h.setTickerTime(1699999999800);
  const broker = await h.make();
  const submission = h.write(broker, { onTiming: (event) => observed.push(event) });
  await submission;
  assert.equal(observed.length, 2);
  const query = await requested.promise;
  assert.equal(query.orderId, 'exchange-order');
  assert.equal(query.symbol, 'BTCUSDT');
  const orderLinkId = query.orderLinkId;
  assert.deepEqual(observed, [
    { stage: 'orderbook', atMs: 1699999999800, orderLinkId },
    { stage: 'submission', atMs: 1700000000000, orderLinkId },
  ]);
  results.resolve([
    { ...query, execId: 'first', execTime: '1700000000100', execQty: '2', execType: 'Trade' },
    { ...query, execId: 'second', execTime: '1700000000200', execQty: '1.9', execType: 'Trade' },
  ]);
  await broker.close();
  assert.deepEqual(observed.at(-1), { stage: 'execution', atMs: 1700000000100, lastAtMs: 1700000000200,
    orderId: 'exchange-order', orderLinkId });
});

test('records an unavailable exact execution time after terminal reconciliation without substituting order update time', async (t) => {
  const observed = [];
  let visible = false, historyReads = 0;
  const h = await setup(t, {
    getOrderExecutions() { historyReads++; return []; },
  });
  const lookup = h.client.getOrder;
  h.client.getOrder = async () => visible ? { ...(await lookup()), updatedTime: '1700000000500' } : undefined;
  const broker = await h.make();
  await h.write(broker, { onTiming: (event) => observed.push(event) });
  assert.equal(historyReads, 0);
  visible = true;
  assert.equal((await broker.snapshot({ config })).ready, true);
  await broker.close();
  assert.equal(historyReads, 2);
  assert.deepEqual(observed.at(-1), { stage: 'execution', atMs: null, orderId: 'exchange-order',
    orderLinkId: observed[1].orderLinkId });
});

test('all positions on the connected account can be closed regardless of funding sequence or prior order journal', async (t) => {
  const live = { ...position, positionIdx: 0, seq: 501, openTime: 1699999900000 };
  const h = await setup(t, {
    getKeyInfo: async () => ({ ...keyInfo, isMaster: true, parentUid: '' }),
    getPositions: async ({ symbol } = {}) => {
      assert(symbol === undefined || symbol === live.symbol);
      return [{ ...live, ...(symbol !== undefined && { seq: 502 }) }];
    },
    getOpenOrders: async ({ symbol } = {}) => symbol ? [] : [
      { symbol: 'ETHUSDT', positionIdx: 0, orderId: 'foreign-entry', orderStatus: 'New', reduceOnly: false, side: 'Buy', leavesValue: '10' },
    ],
    getExecutions: async () => assert.fail('Closing an account position must not query execution history'),
  });
  const broker = await h.make({ positionMode: undefined });
  const snapshot = await broker.snapshot({ config });
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.positions[0].ownerAgentId, agentId);
  assert.equal(snapshot.positions[0].openedAtMs, live.openTime);
  assert.equal(Object.hasOwn(snapshot.positions[0], 'seq'), false);
  assert.equal(snapshot.orders[0].ownerAgentId, undefined);
  delete live.seq;
  await h.write(broker, { intent: { action: 'close', symbol: live.symbol, positionIdx: 0 } });
  const [submitted] = h.events.filter((event) => event[0] === 'write').map(([, body]) => body);
  assert.equal(submitted?.reduceOnly, true);
  assert.equal(submitted.qty, live.size);
  assert.equal(submitted.positionIdx, 0);
  assert.equal(submitted.side, 'Sell');
});

const profitClose = { action: 'close', symbol: 'BTCUSDT', positionIdx: 1, reduceOnly: true,
  profitExit: { targetNetPct: 2, roundTripFeePct: 0.2 } };

test('does not send an ACE-style profit exit when the mark is above target and bids are below it', async (t) => {
  const asset = { ...position, symbol: 'ACEUSDT', size: '274.9', avgPrice: '0.07232396', markPrice: '0.07461' };
  const reads = [];
  const reports = [];
  const h = await setup(t, {
    getPositions: async () => [asset],
    getInstrument: async () => ({ ...instrument, symbol: asset.symbol, priceFilter: { ...instrument.priceFilter,
      minPrice: '0.00001', tickSize: '0.00001' } }),
    getTakerFeeRate: async (symbol) => { reads.push(['fee', symbol]); return '0.001'; },
    getBestQuote: async (symbol, options) => {
      reads.push(['book', symbol, options]);
      return { symbol, bid1Price: '0.07233', ask1Price: '0.07235', serverTime: 1700000000000,
        bids: [['0.07233', '5000']], asks: [['0.07235', '5000']] };
    },
  });
  await h.write(await h.make(), { intent: { ...profitClose, symbol: asset.symbol }, report: (event) => reports.push(event) });
  assert.deepEqual(reads, [['fee', 'ACEUSDT'], ['book', 'ACEUSDT', { depth: 50 }]]);
  assert.deepEqual(h.events, []);
  assert.deepEqual(reports.map(({ status }) => status), ['rejected']);
  assert.match(reports[0].explanation, /порог/iu);
  assert.match(reports[0].explanation, /0\.07461/u);
  assert.match(reports[0].explanation, /0\.07233/u);
});

test('reports verified depth, the bounded IOC price and the actual average of a protected fill', async (t) => {
  const reads = [];
  const reports = [];
  const sent = [];
  let order;
  const h = await setup(t, {
    getPositions: async () => [{ ...position, avgPrice: '10', markPrice: '10.3' }],
    getTakerFeeRate: async (symbol) => { reads.push(['fee', symbol]); return '0.0011'; },
    getBestQuote: async (symbol, options) => {
      reads.push(['book', symbol, options]);
      return { symbol, bid1Price: '10.25', ask1Price: '10.26', serverTime: 1700000000000,
        bids: [['10.25', '0.7'], ['10.24', '0.6'], ['10.23', '0.7']], asks: [['10.26', '2']] };
    },
    placeOrder: async (body, beforeSend) => {
      beforeSend();
      sent.push(body);
      order = { ...orderFrom(body), avgPrice: '10.24' };
      return { orderId: order.orderId, orderLinkId: body.orderLinkId };
    },
    getOrder: async () => order,
  });
  await h.write(await h.make(), { intent: profitClose, report: (event) => reports.push(event) });
  assert.deepEqual(reads, [['fee', 'BTCUSDT'], ['book', 'BTCUSDT', { depth: 50 }]]);
  assert.deepEqual(sent.map(({ qty, price, reduceOnly, timeInForce }) => ({ qty, price, reduceOnly, timeInForce })),
    [{ qty: '2', price: '10.23', reduceOnly: true, timeInForce: 'IOC' }]);
  assert.deepEqual(reports.map(({ status }) => status), ['accepted', 'filled']);
  assert.match(reports[0].explanation, /bid 10\.25.*ask 10\.26.*10\.23/u);
  assert.match(reports[1].explanation, /10\.24/u);
});

test('a failed signed fee read stops a profit exit without affecting an ordinary reduce-only exit', async (t) => {
  const reports = [];
  const reads = [];
  const h = await setup(t, {
    getPositions: async () => [{ ...position, avgPrice: '10' }],
    getTakerFeeRate: async (symbol) => { reads.push(['fee', symbol]); throw new Error('private fee error'); },
    getBestQuote: async (symbol, options) => {
      reads.push(['book', symbol, options]);
      return { symbol, bid1Price: '9.99', ask1Price: '10', serverTime: 1700000000000 };
    },
  });
  const broker = await h.make();
  await h.write(broker, { intent: profitClose, report: (event) => reports.push(event) });
  assert.deepEqual(h.events, []);
  assert.deepEqual(reads, [['fee', 'BTCUSDT']]);
  assert.equal(reports[0].status, 'rejected');
  assert.match(reports[0].explanation, /комисси/iu);
  assert.doesNotMatch(reports[0].explanation, /private/u);

  await h.write(broker, { decisionId: secondId, intent: { action: 'close', symbol: 'BTCUSDT', positionIdx: 1, reduceOnly: true } });
  assert.deepEqual(reads, [['fee', 'BTCUSDT'], ['book', 'BTCUSDT', undefined]]);
  assert.equal(h.events.filter((event) => Array.isArray(event) && event[0] === 'write').length, 1);
});

test('profit exit does not stage a price against an entry basis that changed during preflight', async (t) => {
  const reports = [];
  const h = await setup(t, {
    getPositions: async ({ symbol } = {}) => [{ ...position, avgPrice: symbol ? '10.1' : '10' }],
    getTakerFeeRate: async () => '0.001',
    getBestQuote: async () => assert.fail('must not calculate a price from a changed cost basis'),
  });
  await h.write(await h.make(), { intent: profitClose, report: (event) => reports.push(event) });
  assert.deepEqual(h.events, []);
  assert.equal(reports[0].status, 'rejected');
  assert.match(reports[0].explanation, /изменились/u);
});

test('projects measured position economics and official open time without copying raw or invented fields', async (t) => {
  const updatedTime = '1699999998000';
  const h = await setup(t, {
    getPositions: async () => [
      { ...position, avgPrice: '11.25', unrealisedPnl: '-2.50', leverage: '3', openTime: 1699999900000, updatedTime, secret: 'private' },
      { ...position, symbol: 'ETHUSDT', avgPrice: 'malformed', unrealisedPnl: '0.00', leverage: '', openTime: 0, updatedTime },
      { ...position, symbol: 'SOLUSDT', unrealisedPnl: '', leverage: 'Infinity', openTime: 1700000000001, updatedTime },
      { ...position, symbol: 'ADAUSDT', unrealisedPnl: 'NaN', leverage: '0', openTime: 1699999900, updatedTime },
    ],
  });
  const broker = await h.make();
  const { ready, positions: [measured, neutral, future, seconds] } = await broker.snapshot({ config });
  assert.equal(ready, true);
  assert.equal(measured.entryPrice, '11.25');
  assert.equal(measured.markPrice, '10');
  assert.equal(measured.unrealizedPnlUsdt, '-2.50');
  assert.equal(measured.leverage, '3');
  assert.equal(measured.openedAtMs, 1699999900000);
  assert.equal(measured.secret, undefined);
  assert.equal(measured.updatedTime, undefined);
  assert.equal(neutral.entryPrice, undefined);
  assert.equal(neutral.unrealizedPnlUsdt, '0.00');
  assert.equal(neutral.leverage, undefined);
  assert.equal(neutral.openedAtMs, undefined);
  assert.equal(future.openedAtMs, undefined);
  assert.equal(seconds.openedAtMs, undefined);
  assert.equal(future.unrealizedPnlUsdt, undefined);
  assert.equal(future.leverage, undefined);
  assert.deepEqual(h.events, []);
});

test('resolves exact one-way and observed hedge indexes without using ledger, orders, or mutations', async (t) => {
  const reads = [];
  const h = await setup(t, {
    getPositions: async ({ symbol } = {}) => {
      reads.push(symbol);
      if (symbol === 'BTCUSDT') return [{ ...flat, positionIdx: 0 }];
      return [{ ...flat, symbol }, { ...flat, symbol, positionIdx: 2 }];
    },
    getOpenOrders: async () => assert.fail('Scope lookup does not read working orders'),
    getOrder: async () => assert.fail('Scope lookup does not read or reconcile order state'),
  });
  const broker = await h.make({ positionMode: undefined });
  const resolve = (symbol, direction) => broker.resolveScope({ config, symbol, direction });
  assert.deepEqual(await resolve('BTCUSDT', 'long'), { symbol: 'BTCUSDT', positionIdx: 0 });
  assert.deepEqual(await resolve('BTCUSDT', 'short'), { symbol: 'BTCUSDT', positionIdx: 0 });
  assert.deepEqual(await resolve('ETHUSDT', 'long'), { symbol: 'ETHUSDT', positionIdx: 1 });
  assert.deepEqual(await resolve('ETHUSDT', 'short'), { symbol: 'ETHUSDT', positionIdx: 2 });
  assert.deepEqual(reads, ['BTCUSDT', 'BTCUSDT', 'ETHUSDT', 'ETHUSDT']);
  assert.deepEqual(h.events, []);
});

test('scope resolution fails closed on wrong account, environment, direction, mixed mode, foreign or incomplete rows', async (t) => {
  const h = await setup(t);
  let rows = [flat];
  let accountChecks = 0, positionChecks = 0;
  h.client.getKeyInfo = async () => { accountChecks++; return keyInfo; };
  h.client.getPositions = async () => { positionChecks++; return rows; };
  const broker = await h.make({ positionMode: undefined });
  const request = { config, symbol: 'BTCUSDT', direction: 'short' };
  assert.equal(await broker.resolveScope({ ...request, config: { ...config, environment: 'mainnet' } }), undefined);
  assert.equal(await broker.resolveScope({ ...request, direction: 'sell' }), undefined);
  assert.equal(await broker.resolveScope({ ...request, symbol: 'ETHBTC' }), undefined);
  assert.equal(accountChecks, 0);
  assert.equal(positionChecks, 0);
  assert.equal(await broker.resolveScope(request), undefined, 'cannot infer an unobserved short slot');
  for (const bad of [[], null, [{ ...flat, positionIdx: 0 }, { ...flat, positionIdx: 2 }],
    [{ ...flat, positionIdx: 2 }, { ...flat, positionIdx: 2 }], [{ ...flat, positionIdx: 2, symbol: 'ETHUSDT' }],
    [{ ...flat, positionIdx: 2, size: 'bad' }], [{ ...position, positionIdx: 2 }]]) {
    rows = bad;
    assert.equal(await broker.resolveScope(request), undefined);
  }
  const before = positionChecks;
  h.client.getKeyInfo = async () => ({ ...keyInfo, userID: 999 });
  rows = [{ ...flat, positionIdx: 2 }];
  assert.equal(await broker.resolveScope(request), undefined);
  assert.equal(positionChecks, before, 'do not read position on a wrong account');
  await broker.close();
  h.client.getKeyInfo = async () => keyInfo;
  const dedicated = await h.make();
  rows = [{ ...flat, positionIdx: 0 }];
  assert.equal(await dedicated.resolveScope(request), undefined, 'a one-way result cannot override configured Hedge mode');
  assert.deepEqual(h.events, []);
});

test('scope resolution explains missing position evidence without exposing an upstream error', async (t) => {
  const h = await setup(t);
  const broker = await h.make({ positionMode: undefined });
  const notes = [];
  const request = { config, symbol: 'BTCUSDT', direction: 'short', onRejection: (text) => notes.push(text) };
  h.client.getPositions = async () => [];
  assert.equal(await broker.resolveScope(request), undefined);
  h.client.getPositions = async () => [flat];
  assert.equal(await broker.resolveScope(request), undefined);
  h.client.getPositions = async () => { throw new Error('do-not-export'); };
  assert.equal(await broker.resolveScope(request), undefined);
  assert.deepEqual(notes, [
    'Bybit не вернул данные о режиме позиции по этому тикеру.',
    'Ответ Bybit не подтверждает слот позиции для нужной стороны.',
    'Не удалось прочитать состояние позиции по этому тикеру на Bybit.',
  ]);
});

test('scope resolution attaches safe Bybit error codes and transport categories to the failed read', async (t) => {
  const h = await setup(t);
  const broker = await h.make({ positionMode: undefined });
  const notes = [];
  const request = { config, symbol: 'BTCUSDT', direction: 'short', onRejection: (text) => notes.push(text) };
  const requestFailure = (fields) => Object.assign(new BybitRequestError({ message: 'do-not-export-upstream-text' }), fields);
  for (const fields of [{ kind: 'exchange', retCode: 10005 }, { kind: 'http', httpStatus: 429 },
    { kind: 'timeout' }, { kind: 'invalidResponse' }]) {
    h.client.getPositions = async () => { throw requestFailure(fields); };
    assert.equal(await broker.resolveScope(request), undefined);
  }
  h.client.getKeyInfo = async () => { throw requestFailure({ kind: 'exchange', retCode: 10010 }); };
  assert.equal(await broker.resolveScope(request), undefined);
  assert.deepEqual(notes, [
    'Не удалось прочитать состояние позиции по этому тикеру на Bybit. Код Bybit 10005 — у API-ключа недостаточно прав.',
    'Не удалось прочитать состояние позиции по этому тикеру на Bybit. Bybit вернул HTTP 429.',
    'Не удалось прочитать состояние позиции по этому тикеру на Bybit. Истекло время ожидания ответа Bybit.',
    'Не удалось прочитать состояние позиции по этому тикеру на Bybit. Ответ Bybit не соответствует ожидаемому формату.',
    'Не удалось подтвердить, что Bybit отвечает за привязанный счёт. Код Bybit 10010 — IP не входит в список разрешённых для ключа.',
  ]);
  assert.deepEqual(h.events, []);
});

test('entry metadata survives restart when the exchange open time matches the terminal partial fill', async (t) => {
  const openingTime = 1699999999500;
  const h = await setup(t);
  h.setTickerTime(1699999999000);
  const manual = { ...position, symbol: 'ETHUSDT', positionIdx: 0, openTime: 1699999900000,
    entrySetup: 'continuation', entryPriceDeltaPct: -8 };
  let live;
  let body;
  h.client.getPositions = async ({ symbol } = {}) => symbol === 'BTCUSDT' ? [live ?? flat] : [manual, ...(live ? [live] : [])];
  h.client.getExecutions = async () => assert.fail('Entry setup must not require execution history');
  h.client.placeOrder = async (order, beforeSend) => {
    beforeSend();
    body = order;
    live = { ...position, size: body.qty, openTime: openingTime, entrySetup: 'continuation' };
    h.events.push(['write', body]);
    return { orderId: 'exchange-order', orderLinkId: body.orderLinkId };
  };
  const opts = { positionMode: undefined };
  const broker = await h.make(opts);
  const first = await broker.snapshot({ config });
  assert.equal(first.exclusive, true);
  assert.equal(first.positions[0].ownerAgentId, agentId);
  assert.equal(first.positions[0].entrySetup, undefined);
  await h.write(broker, { intent: { ...intent, entrySetup: 'reversal', entryPriceDeltaPct: -6.325 } });
  assert.equal(h.events.filter(event => event[0] === 'write').length, 1);
  assert.equal(Object.hasOwn(body, 'entrySetup'), false);
  assert.equal(Object.hasOwn(body, 'entryPriceDeltaPct'), false);
  const pending = await broker.snapshot({ config });
  assert.equal(pending.ready, false);
  assert.equal(pending.positions.find(row => row.symbol === 'BTCUSDT').entrySetup, undefined);
  assert.equal(pending.positions.find(row => row.symbol === 'BTCUSDT').entryPriceDeltaPct, undefined);
  await broker.close();
  live.size = '1';
  h.setRow({ ...orderFrom(body, 'PartiallyFilledCanceled', live.size), updatedTime: '1699999999600' });
  const restarted = await h.make(opts);
  const found = await restarted.snapshot({ config });
  const owned = found.positions.find(row => row.symbol === 'BTCUSDT');
  assert.equal(found.ready, true);
  assert.equal(owned.ownerAgentId, agentId);
  assert.equal(owned.entrySetup, 'reversal');
  assert.equal(owned.entryPriceDeltaPct, -6.325);
  assert.equal(found.positions.find(row => row.symbol === 'ETHUSDT').entryPriceDeltaPct, undefined);
  assert.equal(owned.openedAtMs, openingTime);
  live.size = '1.000000000000000001';
  assert.equal((await restarted.snapshot({ config })).positions.find(row => row.symbol === 'BTCUSDT').entryPriceDeltaPct, undefined);
  live.size = '1';
  live.openTime = 1699999999700; // A later position can have the same size and side.
  const changed = await restarted.snapshot({ config });
  const changedPosition = changed.positions.find(row => row.symbol === 'BTCUSDT');
  assert.equal(changedPosition.ownerAgentId, agentId);
  assert.equal(changedPosition.entrySetup, undefined);
  assert.equal(changedPosition.entryPriceDeltaPct, undefined);
  assert.equal(changedPosition.openedAtMs, live.openTime);
});

test('recovers the entry price deviation without an entry setup after an uncertain order response', async (t) => {
  const h = await setup(t);
  h.setTickerTime(1699999999000);
  let live, body;
  h.client.getPositions = async ({ symbol } = {}) => symbol ? [live ?? flat] : (live ? [live] : []);
  h.client.placeOrder = async (order, beforeSend) => {
    beforeSend();
    body = order;
    live = { ...position, size: body.qty, openTime: 1699999999500 };
    throw new Error('test: response lost after dispatch');
  };
  const broker = await h.make();
  await h.write(broker, { intent: { ...intent, entryPriceDeltaPct: 1.25 } });
  assert.deepEqual(h.events.at(-1), ['report', 'uncertain']);
  assert.equal((await broker.snapshot({ config })).positions[0].entryPriceDeltaPct, undefined);
  await broker.close();
  h.setRow({ ...orderFrom(body), updatedTime: '1699999999600' });
  const restarted = await h.make();
  const snapshot = await restarted.snapshot({ config });
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.positions[0].entrySetup, undefined);
  assert.equal(snapshot.positions[0].entryPriceDeltaPct, 1.25);
});

test('a foreign working reduce-only order blocks only its Bybit slot', async (t) => {
  const h = await setup(t);
  h.client.getOpenOrders = async () => [{ symbol: 'BTCUSDT', positionIdx: 1, orderId: 'manual-exit',
    orderStatus: 'Untriggered', reduceOnly: true, side: 'Sell' }];
  const broker = await h.make({ positionMode: undefined });
  const snapshot = await broker.snapshot({ config });
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.orders[0].ownerAgentId, undefined);
  await h.write(broker);
  assert.equal(h.events.some(event => event[0] === 'write'), false);
});

test('a reduce-only close of an adopted position can coexist with external reduce-only protection', async (t) => {
  const h = await setup(t, {
    getPositions: async () => [position],
    getOpenOrders: async () => [{ symbol: position.symbol, positionIdx: position.positionIdx, orderId: 'external-stop',
      orderStatus: 'Untriggered', reduceOnly: true, side: 'Sell' }],
    cancelOrder: async () => assert.fail('Manual protection must remain untouched'),
  });
  const broker = await h.make();
  await h.write(broker, { intent: { ...intent, action: 'close' } });
  const [, body] = h.events.find(event => event[0] === 'write') ?? [];
  assert.equal(body?.reduceOnly, true);
  assert.equal(body.qty, position.size);
});

test('a legacy sequence-based ledger remains readable without using its sequence as ownership evidence', async (t) => {
  const openedAtMs = 1699999999500;
  const live = { ...position, openTime: openedAtMs };
  const h = await setup(t, { getPositions: async () => [live] });
  const link = 'legacy-open';
  const ref = 'c-' + link;
  const ledger = await openBrokerLedger({ stateDirectory: h.stateDirectory, identity: 'testnet:456:' + agentId });
  await ledger.put({ ref, kind: 'create', symbol: live.symbol, orderLinkId: link, entrySetup: 'continuation',
    preparedAt: openedAtMs - 100, body: { symbol: live.symbol, positionIdx: live.positionIdx,
      side: live.side, qty: live.size, reduceOnly: false, orderLinkId: link } });
  await ledger.complete(ref, { symbol: live.symbol, positionIdx: live.positionIdx, side: live.side, size: live.size,
    seq: '501', openedAtMs });
  await ledger.close();
  const broker = await h.make();
  const snapshot = await broker.snapshot({ config });
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.positions[0].ownerAgentId, agentId);
  assert.equal(snapshot.positions[0].entrySetup, 'continuation');
  assert.equal(snapshot.positions[0].openedAtMs, openedAtMs);
  live.openTime = 0;
  const unknownTime = (await broker.snapshot({ config })).positions[0];
  assert.equal(unknownTime.ownerAgentId, agentId);
  assert.equal(unknownTime.entrySetup, undefined);
  assert.equal(unknownTime.openedAtMs, undefined);
});

test('a same-symbol manual fill or protective order appearing during Cozy confirmation fences the exchange write', async (t) => {
  for (const change of ['position', 'order']) {
    const h = await setup(t);
    const broadSnapshotStarted = Promise.withResolvers();
    let active = false;
    let exactReads = 0;
    h.client.getPositions = async ({ symbol } = {}) => {
      if (!symbol) {
        broadSnapshotStarted.resolve();
        return [];
      }
      exactReads++;
      return active && change === 'position' ? [position] : [flat];
    };
    h.client.getOpenOrders = async ({ symbol } = {}) => symbol && active && change === 'order' ? [
      { symbol: 'BTCUSDT', positionIdx: 1, orderId: 'external-protection', orderStatus: 'Untriggered', reduceOnly: true, side: 'Sell' },
    ] : [];
    const broker = await h.make({ positionMode: undefined,
      confirmConnection: async () => { await broadSnapshotStarted.promise; active = true; return true; } });
    await h.write(broker);
    assert.equal(exactReads, 1);
    assert.equal(h.events.some(event => event[0] === 'write'), false);
    assert.deepEqual(h.events.at(-1), ['report', 'rejected']);
  }
});

test('a terminal order is reconciled without a symbol execution query even after restart', async (t) => {
  const h = await setup(t);
  let live;
  let body;
  h.client.getPositions = async ({ symbol } = {}) => symbol ? [live ?? flat] : (live ? [live] : []);
  h.client.getExecutions = async () => assert.fail('Terminal order reconciliation must not query execution history');
  h.client.placeOrder = async (order, beforeSend) => {
    beforeSend();
    body = order;
    live = { ...position, size: order.qty };
    return { orderId: 'exchange-order', orderLinkId: order.orderLinkId };
  };
  const opts = { positionMode: undefined };
  const broker = await h.make(opts);
  await h.write(broker);
  assert.equal((await broker.snapshot({ config })).ready, false);
  await broker.close();
  h.setRow(orderFrom(body));
  const restarted = await h.make(opts);
  const account = await restarted.snapshot({ config });
  assert.equal(account.ready, true);
  assert.equal(account.positions[0].ownerAgentId, agentId);
  assert.equal(account.positions[0].size, body.qty);
});

test('an exact owned position keeps its entry setup after a partial close and loses it after a full close', async (t) => {
  const h = await setup(t);
  let live;
  let active = true;
  let orderNumber = 0;
  const openTime = 1699999999600;
  h.setTickerTime(1699999999500);
  let partialClose = true;
  h.client.getPositions = async ({ symbol } = {}) => symbol ? [live ?? flat] : (live ? [live] : []);
  h.client.getExecutions = async () => assert.fail('Terminal order lookup is sufficient');
  h.client.placeOrder = async (order, beforeSend) => {
    beforeSend();
    const orderId = `exchange-${++orderNumber}`;
    const partial = order.reduceOnly && partialClose;
    const filledQty = partial ? '1' : order.qty;
    live = partial ? { ...position, size: '2.9', openTime } : order.reduceOnly ? undefined : { ...position, size: order.qty, openTime };
    h.setRow({ ...orderFrom(order, partial ? 'PartiallyFilledCanceled' : 'Filled', filledQty), orderId, updatedTime: '1699999999700' });
    h.events.push(['write', order]);
    return { orderId, orderLinkId: order.orderLinkId };
  };
  const broker = await h.make({ positionMode: undefined, confirmConnection: async () => active });
  await h.write(broker, { intent: { ...intent, entrySetup: 'continuation', entryPriceDeltaPct: -3.25 } });
  const open = h.events.find(event => event[0] === 'write')[1];
  active = false;
  const close = { ...intent, action: 'close', entrySetup: 'reversal', entryPriceDeltaPct: 9.5 };
  await h.write(broker, { intent: close, decisionId: secondId });
  assert.deepEqual(h.events.at(-1), ['report', 'rejected']);
  assert.equal(h.events.filter(event => event[0] === 'write').length, 1);
  active = true;
  await h.write(broker, { intent: close, decisionId: operationId });
  const closeOrders = h.events.filter(event => event[0] === 'write').map(event => event[1]).filter(item => item.reduceOnly);
  assert.equal(closeOrders.length, 1);
  assert.equal(closeOrders[0].side, 'Sell');
  assert.equal(closeOrders[0].qty, open.qty);
  assert.equal(Object.hasOwn(closeOrders[0], 'entrySetup'), false);
  assert.equal(Object.hasOwn(closeOrders[0], 'entryPriceDeltaPct'), false);
  const remaining = (await broker.snapshot({ config })).positions[0];
  assert.equal(remaining.ownerAgentId, agentId);
  assert.equal(remaining.size, '2.9');
  assert.equal(remaining.entrySetup, 'continuation');
  assert.equal(remaining.entryPriceDeltaPct, -3.25);
  partialClose = false;
  await h.write(broker, { intent: close, decisionId: 'c0ffee00-1000-4000-8000-000000000005' });
  assert.deepEqual((await broker.snapshot({ config })).positions, []);
  live = { ...position, size: '1', openTime };
  assert.equal((await broker.snapshot({ config })).positions[0].entryPriceDeltaPct, undefined);
});

test('verifies subaccount and authorizes the fresh account at dispatch, distinguishing acceptance and fill', async (t) => {
  const h = await setup(t);
  const broker = await h.make({ requireSubaccount: true });
  assert.equal((await broker.snapshot({ config })).ready, true);
  await h.write(broker);
  assert.deepEqual(h.events.map(event => Array.isArray(event) ? event[0] + (event[0] === 'report' ? ':' + event[1] : '') : event),
    ['prepared', 'authorize', 'write', 'report:accepted', 'report:filled']);
  const body = h.events.find(event => event[0] === 'write')[1];
  assert.match(body.orderLinkId, /^[A-Za-z0-9_-]{1,36}$/);
  assert.equal(body.timeInForce, 'IOC');
  await h.write(broker);
  assert.equal(h.events.filter(event => event[0] === 'write').length, 1);
});

test('authorization failure at dispatch is preserved and does not send an order', async (t) => {
  const h = await setup(t);
  const broker = await h.make();
  const reason = new Error('test authorizer stopped');
  await assert.rejects(h.write(broker, { authorize() { throw reason; } }), error => error === reason);
  assert.equal(h.events.some(event => event[0] === 'write'), false);
  assert.equal((await broker.snapshot({ config })).ready, true);
});

test('a below-minimum BTC entry sends one lot only after authorization of its planned notional', async (t) => {
  const h = await setup(t, {
    getInstrument: async () => ({ ...instrument,
      lotSizeFilter: { ...instrument.lotSizeFilter, minOrderQty: '0.001', qtyStep: '0.001' } }),
    getBestQuote: async () => ({ symbol: 'BTCUSDT', bid1Price: '43999.9', ask1Price: '44000', serverTime: 1700000000000 }),
  });
  const broker = await h.make();
  const reason = new Error('test risk authorizer stopped');
  const check = { intent: { ...intent, notionalUsdt: 20 }, config: { ...config, limits: { ...config.limits, entryNotionalUsdt: 20 } } };
  const amounts = [];
  await assert.rejects(h.write(broker, { ...check, authorize(_account, { entryNotionalUsdt }) {
    assert.equal(entryNotionalUsdt, '44.088');
    amounts.push(entryNotionalUsdt);
    throw reason;
  } }), (error) => error === reason);
  assert.deepEqual(amounts, ['44.088']);
  assert.equal(h.events.some((event) => event[0] === 'write'), false);

  await h.write(broker, { ...check, decisionId: secondId, authorize(_account, { entryNotionalUsdt }) {
    amounts.push(entryNotionalUsdt);
  } });
  assert.deepEqual(amounts, ['44.088', '44.088']);
  const writes = h.events.filter((event) => event[0] === 'write');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].qty, '0.001');
  assert.equal(Object.hasOwn(writes[0][1], 'entryNotionalUsdt'), false);
});

test('ambiguous writes block another decision even after restart until the original link reconciles', async (t) => {
  const h = await setup(t);
  let body;
  h.client.placeOrder = async (request, beforeSend) => {
    beforeSend();
    body = request;
    h.events.push(['write', body]);
    throw new Error('lost response');
  };
  const first = await h.make();
  await h.write(first);
  assert.deepEqual(h.events.at(-1), ['report', 'uncertain']);
  await first.close();
  const restarted = await h.make();
  assert.equal((await restarted.snapshot({ config })).ready, false);
  await h.write(restarted, { decisionId: secondId });
  assert.equal(h.events.filter(event => event[0] === 'write').length, 1);
  h.setRow(orderFrom(body, 'Cancelled', '0'));
  assert.equal((await restarted.snapshot({ config })).ready, true);
  await h.write(restarted);
  assert.equal(h.events.filter(event => event[0] === 'write').length, 1);
});

test('acceptance without terminal exchange evidence does not report a fill or release the block', async (t) => {
  const h = await setup(t, { getOrder: async () => undefined });
  const broker = await h.make();
  await h.write(broker);
  assert.deepEqual(h.events.filter(value => value[0] === 'report'), [['report', 'accepted']]);
  assert.equal((await broker.snapshot({ config })).ready, false);
});

test('wrong UID, stale ticker and mismatched position mode cannot write', async (t) => {
  const h = await setup(t, { getKeyInfo: async () => ({ ...keyInfo, userID: 999 }) });
  const broker = await h.make();
  assert.equal((await broker.snapshot({ config })).ready, false);
  h.client.getKeyInfo = async () => keyInfo;
  h.setTickerTime(1700000000000 - 31_000);
  await h.write(broker);
  h.setTickerTime(1700000000000);
  h.client.getPositions = async ({ symbol } = {}) => symbol ? [{ ...flat, positionIdx: 0 }] : [];
  await h.write(broker, { decisionId: secondId });
  assert.equal(h.events.some(event => event[0] === 'write'), false);
});

test('closing uses the measured size, opposite side and reduceOnly without switching position mode', async (t) => {
  const h = await setup(t, { getPositions: async () => [position] });
  const broker = await h.make();
  await h.write(broker, { intent: { action: 'close', symbol: intent.symbol, positionIdx: 1, reduceOnly: true } });
  const [, body] = h.events.find(event => event[0] === 'write');
  assert.equal(body.side, 'Sell');
  assert.equal(body.positionIdx, 1);
  assert.equal(Number(body.qty), 2);
  assert.equal(body.reduceOnly, true);
});

test('a slow Cozy confirmation does not age the later Bybit snapshot or closing quote', async (t) => {
  const h = await setup(t);
  const origin = 1700000000000;
  const trace = [];
  let elapsed = 0;
  let live;
  let closing = false;
  const firstClosingSnapshot = Promise.withResolvers();
  h.client.getInstrument = async () => { trace.push('instrument'); return instrument; };
  h.client.getPositions = async ({ symbol } = {}) => {
    trace.push(symbol ? 'scoped-positions' : 'account-positions');
    if (closing && !symbol) firstClosingSnapshot.resolve();
    return symbol ? [live ?? flat] : live ? [live] : [];
  };
  h.client.getOpenOrders = async ({ symbol } = {}) => {
    if (symbol) trace.push('scoped-orders');
    return [];
  };
  h.client.getBestQuote = async () => {
    trace.push('quote');
    return { symbol: intent.symbol, bid1Price: '9.99', ask1Price: '10', serverTime: origin + elapsed };
  };
  h.client.getExecutions = async () => assert.fail('Closing does not need execution history');
  h.client.placeOrder = async (body, beforeSend) => {
    beforeSend();
    trace.push('sent');
    const orderId = body.reduceOnly ? 'close-order' : 'open-order';
    live = body.reduceOnly ? undefined : { ...position, size: body.qty };
    h.setRow({ ...orderFrom(body), orderId });
    h.events.push(['write', body]);
    return { orderId, orderLinkId: body.orderLinkId };
  };
  const broker = await h.make({
    positionMode: undefined, now: () => origin + elapsed, monotonic: () => elapsed,
    confirmConnection: async () => {
      if (closing) {
        await firstClosingSnapshot.promise;
        elapsed += 31_000;
      }
      trace.push('confirm');
      return true;
    },
  });
  await h.write(broker);
  const opening = h.events.find((event) => event[0] === 'write')[1];
  closing = true;
  trace.length = 0;
  await h.write(broker, { intent: { ...intent, action: 'close' }, decisionId: secondId });
  const writes = h.events.filter((event) => event[0] === 'write').map(([, body]) => body);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].reduceOnly, true);
  assert.equal(writes[1].qty, opening.qty);
  assert.equal(trace.filter((step) => step === 'account-positions').length, 2);
  assert.equal(trace.filter((step) => step === 'scoped-positions').length, 1);
  for (const step of ['scoped-positions', 'scoped-orders']) {
    assert.ok(trace.indexOf('confirm') < trace.indexOf(step));
    assert.ok(trace.indexOf(step) < trace.indexOf('quote'));
  }
  assert.ok(trace.indexOf('quote') < trace.indexOf('sent'));
});

test('revoked Cozy connection prevents a write even with tradeable account and book', async (t) => {
  const h = await setup(t, { getPositions: async () => [position] });
  const broker = await h.make({ confirmConnection: async () => false });
  const reports = [];
  await h.write(broker, { intent: { ...intent, action: 'close' }, report: (result) => reports.push(result) });
  assert.equal(h.events.some((event) => Array.isArray(event) && event[0] === 'write'), false);
  assert.match(reports[0].explanation, /Cozy не отправил заявку.*подключение Bybit ещё разрешено/);
});

test('owner execution settings independently bound account age and book age, and update IOC prices', async (t) => {
  const h = await setup(t);
  let elapsed = 0;
  h.client.getPositions = async ({ symbol } = {}) => {
    if (!symbol) elapsed += 1_250;
    return [position];
  };
  let quotes = 0;
  h.client.getBestQuote = async () => {
    quotes++;
    return { symbol: intent.symbol, bid1Price: '9.99', ask1Price: '10', serverTime: 1700000000000 - 600 };
  };
  const broker = await h.make({ monotonic: () => elapsed });
  const report = async (result) => h.events.push(['result', result]);
  const close = { ...intent, action: 'close' };
  const settings = { accountSnapshotMaxAgeMs: 2_000, orderbookMaxAgeMs: 250, marketSlippageBps: 100 };
  broker.setExecutionSettings(settings);
  await h.write(broker, { intent: close, report });
  assert.match(h.events.at(-1)[1].explanation, /Стакан Bybit.*600 мс.*250 мс/);
  assert.equal(quotes, 2);
  broker.setExecutionSettings({ ...settings, accountSnapshotMaxAgeMs: 1_000, orderbookMaxAgeMs: 1_000 });
  await h.write(broker, { intent: close, decisionId: secondId, report });
  assert.match(h.events.at(-1)[1].explanation, /Сверка счёта Bybit.*1250 мс.*1000 мс/);
  assert.equal(quotes, 2);
  broker.setExecutionSettings({ ...settings, orderbookMaxAgeMs: 1_000 });
  assert.throws(() => broker.setExecutionSettings({ ...settings, marketSlippageBps: 1001 }), /execution settings/i);
  await h.write(broker, { intent: close, decisionId: operationId, report });
  const writes = h.events.filter((event) => event[0] === 'write');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].price, '9.9');
  assert.equal(writes[0][1].reduceOnly, true);
});

test('default execution settings permit 30-second data and cap IOC slippage at 50 basis points', async (t) => {
  const h = await setup(t);
  let elapsed = 0;
  const placeOrder = h.client.placeOrder;
  h.client.placeOrder = async (body, beforeSend) => {
    elapsed = 30_000;
    return placeOrder(body, beforeSend);
  };
  const broker = await h.make({ slippageBps: undefined, now: () => 1700000000000 + elapsed, monotonic: () => elapsed });
  await h.write(broker);
  const writes = h.events.filter((event) => event[0] === 'write');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].price, '10.05');
});

test('final pre-send guards report the expired snapshot or quote separately', async (t) => {
  for (const expired of ['account', 'book']) {
    const h = await setup(t);
    let wall = 1700000000000;
    let elapsed = 0;
    h.client.placeOrder = async (_body, beforeSend) => {
      if (expired === 'account') elapsed += 30_001;
      else wall += 30_001;
      beforeSend();
      assert.fail('transport must not send using expired data');
    };
    const broker = await h.make({ now: () => wall, monotonic: () => elapsed });
    const reports = [];
    await h.write(broker, { report: (result) => reports.push(result) });
    assert.equal(reports[0].status, 'rejected');
    assert.match(reports[0].explanation, expired === 'account' ? /Сверка счёта Bybit.*30001 мс.*30000 мс/ :
      /Стакан Bybit.*30001 мс.*30000 мс/);
  }
});

test('refreshes a stale book once before staging a new closing price', async (t) => {
  const h = await setup(t, { getPositions: async () => [position] });
  let quotes = 0;
  h.client.getBestQuote = async () => ++quotes === 1 ?
    { symbol: intent.symbol, bid1Price: '9.99', ask1Price: '10', serverTime: 1700000000000 - 31_000 } :
    { symbol: intent.symbol, bid1Price: '10.99', ask1Price: '11', serverTime: 1700000000000 };
  const broker = await h.make();
  await h.write(broker, { intent: { ...intent, action: 'close' } });
  const writes = h.events.filter((event) => event[0] === 'write');
  assert.equal(quotes, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].price, '10.97');
});

test('rechecks updated settings before sending a previously staged limit price', async (t) => {
  const h = await setup(t);
  const broker = await h.make();
  const originalPlaceOrder = h.client.placeOrder;
  const settings = { accountSnapshotMaxAgeMs: 3000, orderbookMaxAgeMs: 3000, marketSlippageBps: 100 };
  h.client.placeOrder = async (body, beforeSend) => {
    broker.setExecutionSettings(settings);
    return originalPlaceOrder(body, beforeSend);
  };
  const reports = [];
  await h.write(broker, { report: (result) => reports.push(result) });
  assert.equal(reports[0].status, 'rejected');
  assert.match(reports[0].explanation, /Допуск проскальзывания изменился/);
  await h.write(broker, { decisionId: secondId });
  const writes = h.events.filter((event) => event[0] === 'write');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].price, '10.1');
});

test('an authorization freshness limit also includes elapsed local journal time', async (t) => {
  const h = await setup(t);
  const broker = await h.make();
  broker.setExecutionSettings({ accountSnapshotMaxAgeMs: 3000, orderbookMaxAgeMs: 30_000, marketSlippageBps: 20 });
  h.client.placeOrder = async (_body, beforeSend) => { h.setClock(9000); beforeSend(); h.events.push('unexpected'); };
  await h.write(broker);
  assert.equal(h.events.includes('unexpected'), false);
  assert.equal((await broker.snapshot({ config })).ready, true);
});

test('stop and takeover do not close exposure, and handback rejects a nonflat scope', async (t) => {
  const h = await setup(t, { getPositions: async () => [position] });
  const broker = await h.make();
  const params = { config, operationId, scope: { symbol: 'BTCUSDT', positionIdx: 1 }, authorize() {} };
  const stop = await broker.stop(params);
  const takeover = await broker.takeover(params);
  const handback = await broker.handback(params);
  assert.equal(stop.status, 'completed');
  assert.deepEqual(stop.positions, [{ symbol: 'BTCUSDT', positionIdx: 1, size: '2' }]);
  assert.equal(takeover.status, 'completed');
  assert.equal(handback.status, 'failed');
  assert.deepEqual(h.events, []);
});

test('refuses async authorization and does not invent a quantity for reduce', async (t) => {
  const h = await setup(t);
  const broker = await h.make();
  await h.write(broker, { async authorize() { throw new Error('test async unwind'); } });
  await h.write(broker, { decisionId: secondId, intent: { ...intent, action: 'reduce' } });
  assert.equal(h.events.filter(event => event[0] === 'write').length, 0);
  assert.equal((await broker.snapshot({ config })).ready, true);
});

test('a known exchange rejection does not lock the account, but conflicting history cannot clear uncertainty', async (t) => {
  const h = await setup(t);
  const broker = await h.make();
  h.client.placeOrder = async (_body, beforeSend) => {
    beforeSend();
    throw new BybitRequestError({ retCode: 110007 });
  };
  await h.write(broker);
  assert.deepEqual(h.events.at(-1), ['report', 'rejected']);
  assert.equal((await broker.snapshot({ config })).ready, true);
  h.client.placeOrder = async (body, beforeSend) => {
    beforeSend();
    h.setRow(orderFrom({ ...body, qty: '999' }));
    throw new Error('unconfirmed write');
  };
  await h.write(broker, { decisionId: secondId });
  assert.deepEqual(h.events.at(-1), ['report', 'uncertain']);
  assert.equal((await broker.snapshot({ config })).ready, false);
});

test('reports when no permitted quantity can meet the exchange minimum notional', async (t) => {
  const h = await setup(t, {
    getInstrument: async () => ({ ...instrument,
      lotSizeFilter: { ...instrument.lotSizeFilter, minNotionalValue: '50', maxOrderQty: '4' } }),
  });
  const broker = await h.make();
  const reports = [];
  await h.write(broker, { report: (result) => reports.push(result) });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'rejected');
  assert.match(reports[0].explanation, /Cozy не отправил заявку.*Объём заявки.*максимум.*Bybit/);
  assert.match(reports[0].explanation, /Запрошено 40 USDT.*Минимум по сумме 50 USDT/);
  assert.equal(h.events.some(event => event[0] === 'write'), false);
});

test('reports when a caller requests above the configured target instead of relying on the exchange floor', async (t) => {
  const h = await setup(t);
  const broker = await h.make();
  const reports = [];
  await h.write(broker, { intent: { ...intent, notionalUsdt: 41 }, report: (result) => reports.push(result) });
  assert.equal(reports[0].status, 'rejected');
  assert.match(reports[0].explanation, /превышает целевой размер входа Cozy.*Запрошено 41 USDT/);
  assert.equal(h.events.some(event => event[0] === 'write'), false);
});

test('reports a Bybit rejection code without publishing arbitrary exchange text', async (t) => {
  const h = await setup(t, {
    placeOrder: async (_body, beforeSend) => {
      beforeSend();
      const error = new BybitRequestError({ retCode: 110007 });
      error.message = 'do-not-export-upstream-text';
      throw error;
    },
  });
  const broker = await h.make();
  const reports = [];
  await h.write(broker, { report: (result) => reports.push(result) });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'rejected');
  assert.equal(reports[0].explanation, 'Bybit отклонил запрос на выставление заявки. Код Bybit 110007 — недостаточно доступного баланса.');
  assert.ok(reports[0].orderLinkId);
});

test('reports why a timed-out submission remained uncertain without attempting a second write', async (t) => {
  let submissions = 0;
  const h = await setup(t, {
    placeOrder: async (_body, beforeSend) => {
      beforeSend();
      submissions++;
      throw new BybitRequestError({ kind: 'timeout' });
    },
  });
  const broker = await h.make();
  const reports = [];
  await h.write(broker, { report: (result) => reports.push(result) });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'uncertain');
  assert.match(reports[0].explanation, /Истекло время ожидания ответа Bybit.*повторно не отправляем/);
  assert.equal(submissions, 1);
});

test('reports a rejected verified order with the allowlisted matching engine reason only', async (t) => {
  const h = await setup(t);
  let rejectReason = 'EC_ReachRiskPriceLimit';
  h.client.placeOrder = async (body, beforeSend) => {
    beforeSend();
    h.setRow({ ...orderFrom(body, 'Rejected', '0'), rejectReason });
    return { orderId: 'exchange-order', orderLinkId: body.orderLinkId };
  };
  const broker = await h.make();
  const reports = [];
  const report = (result) => reports.push(result);
  await h.write(broker, { report });
  assert.equal(reports.at(-1).status, 'rejected');
  assert.match(reports.at(-1).explanation, /Bybit.*EC_ReachRiskPriceLimit/);
  rejectReason = 'do-not-export-upstream-text';
  await h.write(broker, { decisionId: secondId, report });
  assert.equal(reports.at(-1).status, 'rejected');
  assert.match(reports.at(-1).explanation, /Bybit/);
  assert.doesNotMatch(reports.at(-1).explanation, /do-not-export/);
});

test('an order without this broker journal is not treated as an owned entry', async (t) => {
  const h = await setup(t, {
    getOpenOrders: async () => [{ symbol: 'BTCUSDT', positionIdx: 1, orderId: 'foreign', orderLinkId: 'manual',
      orderStatus: 'New', reduceOnly: false, leavesValue: '10', side: 'Buy' }],
  });
  const broker = await h.make();
  const snapshot = await broker.snapshot({ config });
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.orders[0].ownerAgentId, undefined);
  await h.write(broker);
  assert.equal(h.events.some(event => event[0] === 'write'), false);
});

test('cancels only the exact known entry and confirms terminal status by reading that ID', async (t) => {
  const h = await setup(t);
  const owned = 'cz' + createHash('sha256').update(agentId).digest('hex').slice(0, 10) + '0'.repeat(24);
  const ledger = await openBrokerLedger({ stateDirectory: h.stateDirectory, identity: 'testnet:456:' + agentId });
  const ref = 'c-' + owned;
  await ledger.put({ ref, kind: 'create', symbol: 'BTCUSDT', orderLinkId: owned });
  await ledger.complete(ref);
  await ledger.close();
  const rawOrder = { symbol: 'BTCUSDT', positionIdx: 1, orderId: 'exchange-order',
    orderLinkId: owned, orderStatus: 'New', reduceOnly: false, leavesValue: '10', side: 'Buy', cumExecQty: '0' };
  h.setRow(rawOrder);
  h.client.getOpenOrders = async () => [rawOrder];
  const broker = await h.make();
  const { orders: [order] } = await broker.snapshot({ config });
  assert.equal(order.ownerAgentId, agentId);
  assert.deepEqual(await broker.cancelEntry({ config, order, operationId, authorize() { h.events.push('authorized'); } }),
    { status: 'cancelled', filledQuantity: '0' });
  assert.deepEqual(h.events, ['authorized', 'cancel']);
});

test('pinned create acknowledgement order ID survives restart and cannot reconcile to a different order', async (t) => {
  const h = await setup(t);
  let body;
  h.client.placeOrder = async (order, beforeSend) => {
    beforeSend();
    body = order;
    h.setRow({ ...orderFrom(body), orderId: 'other-order' });
    return { orderId: 'exchange-order', orderLinkId: body.orderLinkId };
  };
  const initial = await h.make();
  await h.write(initial);
  assert.deepEqual(h.events, ['authorize', ['report', 'accepted']]);
  await initial.close();
  const restarted = await h.make();
  assert.equal((await restarted.snapshot({ config })).ready, false);
  h.setRow(orderFrom(body));
  assert.equal((await restarted.snapshot({ config })).ready, true);
});

test('restart reconciliation does not mark a cancellation batch complete while another owned entry remains', async (t) => {
  const h = await setup(t);
  const prefix = 'cz' + createHash('sha256').update(agentId).digest('hex').slice(0, 10);
  const original = { symbol: 'BTCUSDT', positionIdx: 1, orderId: 'first', orderLinkId: prefix + '1'.repeat(24),
    orderStatus: 'Cancelled', reduceOnly: false, leavesValue: '0', side: 'Buy', cumExecQty: '0' };
  const other = { ...original, orderId: 'second', orderLinkId: prefix + '2'.repeat(24), orderStatus: 'New', leavesValue: '10' };
  const ledger = await openBrokerLedger({ stateDirectory: h.stateDirectory, identity: 'testnet:456:' + agentId });
  for (const order of [original, other]) {
    const ref = 'c-' + order.orderLinkId;
    await ledger.put({ ref, kind: 'create', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId });
    await ledger.complete(ref);
  }
  await ledger.put({ ref: 'cancel-first-after-restart', kind: 'cancel', symbol: 'BTCUSDT', operationId,
    orderId: original.orderId, orderLinkId: original.orderLinkId });
  await ledger.close();
  h.client.getOrder = async ({ orderId }) => orderId === 'first' ? original : other;
  h.client.getOpenOrders = async () => [other];
  const broker = await h.make();
  const operation = { type: 'cancelEntries', id: operationId };
  assert.equal((await broker.reconcileOperation({ operation, config })).status, 'uncertain');
  h.client.getOpenOrders = async () => [];
  assert.equal((await broker.reconcileOperation({ operation, config })).status, 'completed');
  assert.deepEqual(h.events, []);
});

test('closing the broker before dispatch fences an in-flight preparation', async (t) => {
  const h = await setup(t);
  const broker = await h.make();
  let entered, resume;
  const preparing = new Promise((resolve) => { entered = resolve; });
  const wait = new Promise((resolve) => { resume = resolve; });
  h.client.placeOrder = async (_body, beforeSend) => {
    entered();
    await wait;
    beforeSend();
    h.events.push('unexpected');
  };
  const submitted = h.write(broker);
  await preparing;
  const closed = broker.close();
  resume();
  await Promise.all([submitted, closed]);
  assert.equal(h.events.includes('unexpected'), false);
});

const addConfig = { ...config, limits: { ...config.limits, scaleIn: { maxAdds: 2, notionalUsdt: 6, cooldownSeconds: 30 } } };
const addIntent = { ...intent, action: 'increase', notionalUsdt: 6 };
const opened = 1_700_000_000_000;

async function managedTrade(t) {
  let now = opened, live = flat, order, nextFill, uncertain = false;
  const fills = [], sent = [];
  const h = await setup(t, {
    getPositions: async ({ symbol } = {}) => !symbol && live === flat ? [] : [live],
    getOpenOrders: async () => order?.orderStatus === 'PartiallyFilled' ? [order] : [],
    getOrder: async () => uncertain ? undefined : order,
    getExecutions: async () => fills,
    placeOrder: async (body, authorize) => {
      authorize();
      sent.push(body);
      const orderId = 'order-' + sent.length;
      const { quantity = body.qty, status = 'Filled', avgPrice = '10' } = nextFill ?? {};
      nextFill = undefined;
      order = { ...orderFrom(body, status, quantity), orderId, updatedTime: String(now), avgPrice,
        ...(status === 'PartiallyFilled' && { leavesQty: '0.4', leavesValue: '4' }) };
      if (Number(quantity)) {
        const size = (Number(live.size) + (body.reduceOnly ? -1 : 1) * Number(quantity)).toFixed(1);
        live = Number(size) ? { ...position, size, avgPrice: '10', openTime: live.openTime ?? now } : flat;
        fills.push({ symbol: body.symbol, side: body.side, execType: 'Trade', execId: 'exec-' + sent.length,
          execQty: quantity, execPrice: avgPrice, execTime: String(now), orderLinkId: body.orderLinkId, orderId });
      }
      if (uncertain) throw new Error('dropped response');
      return { orderId, orderLinkId: body.orderLinkId };
    },
  });
  const start = () => h.make({ now: () => now });
  let broker = await start();
  const submit = (id, patch) => h.write(broker, { config: addConfig, revision: 7, decisionId: id, intent: addIntent, ...patch });
  const snapshot = () => broker.snapshot({ config: addConfig });
  await submit(decisionId, { intent: { ...intent, entryPriceDeltaPct: -2, entrySetup: 'continuation' } });
  return { ...h, sent, fills, submit, snapshot, advance(ms) { now += ms; h.setTickerTime(now); },
    async restart() { await broker.close(); broker = await start(); },
    setFill(value) { nextFill = value; }, setUnknown(value) { uncertain = value; },
    patchOrder(value) { Object.assign(order, value); }, patchPosition(value) { Object.assign(live, value); } };
}

test('managed increases survive an uncertain dispatch and restart without resetting first-entry risk or counting twice', async (t) => {
  const h = await managedTrade(t);
  const initial = (await h.snapshot()).positions[0];
  assert.equal(initial.scaleIn?.adds, 0);
  assert.equal(initial.scaleIn.firstEntryPrice, '10');
  await h.submit(secondId);
  assert.equal(h.sent.length, 1, 'initial cooldown');
  h.advance(30_000);
  h.setUnknown(true);
  await h.submit(secondId);
  assert.equal(h.sent.length, 2);
  assert.equal((await h.snapshot()).ready, false);
  await h.restart();
  h.setUnknown(false);
  for (let i = 0; i < 2; i++) {
    const current = (await h.snapshot()).positions[0];
    assert.equal(current.scaleIn?.adds, 1);
    assert.equal(current.scaleIn.lastFillAtMs, opened + 30_000);
    assert.equal(current.entryPriceDeltaPct, -2);
    assert.equal(current.entrySetup, 'continuation');
    assert.equal(current.openedAtMs, opened);
    assert.equal(current.scaleIn.firstEntryPrice, '10');
  }
  h.advance(30_000);
  h.fills.push({ ...h.fills[1] }); // An identical execution must not consume another step.
  await h.submit(secondId);
  await h.submit(operationId);
  assert.equal(h.sent.length, 3);
  assert.equal((await h.snapshot()).positions[0].scaleIn.adds, 2);
  h.advance(30_000);
  await h.submit('c0ffee00-1000-4000-8000-000000000005');
  assert.equal(h.sent.length, 3);
});

test('one partial maker add consumes one step, survives cancellation and a reduction, then resets on a new trade', async (t) => {
  const h = await managedTrade(t);
  h.advance(30_000);
  h.setFill({ quantity: '0.2', status: 'PartiallyFilled' });
  await h.submit(secondId, { intent: { ...addIntent, limitOrder: { price: '10', timeInForce: 'PostOnly' } } });
  assert.equal(h.sent.length, 2);
  for (let i = 0; i < 2; i++) {
    const current = await h.snapshot();
    assert.equal(current.positions[0].scaleIn.adds, 1);
    assert.equal(current.orders[0].remainingNotionalUsdt, '4');
    await h.restart();
  }
  h.advance(30_000);
  await h.submit(operationId);
  assert.equal(h.sent.length, 2);
  h.patchOrder({ orderStatus: 'Cancelled' });
  assert.equal((await h.snapshot()).positions[0].scaleIn.adds, 1);
  await h.submit(operationId, { intent: { ...intent, action: 'reduce', reduceOnly: true,
    limitOrder: { price: '10', timeInForce: 'GTC', quantity: '0.2' } } });
  assert.equal(h.sent.length, 3);
  await h.restart();
  assert.equal((await h.snapshot()).positions[0].scaleIn.adds, 1);
  await h.submit('c0ffee00-1000-4000-8000-000000000005', { intent: { ...intent, action: 'close', reduceOnly: true } });
  assert.equal((await h.snapshot()).positions.length, 0);
  h.advance(1_000);
  await h.submit('c0ffee00-1000-4000-8000-000000000006', { intent });
  const reopened = (await h.snapshot()).positions[0];
  assert.equal(reopened.scaleIn.adds, 0);
  assert.equal(reopened.openedAtMs, opened + 61_000);
});

test('manual changes, missing evidence, inactive settings and a changed revision all prevent a scale-in', async (t) => {
  for (const kind of ['manual', 'size', 'missing', 'changed', 'disabled', 'expired', 'stop', 'withdrawn', 'foreign', 'unknown']) {
    await t.test(kind, async (t) => {
      const h = await managedTrade(t);
      h.advance(30_000);
      const patch = {};
      if (kind === 'manual') h.patchPosition({ openTime: opened + 1 });
      if (kind === 'size') h.patchPosition({ size: '3.8' });
      if (kind === 'missing') h.fills.length = 0;
      if (kind === 'changed') patch.revision = 8;
      if (kind === 'disabled') patch.config = config;
      if (kind === 'expired') h.patchPosition({ markPrice: '9.8' });
      if (kind === 'stop') patch.intent = { ...addIntent, limitOrder: { price: '9.8', timeInForce: 'PostOnly' } };
      if (kind === 'withdrawn') patch.refreshEntry = async () => false;
      if (kind === 'foreign') h.fills.push({ ...h.fills[0], execId: 'external', orderId: 'manual' });
      if (kind === 'unknown') h.client.getExecutions = async () => { throw new Error('offline'); };
      await h.restart();
      await h.submit(secondId, patch);
      assert.equal(h.sent.length, 1);
    });
  }
});

test('lagging positions block entries without retiring the first entry or denying exits', async (t) => {
  const h = await managedTrade(t);
  const read = h.client.getPositions;
  h.advance(30_000);
  await h.submit(secondId);
  assert.equal(h.sent.length, 2);
  h.client.getPositions = async () => [];
  const lag = await h.snapshot();
  assert.equal(lag.ready, true);
  assert.equal(lag.entriesBlocked, true);
  h.client.getPositions = async () => [{ ...(await read())[0], size: '3.9' }];
  const outdated = await h.snapshot();
  assert.equal(outdated.entriesBlocked, true);
  assert.equal(outdated.positions[0].scaleIn.blocked, true);
  await h.restart();
  h.client.getPositions = read;
  const fresh = await h.snapshot();
  assert(!fresh.entriesBlocked);
  assert.equal(fresh.positions[0].entryPriceDeltaPct, -2);
  assert.equal(fresh.positions[0].scaleIn.adds, 1);
});

test('the final increase authorization sees mark, PnL and exposure from the exact position read', async (t) => {
  const h = await managedTrade(t);
  const read = h.client.getPositions;
  h.advance(30_000);
  h.client.getPositions = async (target) => target ? [{ ...(await read())[0], markPrice: '10.5', unrealisedPnl: '3.1',
    positionValue: '41' }] : read();
  let final;
  await h.submit(secondId, { authorize(account) { final = account.positions[0]; } });
  assert.equal(final?.markPrice, '10.5');
  assert.equal(final?.unrealizedPnlUsdt, '3.1');
  assert.equal(final?.notionalUsdt, 41);
});

test('profit exit cancels a working scale-in and closes the confirmed remainder', async (t) => {
  const h = await managedTrade(t);
  h.advance(30_000);
  h.setFill({ quantity: '0.2', status: 'PartiallyFilled' });
  await h.submit(secondId, { intent: { ...addIntent, limitOrder: { price: '10', timeInForce: 'PostOnly' } } });
  h.client.cancelOrder = async ({ orderId }, authorize) => {
    authorize();
    h.patchOrder({ orderStatus: 'Cancelled' });
    return { orderId, orderLinkId: h.sent[1].orderLinkId };
  };
  h.client.getBestQuote = async () => ({ symbol: 'BTCUSDT', bid1Price: '10.3', ask1Price: '10.31',
    bids: [['10.3','20']], asks: [['10.31','20']], serverTime: opened + 30_000 });
  h.client.getTakerFeeRate = async () => '0.001';
  await h.submit(operationId, { intent: profitClose });
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent[2].reduceOnly, true);
  assert.equal(h.sent[2].qty, '4.1');
});

test('a remaining maker increase is marked for withdrawal after manual flattening', async (t) => {
  const h = await managedTrade(t);
  h.advance(30_000);
  h.setFill({ quantity: '0.2', status: 'PartiallyFilled' });
  await h.submit(secondId, { intent: { ...addIntent, limitOrder: { price: '10', timeInForce: 'PostOnly' } } });
  assert(!(await h.snapshot()).orders[0].withdrawIncrease);
  h.client.getPositions = async () => [];
  const stale = await h.snapshot();
  assert.equal(stale.ordersReady, true);
  assert.equal(stale.orders[0].withdrawIncrease, true);
});

test('a summary export failure or unsafe scale-in store never disables a verified reduce-only close', async (t) => {
  for (const failure of ['summary', 'database']) {
    const h = await managedTrade(t);
    await h.snapshot();
    const dir = join(h.stateDirectory, 'scale-in');
    if (failure === 'summary') {
      await rm(join(dir, 'status.json'));
      await mkdir(join(dir, 'status.json'));
    } else await chmod(join(dir, 'state.sqlite'), 0o644);
    await h.restart();
    const result = await h.snapshot();
    assert.equal(result.ready, true);
    assert.equal(result.positions.length, 1);
    if (failure === 'database') assert.equal(result.entriesBlocked, true);
    else assert.equal(result.positions[0].scaleIn.adds, 0);
    await h.submit(secondId, { config, intent: { ...intent, action: 'close', reduceOnly: true } });
    assert.equal(h.sent[1].reduceOnly, true);
  }
});

test('foreign reductions reconcile exposure without granting another add and a proven manual close releases the slot', async (t) => {
  const h = await managedTrade(t);
  await h.snapshot();
  h.advance(30_000);
  h.patchPosition({ size: '3.8' });
  h.fills.push({ ...h.fills[0], side: 'Sell', execId: 'partial-out', orderId: 'manual-1', orderLinkId: '',
    execQty: '0.1', closedSize: '0.1', execTime: String(opened + 10_000) });
  const reduced = await h.snapshot();
  assert(!reduced.entriesBlocked);
  assert.equal(reduced.positions[0].scaleIn.blocked, true);
  await h.submit(secondId);
  assert.equal(h.sent.length, 1);
  h.client.getPositions = async () => [];
  h.fills.push({ ...h.fills[1], execId: 'full-out', orderId: 'manual-2', execQty: '3.8', closedSize: '3.8' });
  await h.restart();
  assert(!(await h.snapshot()).entriesBlocked);
});

test('broker rejects execution prices and times contradicting the original order', async (t) => {
  for (const patch of [{ execTime: String(opened + 1) }, { execPrice: '11' }]) {
    const h = await managedTrade(t);
    Object.assign(h.fills[0], patch);
    h.advance(30_000);
    await h.submit(secondId);
    assert.equal(h.sent.length, 1);
  }
});

test('an offline partial fill followed by cancellation uses execution time for the cooldown', async (t) => {
  const h = await managedTrade(t);
  h.advance(30_000);
  h.setFill({ quantity: '0.2', status: 'Cancelled' });
  h.setUnknown(true);
  await h.submit(secondId);
  h.advance(60_000);
  h.patchOrder({ updatedTime: String(opened + 80_000) });
  h.client.getOrderExecutions = async ({ orderId }) => h.fills.filter((row) => row.orderId === orderId);
  await h.restart();
  h.setUnknown(false);
  assert.equal((await h.snapshot()).positions[0].scaleIn.lastFillAtMs, opened + 30_000);
  await h.submit(operationId);
  assert.equal(h.sent.length, 3);
});

test('a scale-in requires the current average entry to agree with the proven order fills', async (t) => {
  const h = await managedTrade(t);
  await h.snapshot();
  h.patchPosition({ avgPrice: '9.95' });
  h.advance(30_000);
  await h.submit(secondId);
  assert.equal(h.sent.length, 1);
});

test('a growing partial order counts once and refreshes the cooldown at its final fill', async (t) => {
  const h = await managedTrade(t);
  h.advance(30_000);
  h.setFill({ quantity: '0.2', status: 'PartiallyFilled' });
  await h.submit(secondId, { intent: { ...addIntent, limitOrder: { price: '10', timeInForce: 'PostOnly' } } });
  assert.equal((await h.snapshot()).positions[0].scaleIn.adds, 1);
  h.advance(10_000);
  h.patchOrder({ orderStatus: 'Filled', cumExecQty: '0.6', updatedTime: String(opened + 40_000) });
  h.patchPosition({ size: '4.5' });
  h.fills.push({ ...h.fills[1], execId: 'second-fragment', execQty: '0.4', execTime: String(opened + 40_000) });
  await h.restart();
  const after = (await h.snapshot()).positions[0];
  assert.equal(after.scaleIn.adds, 1);
  assert.equal(after.scaleIn.lastFillAtMs, opened + 40_000);
  h.advance(29_999);
  await h.submit(operationId);
  assert.equal(h.sent.length, 2);
  h.advance(1);
  await h.submit(operationId);
  assert.equal(h.sent.length, 3);
});

test('a cancelled unfilled increase neither spends a step nor renews the entry cooldown', async (t) => {
  const h = await managedTrade(t);
  h.advance(30_000);
  h.setFill({ quantity: '0', status: 'Cancelled' });
  await h.submit(secondId);
  await h.restart();
  const after = (await h.snapshot()).positions[0];
  assert.equal(after.scaleIn.adds, 0);
  assert.equal(after.scaleIn.lastFillAtMs, opened);
  await h.submit(operationId);
  assert.equal(h.sent.length, 3);
});
