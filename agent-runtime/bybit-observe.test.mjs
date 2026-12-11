import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { createBybitObserver } from './bybit-observe.mjs';

const now = 1_800_000_000_000;
const apiKey = 'fixture-api-key';
const apiSecret = 'fixture-api-secret';
const positionPath = '/v5/position/list';
const orderPath = '/v5/order/realtime';
const walletPath = '/v5/account/wallet-balance';

const envelope = (result) => Response.json({ retCode: 0, retMsg: 'OK', result, time: now });
const page = (list = [], nextPageCursor = '') => envelope({ category: 'linear', list, nextPageCursor });
const position = {
  symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', size: '0.011',
  avgPrice: '50000', markPrice: '51000', positionValue: '561',
  unrealisedPnl: '11', takeProfit: '', stopLoss: '48500', updatedTime: String(now - 30),
};
const order = {
  orderId: '9d54d28a-4c1b-47e0-bba0-f3ea65906586',
  orderLinkId: 'user-defined-order-label',
  symbol: 'BTCUSDT', positionIdx: 1, side: 'Sell', qty: '0.011', leavesQty: '0.009',
  leavesValue: '480', reduceOnly: true, orderStatus: 'PartiallyFilled', orderType: 'Limit',
  price: '53000', triggerPrice: '', updatedTime: String(now - 10),
};

function observer(fetchImpl, environment = 'mainnet') {
  return createBybitObserver({ environment, apiKey, apiSecret, fetchImpl, now: () => now });
}

test('signs paginated position and open order GETs and returns only selected data', async () => {
  const calls = [];
  const cursor = 'start=10&limit=50/page 2%';
  const client = observer(async (request, options) => {
    const url = new URL(request);
    calls.push(url);
    assert.equal(url.origin, 'https://api.bybit.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.body, undefined);
    assert.equal(options.signal.aborted, false);
    assert.equal(url.searchParams.get('category'), 'linear');
    assert.equal(url.searchParams.get('settleCoin'), 'USDT');
    const headers = new Headers(options.headers);
    const expectedSignature = createHmac('sha256', apiSecret)
      .update(String(now) + apiKey + '5000' + url.search.slice(1)).digest('hex');
    assert.equal(headers.get('x-bapi-api-key'), apiKey);
    assert.equal(headers.get('x-bapi-timestamp'), String(now));
    assert.equal(headers.get('x-bapi-recv-window'), '5000');
    assert.equal(headers.get('x-bapi-sign'), expectedSignature);
    if (url.pathname === orderPath) {
      assert.equal(url.searchParams.get('openOnly'), '0');
      return page([order]);
    }
    assert.equal(url.pathname, positionPath);
    if (!url.searchParams.has('cursor')) return page([position], cursor);
    assert.equal(url.searchParams.get('cursor'), cursor);
    return page([{ ...position, positionIdx: 2, side: 'Sell', unrealisedPnl: '-3.25' }]);
  });
  const result = await client.snapshot();
  assert.deepEqual(calls.map((url) => url.pathname).sort(), [orderPath, positionPath, positionPath].sort());
  assert.deepEqual(result, {
    environment: 'mainnet', ready: true, startedAtMs: now, observedAtMs: now,
    positions: [
      { symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', size: '0.011', entryPrice: '50000',
        markPrice: '51000', notionalUsdt: '561', unrealizedPnlUsdt: '11', takeProfit: null, stopLoss: '48500',
        updatedAtMs: now - 30 },
      { symbol: 'BTCUSDT', positionIdx: 2, side: 'Sell', size: '0.011', entryPrice: '50000',
        markPrice: '51000', notionalUsdt: '561', unrealizedPnlUsdt: '-3.25', takeProfit: null, stopLoss: '48500',
        updatedAtMs: now - 30 },
    ],
    orders: [{ orderId: order.orderId, symbol: 'BTCUSDT', positionIdx: 1, side: 'Sell', size: '0.011',
      remainingSize: '0.009', remainingNotionalUsdt: '480', reduceOnly: true, status: 'PartiallyFilled',
      orderType: 'Limit', price: '53000', triggerPrice: null, updatedAtMs: now - 10 }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('uses Testnet explicitly and returns the optional unified USDT wallet without other coin data', async () => {
  const calls = [];
  const client = observer(async (request) => {
    const url = new URL(request);
    calls.push(url.pathname);
    assert.equal(url.origin, 'https://api-testnet.bybit.com');
    if (url.pathname === walletPath) {
      assert.equal(url.searchParams.get('accountType'), 'UNIFIED');
      assert.equal(url.searchParams.get('coin'), 'USDT');
      return envelope({ list: [{ accountType: 'UNIFIED', totalEquity: '1100', totalAvailableBalance: '',
        coin: [{ coin: 'USDT', equity: '1004', walletBalance: '1000' }, { coin: 'BTC', walletBalance: '0.01' }] }] });
    }
    return page();
  }, 'testnet');
  const result = await client.snapshot({ includeWallet: true });
  assert.deepEqual(calls.sort(), [walletPath, positionPath, orderPath].sort());
  assert.deepEqual(result.wallet, {
    totalEquityUsd: '1100', availableBalanceUsd: null, usdtEquity: '1004', usdtWalletBalance: '1000',
  });
  assert.equal(result.environment, 'testnet');
});

test('ignores explicit zero-size position rows and preserves unavailable decimal fields as null', async () => {
  const client = observer((request) => new URL(request).pathname === positionPath
    ? page([{ symbol: 'BTCUSDT', side: '', size: '0.00' }, { symbol: 'ETHUSDT', positionIdx: 0, side: 'Buy', size: '0.2' }])
    : page());
  const result = await client.snapshot();
  assert.deepEqual(result.positions, [{ symbol: 'ETHUSDT', positionIdx: 0, side: 'Buy', size: '0.2',
    entryPrice: null, markPrice: null, notionalUsdt: null, unrealizedPnlUsdt: null, takeProfit: null, stopLoss: null,
    updatedAtMs: null }]);
});

test('rejects invalid environment and unsafe header values before creating a connection', () => {
  assert.throws(() => observer(() => assert.fail('Network must not be used'), 'https://attacker.invalid'),
    { name: 'BybitObservationError', code: 'configuration' });
  assert.throws(() => createBybitObserver({ environment: 'mainnet', apiKey: 'key\nother-header: value', apiSecret }),
    { name: 'BybitObservationError', code: 'configuration' });
});

test('reports sanitized Bybit, rate limit, and network errors without raw response details', async () => {
  const callback = (operation) => observer((request) => new URL(request).pathname === positionPath ? operation() : page());
  for (const [errorCode, operation] of [
    ['rejected', () => Response.json({ retCode: 10003, retMsg: apiSecret })],
    ['rateLimited', () => new Response(apiSecret, { status: 429 })],
    ['rateLimited', () => Response.json({ retCode: 10006, retMsg: apiSecret })],
    ['unavailable', () => { throw new Error(apiSecret); }],
  ]) {
    await assert.rejects(callback(operation).snapshot(), (error) => {
      assert.equal(error.name, 'BybitObservationError');
      assert.equal(error.code, errorCode);
      assert.equal(error.cause, undefined);
      assert.equal(String(error).includes(apiSecret), false);
      return true;
    });
  }
});

test('fails the snapshot on malformed rows or oversized exchange responses', async () => {
  for (const malformedPage of [
    () => page([{ ...position, size: '0.001\nmalformed payload' }]),
    () => page([{ ...position, positionIdx: '1' }]),
    () => envelope({ category: 'spot', list: [], nextPageCursor: '' }),
    () => envelope({ category: 'linear', list: [] }),
    () => new Response('a'.repeat(1024 * 1024 + 1)),
  ]) {
    const client = observer((request) => new URL(request).pathname === positionPath ? malformedPage() : page());
    await assert.rejects(client.snapshot(), { name: 'BybitObservationError', code: 'invalidResponse' });
  }
});

test('bounds pagination and refuses repeats instead of returning an incomplete snapshot', async () => {
  for (const pattern of ['cursor', 'position', 'maximum']) {
    let requests = 0;
    const client = observer((request) => {
      if (new URL(request).pathname === orderPath) return page();
      requests++;
      return page(pattern === 'position' ? [position] : [], pattern === 'cursor' ? 'same' : String(requests));
    });
    await assert.rejects(client.snapshot(), { name: 'BybitObservationError', code: 'incomplete' });
    assert.equal(requests, pattern === 'maximum' ? 10 : 2);
  }
});

test('cancels before contacting the exchange if the caller has already aborted', async () => {
  const client = observer(() => assert.fail('Network must not be used'));
  await assert.rejects(client.snapshot({ signal: AbortSignal.abort() }),
    { name: 'BybitObservationError', code: 'cancelled' });
});
