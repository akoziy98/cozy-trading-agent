import assert from 'node:assert/strict';
import test from 'node:test';
import { OrderPolicyError, planOrder } from './order-policy.mjs';
import * as orderPolicy from './order-policy.mjs';

const symbol = 'BTCUSDT';
const agentId = 'agent-1';
const position = (positionIdx, side, size = '1.23', ownerAgentId = agentId) => ({
  symbol, positionIdx, side, size, notionalUsdt: '123', ownerAgentId,
});

function fixture() {
  return {
    intent: { action: 'open', symbol, positionIdx: 0, side: 'Buy', notionalUsdt: 1000 },
    config: { mode: 'trade', environment: 'testnet', limits: { entryNotionalUsdt: 1000, maxTotalNotionalUsdt: 2000, maxPositions: 3 } },
    account: { ready: true, exclusive: true, environment: 'testnet', positions: [], orders: [] },
    instrument: { symbol, contractType: 'LinearPerpetual', status: 'Trading', quoteCoin: 'USDT', settleCoin: 'USDT',
      priceFilter: { minPrice: '0.05', maxPrice: '1000000', tickSize: '0.05' },
      lotSizeFilter: { minOrderQty: '0.01', maxOrderQty: '100', maxMktOrderQty: '1', qtyStep: '0.01', minNotionalValue: '5' } },
    ticker: { symbol, bid1Price: '99.75', ask1Price: '100.25' },
    positionMode: 'oneWay', slippageBps: 30, orderLinkId: 'cozy_fixture-123', agentId,
  };
}

test('one-way buy uses a tick rounded below the adverse ask cap and floors quantity from the quote budget', () => {
  assert.deepEqual(planOrder(fixture()), {
    category: 'linear', symbol, side: 'Buy', positionIdx: 0, orderType: 'Limit', timeInForce: 'IOC',
    price: '100.55', qty: '9.94', reduceOnly: false, orderLinkId: 'cozy_fixture-123',
  });
});

test('hedge buys and sells use explicit scopes and price ticks rounded inside the adverse envelope', () => {
  const buy = fixture();
  buy.positionMode = 'hedge';
  buy.intent.positionIdx = 1;
  assert.deepEqual(planOrder(buy), { ...planOrder(fixture()), positionIdx: 1 });

  const sell = fixture();
  sell.positionMode = 'hedge';
  sell.intent = { ...sell.intent, side: 'Sell', positionIdx: 2 };
  sell.account.positions = [position(1, 'Buy')];
  assert.deepEqual(planOrder(sell), {
    category: 'linear', symbol, side: 'Sell', positionIdx: 2, orderType: 'Limit', timeInForce: 'IOC',
    price: '99.5', qty: '9.94', reduceOnly: false, orderLinkId: 'cozy_fixture-123',
  });
});

test('does not cross one-way position direction or use the wrong hedge index', () => {
  const f = fixture();
  f.account.positions = [position(0, 'Sell')];
  assert.throws(() => planOrder(f), OrderPolicyError);
  const h = fixture();
  h.positionMode = 'hedge';
  h.intent.positionIdx = 2;
  assert.throws(() => planOrder(h), OrderPolicyError);
});

test('rejects a working opposite-side entry in the same one-way scope', () => {
  const f = fixture();
  f.account.orders = [{ ...position(0, 'Sell'), open: true, intent: 'entry', reduceOnly: false }];
  assert.throws(() => planOrder(f), OrderPolicyError);
});

test('requires a permitted scope and does not infer position ownership from an exclusive account flag', () => {
  const f = fixture();
  f.account.exclusive = false;
  f.account.allowedScopes = [{ symbol, positionIdx: 1 }];
  assert.throws(() => planOrder(f), OrderPolicyError);
  f.account.allowedScopes = [{ symbol, positionIdx: 0 }];
  assert.equal(planOrder(f).qty, '9.94');
  f.account.exclusive = true;
  f.account.positions = [position(0, 'Buy', '1.23', 'another-agent')];
  assert.throws(() => planOrder(f), OrderPolicyError);
});

test('uses the smallest grid quantity that satisfies both minimum notional and minimum quantity', () => {
  const f = fixture();
  f.intent.notionalUsdt = '4.99';
  for (const [side, minNotional, minimum] of [['Buy', '5', '0.05'], ['Sell', '5', '0.06'], ['Buy', '5.013', '0.06']]) {
    f.intent.side = side;
    f.instrument.lotSizeFilter.minNotionalValue = minNotional;
    assert.equal(planOrder(f).qty, minimum);
  }
  f.intent.notionalUsdt = '9';
  f.instrument.lotSizeFilter.minOrderQty = '0.101';
  f.instrument.lotSizeFilter.minNotionalValue = '0';
  assert.equal(planOrder(f).qty, '0.11');
  f.instrument.lotSizeFilter.maxOrderQty = '0.105';
  assert.throws(() => planOrder(f), (error) => error instanceof OrderPolicyError && error.code === 'quantity');
});

test('BTC at a 20 USDT target sends one 0.001 lot candidate and accounts for its larger planned exposure', () => {
  const f = fixture();
  f.config.limits.entryNotionalUsdt = 20;
  f.intent.notionalUsdt = 20;
  f.instrument.priceFilter.tickSize = '0.1';
  f.instrument.lotSizeFilter = { minOrderQty: '0.001', maxOrderQty: '1200', qtyStep: '0.001', minNotionalValue: '5' };
  f.ticker = { symbol, bid1Price: '43342.7', ask1Price: '43342.8' };
  for (const [side, price, entryNotionalUsdt] of [['Buy', '43472.8', '43.4728'], ['Sell', '43212.7', '43.4728284']]) {
    f.intent.side = side;
    assert.equal(planOrder(f).qty, '0.001');
    assert.equal(planOrder(f).price, price);
    assert.deepEqual(orderPolicy.planOrderWithRisk(f), { body: planOrder(f), entryNotionalUsdt });
  }
});

test('planned risk is rounded up without binary floating point and close returns only a body', () => {
  const f = fixture();
  f.ticker = { symbol, bid1Price: '0.100000000000000001', ask1Price: '0.100000000000000001' };
  f.instrument.priceFilter.tickSize = '0.000000000000000001';
  f.instrument.priceFilter.minPrice = '0.000000000000000001';
  f.instrument.lotSizeFilter = { minOrderQty: '0.000000000000000001', maxOrderQty: '100000',
    qtyStep: '0.000000000000000001', minNotionalValue: '0.010000000000000001' };
  f.intent.notionalUsdt = '0.01';
  f.slippageBps = 0;
  assert.equal(orderPolicy.planOrderWithRisk(f).body.qty, '0.100000000000000009');
  assert.equal(orderPolicy.planOrderWithRisk(f).entryNotionalUsdt, '0.010000000000000002');
  f.intent = { action: 'close', symbol, positionIdx: 0, reduceOnly: true };
  f.account.positions = [position(0, 'Buy', '0.02')];
  assert.deepEqual(orderPolicy.planOrderWithRisk(f), { body: planOrder(f) });
  assert.equal(planOrder(f).qty, '0.02');
});

test('rejects entry size beyond the configured quote budget or exchange Limit quantity', () => {
  const f = fixture();
  f.intent.notionalUsdt = '1000.000000000000000001';
  assert.throws(() => planOrder(f), (error) => error instanceof OrderPolicyError && error.code === 'notional');
  f.intent.notionalUsdt = '1000';
  f.instrument.lotSizeFilter.maxOrderQty = '9.93';
  assert.throws(() => planOrder(f), (error) => error instanceof OrderPolicyError && error.code === 'quantity');
});

test('a same-scope full close uses the opposite side, exact size, reduceOnly and the Limit quantity cap', () => {
  for (const [mode, index, current, expected, price] of [
    ['oneWay', 0, 'Buy', 'Sell', '99.5'],
    ['oneWay', 0, 'Sell', 'Buy', '100.55'],
    ['hedge', 1, 'Buy', 'Sell', '99.5'],
    ['hedge', 2, 'Sell', 'Buy', '100.55'],
  ]) {
    const f = fixture();
    f.positionMode = mode;
    f.intent = { action: 'close', symbol, positionIdx: index, reduceOnly: true };
    f.account.positions = [position(index, current)];
    assert.deepEqual(planOrder(f), {
      category: 'linear', symbol, side: expected, positionIdx: index, orderType: 'Limit', timeInForce: 'IOC',
      price, qty: '1.23', reduceOnly: true, orderLinkId: 'cozy_fixture-123',
    });
  }
});

function profitClose(side = 'Buy') {
  const f = fixture();
  f.intent = { action: 'close', symbol, positionIdx: 0, reduceOnly: true,
    profitExit: { targetNetPct: 2, roundTripFeePct: 0.2 } };
  f.account.positions = [{ ...position(0, side), entryPrice: '100' }];
  f.takerFeeRate = '0.001';
  f.ticker = side === 'Buy'
    ? { symbol, bid1Price: '102.35', ask1Price: '102.4',
      bids: [['102.35', '0.4'], ['102.25', '0.83'], ['102.2', '3']] }
    : { symbol, bid1Price: '97.65', ask1Price: '97.7',
      asks: [['97.7', '0.4'], ['97.8', '0.83'], ['97.85', '3']] };
  return f;
}

test('a profit exit constrains long and short IOC prices to exact fee-adjusted tick bounds', () => {
  for (const [currentSide, closingSide, limitPrice] of [['Buy', 'Sell', '102.25'], ['Sell', 'Buy', '97.8']]) {
    const f = profitClose(currentSide);
    const result = orderPolicy.planOrderWithRisk(f);
    assert.deepEqual(result.body, { category: 'linear', symbol, side: closingSide, positionIdx: 0,
      orderType: 'Limit', timeInForce: 'IOC', price: limitPrice, qty: '1.23', reduceOnly: true, orderLinkId: f.orderLinkId });
    assert.deepEqual(result.profitExitQuote, { bid: f.ticker.bid1Price, ask: f.ticker.ask1Price, limitPrice,
      availableSize: '1.23', requiredSize: '1.23', targetNetPct: '2', roundTripFeePct: '0.2', takerFeeRate: '0.001' });
  }
});

test('a profit exit fails when the book misses the threshold at the current taker fee', () => {
  const f = profitClose();
  f.intent.profitExit.targetNetPct = 0;
  f.takerFeeRate = '0.0011';
  f.ticker = { symbol, bid1Price: '100.2', ask1Price: '100.25', bids: [['100.2', '10']] };
  assert.throws(() => planOrder(f), (error) => error instanceof OrderPolicyError && error.code === 'profitExit' &&
    error.constraint === 'threshold' && error.details.limitPrice === '100.25' && error.details.availableSize === '0');
});

test('a high ACE marking price cannot authorize a close against a near-entry bid', () => {
  const f = profitClose();
  const ace = 'ACEUSDT';
  f.intent.symbol = f.instrument.symbol = ace;
  f.account.positions = [{ ...position(0, 'Buy', '274.9'), symbol: ace, entryPrice: '0.07232395', markPrice: '0.07461' }];
  f.instrument.priceFilter = { minPrice: '0.00001', maxPrice: '1000000', tickSize: '0.00001' };
  f.instrument.lotSizeFilter = { minOrderQty: '0.1', maxOrderQty: '100000', qtyStep: '0.1', minNotionalValue: '5' };
  // An illustrative book near the actual fill. The historical preflight book was not archived.
  f.ticker = { symbol: ace, bid1Price: '0.07233', ask1Price: '0.07234', bids: [['0.07233', '500']] };
  assert.throws(() => planOrder(f), (error) => error instanceof OrderPolicyError && error.code === 'profitExit' &&
    error.constraint === 'threshold' && error.details.limitPrice === '0.07392');
});

test('a profit exit rejects insufficient or inconsistent eligible depth without borrowing size at worse prices', () => {
  for (const levels of [
    [['102.35', '0.4'], ['102.25', '0.82'], ['102.2', '3']],
    [['102.35', '0.4'], ['102.35', '0.9']],
    [['102.25', '1.23']],
    [['102.35', '0.4'], ['102.27', '0.83']],
    undefined,
  ]) {
    const f = profitClose();
    f.ticker.bids = levels;
    assert.throws(() => planOrder(f), { code: 'profitExit', constraint: 'depth' });
  }
});

test('only protected closes require valid snapshot entry terms and a confirmed taker fee', () => {
  for (const edit of [
    (f) => { delete f.account.positions[0].entryPrice; },
    (f) => { delete f.takerFeeRate; },
    (f) => { f.takerFeeRate = '1'; },
    (f) => { f.intent.profitExit = { targetNetPct: -1, roundTripFeePct: 0 }; },
  ]) {
    const f = profitClose();
    edit(f);
    assert.throws(() => planOrder(f), { code: 'profitExit', constraint: 'invalidTerms' });
    delete f.intent.profitExit;
    assert.equal(planOrder(f).reduceOnly, true);
  }
});

test('a positive sub-tick return target cannot be rounded down to zero', () => {
  const f = profitClose();
  f.intent.profitExit = { targetNetPct: 1e-20, roundTripFeePct: 0 };
  f.takerFeeRate = '0';
  f.ticker = { symbol, bid1Price: '100.05', ask1Price: '100.1', bids: [['100.05', '1.23']] };
  assert.equal(planOrder(f).price, '100.05');
});

test('close is exempt from the opening minimum notional, but not size, tick-grid, ownership or maximum quantity rules', () => {
  const f = fixture();
  f.intent = { action: 'close', symbol, positionIdx: 0, reduceOnly: true };
  f.account.positions = [position(0, 'Buy', '0.02')];
  assert.equal(planOrder(f).qty, '0.02');
  for (const size of ['0.001', '1.231', '100.01', '0']) {
    f.account.positions = [position(0, 'Buy', size)];
    assert.throws(() => planOrder(f), OrderPolicyError);
  }
  f.account.positions = [position(0, 'Buy', '1.23', 'another-agent')];
  assert.throws(() => planOrder(f), OrderPolicyError);
});

test('does not close against a competing working entry or invent a partial reduction size', () => {
  const f = fixture();
  f.intent = { action: 'close', symbol, positionIdx: 0, reduceOnly: true };
  f.account.positions = [position(0, 'Buy')];
  f.account.orders = [{ ...position(0, 'Buy'), open: true, intent: 'entry', reduceOnly: false }];
  assert.throws(() => planOrder(f), OrderPolicyError);
  f.account.orders = [];
  f.intent.action = 'reduce';
  assert.throws(() => planOrder(f), OrderPolicyError);
});

test('rejects wrong or ambiguous market metadata and never echoes a malformed decimal', () => {
  for (const edit of [
    (f) => { f.instrument.settleCoin = 'USDC'; },
    (f) => { f.instrument.contractType = 'LinearFutures'; },
    (f) => { f.instrument.status = 'PreLaunch'; },
    (f) => { f.ticker.symbol = 'OTHERUSDT'; },
    (f) => { f.ticker.bid1Price = '101'; },
    (f) => { f.ticker.ask1Price = 'input-secret'; },
    (f) => { f.instrument.priceFilter.tickSize = '0'; },
    (f) => { f.slippageBps = -1; },
    (f) => { f.orderLinkId = 'a'.repeat(37); },
    (f) => { f.account.ready = false; },
    (f) => { f.config.mode = 'observe'; },
  ]) {
    const f = fixture();
    edit(f);
    assert.throws(() => planOrder(f), (error) => error instanceof OrderPolicyError && !error.message.includes('input-secret'));
  }
});

test('preserves exact integer arithmetic with tiny tick sizes', () => {
  const f = fixture();
  f.ticker = { symbol, bid1Price: '0.00000018', ask1Price: '0.00000019' };
  f.instrument.priceFilter = { minPrice: '0.00000001', maxPrice: '1', tickSize: '0.00000001' };
  f.instrument.lotSizeFilter = { minOrderQty: '1', maxOrderQty: '100000000', qtyStep: '1', minNotionalValue: '0.001' };
  f.intent.notionalUsdt = '1.00';
  f.slippageBps = 100;
  assert.deepEqual({ ...planOrder(f), orderLinkId: undefined }, {
    category: 'linear', symbol, side: 'Buy', positionIdx: 0, orderType: 'Limit', timeInForce: 'IOC',
    price: '0.00000019', qty: '5263157', reduceOnly: false, orderLinkId: undefined,
  });
});

test('preserves the requested maker entry price and ETH quantity and reserves its exact notional', () => {
  const f = fixture();
  const eth = 'ETHUSDT';
  f.intent = { action: 'open', symbol: eth, positionIdx: 1, side: 'Buy', notionalUsdt: 20,
    limitOrder: { price: '2500.05', quantity: '0.02', timeInForce: 'PostOnly' } };
  f.positionMode = 'hedge';
  f.instrument.symbol = eth;
  f.ticker = { symbol: eth, bid1Price: '2599.95', ask1Price: '2600' };
  assert.deepEqual(orderPolicy.planOrderWithRisk(f), {
    body: { category: 'linear', symbol: eth, side: 'Buy', positionIdx: 1, orderType: 'Limit', timeInForce: 'PostOnly',
      price: '2500.05', qty: '0.02', reduceOnly: false, orderLinkId: f.orderLinkId },
    entryNotionalUsdt: '50.001',
  });
});

test('defaults maker entry quantity from the notional target at the explicit price', () => {
  const f = fixture();
  f.intent.notionalUsdt = '20';
  f.intent.limitOrder = { price: '80', timeInForce: 'PostOnly' };
  assert.equal(planOrder(f).qty, '0.25');
  assert.equal(orderPolicy.planOrderWithRisk(f).entryNotionalUsdt, '20');
});

test('GTC may cross the spread at its explicit price and reserves the current upper quote envelope on a sell', () => {
  const f = fixture();
  f.intent.side = 'Sell';
  f.intent.limitOrder = { price: '90', quantity: '1', timeInForce: 'GTC' };
  const { body, entryNotionalUsdt } = orderPolicy.planOrderWithRisk(f);
  assert.deepEqual([body.price, body.qty, body.timeInForce, entryNotionalUsdt], ['90', '1', 'GTC', '100.55075']);
  f.intent.limitOrder.price = '110';
  assert.equal(orderPolicy.planOrderWithRisk(f).entryNotionalUsdt, '110');
});

test('requires supported explicit order terms without silently rounding or raising a requested size', () => {
  for (const [terms, code] of [
    [null, 'limitOrder'],
    [{ price: '90', timeInForce: 'IOC' }, 'limitOrder'],
    [{ price: '90', timeInForce: 'GTC', qty: '0.25' }, 'limitOrder'],
    [{ price: 90, timeInForce: 'GTC' }, 'limitOrder'],
    [{ price: '90.01', timeInForce: 'GTC' }, 'price'],
    [{ price: '1000000.05', timeInForce: 'GTC' }, 'price'],
    [{ price: '90', quantity: 0.25, timeInForce: 'GTC' }, 'limitOrder'],
    [{ price: '90', quantity: '0.025', timeInForce: 'GTC' }, 'quantity'],
    [{ price: '90', quantity: '0.02', timeInForce: 'GTC' }, 'notional'],
    [{ price: '90', quantity: '100.01', timeInForce: 'GTC' }, 'quantity'],
  ]) {
    const f = fixture();
    f.intent.limitOrder = terms;
    assert.throws(() => planOrder(f), { code });
  }
});

test('builds a resting reduce-only take profit for the exact partial or full owned position', () => {
  const f = fixture();
  f.intent = { action: 'reduce', symbol, positionIdx: 0,
    limitOrder: { price: '110', quantity: '0.02', timeInForce: 'PostOnly' } };
  f.account.positions = [position(0, 'Buy')];
  assert.deepEqual(orderPolicy.planOrderWithRisk(f), {
    body: { category: 'linear', symbol, side: 'Sell', positionIdx: 0, orderType: 'Limit', timeInForce: 'PostOnly',
      price: '110', qty: '0.02', reduceOnly: true, orderLinkId: f.orderLinkId },
  });
  f.intent.action = 'close';
  delete f.intent.limitOrder.quantity;
  assert.equal(planOrder(f).qty, '1.23');
  f.intent.limitOrder.quantity = '1.23';
  assert.equal(planOrder(f).qty, '1.23');
});

test('validates explicit reduce and close size against the verified owned position', () => {
  const f = fixture();
  f.intent = { action: 'reduce', symbol, positionIdx: 0,
    limitOrder: { price: '110', timeInForce: 'PostOnly' } };
  f.account.positions = [position(0, 'Buy')];
  assert.throws(() => planOrder(f), { code: 'quantity' });
  for (const quantity of ['1.23', '1.24']) {
    f.intent.limitOrder.quantity = quantity;
    assert.throws(() => planOrder(f), { code: 'quantity' });
  }
  f.intent.action = 'close';
  for (const quantity of ['1.22', '1.24']) {
    f.intent.limitOrder.quantity = quantity;
    assert.throws(() => planOrder(f), { code: 'quantity' });
  }
  f.intent.limitOrder.quantity = '1.23';
  f.account.positions = [position(0, 'Buy', '1.23', 'other-agent')];
  assert.throws(() => planOrder(f), { code: 'close' });
});

test('rejects a fixed-price exit combined with a book-confirmed profit exit', () => {
  const f = profitClose();
  f.intent.limitOrder = { price: '110', timeInForce: 'PostOnly' };
  assert.throws(() => planOrder(f), { code: 'limitOrder' });
});

test('blocks explicit duplicates in the position slot while preserving a protective IOC close', () => {
  const f = fixture();
  f.intent.limitOrder = { price: '90', timeInForce: 'PostOnly' };
  f.positionMode = 'hedge';
  f.intent.positionIdx = 1;
  const entry = { ...position(1, 'Buy'), open: true, intent: 'entry', reduceOnly: false };
  const exit = { ...position(1, 'Sell'), open: true, intent: 'exit', reduceOnly: true };
  f.account.orders = [{ ...exit, positionIdx: 2, side: 'Buy' }];
  assert.equal(planOrder(f).price, '90');
  for (const order of [entry, exit]) {
    f.account.orders = [order];
    assert.throws(() => planOrder(f), { code: 'direction' });
  }
  f.account.orders = [];
  f.account.positions = [position(1, 'Buy')];
  assert.throws(() => planOrder(f), { code: 'direction' });
  f.intent = { ...f.intent, action: 'close', limitOrder: { price: '110', timeInForce: 'PostOnly' } };
  for (const order of [entry, exit]) {
    f.account.orders = [order];
    assert.throws(() => planOrder(f), { code: 'close' });
  }
  f.account.orders = [exit];
  delete f.intent.limitOrder;
  assert.equal(planOrder(f).timeInForce, 'IOC');
});

test('only an explicit increase sizes into a matching position, without rounding past the add budget', () => {
  const f = fixture();
  f.account.positions = [position(0, 'Buy')];
  assert.throws(() => planOrder(f), OrderPolicyError);
  f.intent.action = 'increase';
  f.intent.notionalUsdt = 6;
  assert.throws(() => planOrder(f), OrderPolicyError);
  f.config.limits.scaleIn = { maxAdds: 3, notionalUsdt: 6, cooldownSeconds: 1800 };
  assert.deepEqual(orderPolicy.planOrderWithRisk(f), { body: { category: 'linear', symbol, positionIdx: 0,
    side: 'Buy', orderType: 'Limit', timeInForce: 'IOC', price: '100.55', qty: '0.05', reduceOnly: false,
    orderLinkId: f.orderLinkId }, entryNotionalUsdt: '5.0275' });
  f.intent.limitOrder = { price: '100', timeInForce: 'PostOnly' };
  assert.equal(planOrder(f).qty, '0.06');
  for (const change of [
    (x) => { x.account.positions = []; }, (x) => { x.account.positions[0].side = 'Sell'; },
    (x) => { x.intent.limitOrder.quantity = '0.05'; }, (x) => { x.instrument.lotSizeFilter.minOrderQty = '0.1'; },
    (x) => { x.intent.notionalUsdt = 7; }, (x) => { x.account.orders = [{ ...position(0, 'Buy'), open: true, reduceOnly: false, intent: 'entry' }]; },
  ]) {
    const changed = structuredClone(f);
    change(changed);
    assert.throws(() => planOrder(changed), OrderPolicyError);
  }
});
