import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { BybitRequestError, createBybitV5 } from './v5-client.mjs';

const apiKey = 'fixture-key';
const apiSecret = 'fixture-secret';
const time = 1796000000123;
const response = (result, retCode = 0) => Response.json({ retCode, result, time, retMsg: 'not for logs' });
const page = (list, nextPageCursor = '') => response({ category: 'linear', list, nextPageCursor });
const order = { orderId: 'exchange-id', orderLinkId: 'agent-id', symbol: 'BTCUSDT' };
const body = { category: 'linear', symbol: 'BTCUSDT', qty: '0.002', orderLinkId: 'agent-id' };
const build = (fetchImpl, options = {}) =>
  createBybitV5({ environment: 'testnet', apiKey, apiSecret, fetchImpl, now: () => time, ...options });
const signature = (input) => createHmac('sha256', apiSecret).update(`${time}${apiKey}5000${input}`).digest('hex');

test('reads the signed perpetual price limit behavior without changing account settings', async () => {
  let lpaPerp = true;
  const v5 = build(async (url, init) => {
    assert.equal(new URL(url).pathname, '/v5/account/user-setting-config');
    assert.equal(new URL(url).search, '');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers['X-BAPI-SIGN'], signature(''));
    return response({ lpaPerp, lpaSpot: false, smpType: 0 });
  });
  assert.deepEqual(await v5.getTradeBehaviour(), { lpaPerp: true });
  lpaPerp = false;
  assert.deepEqual(await v5.getTradeBehaviour(), { lpaPerp: false });
  lpaPerp = 'true';
  await assert.rejects(v5.getTradeBehaviour(), BybitRequestError);
});

test('signs the enrolled official regional origin, refusing custom origins and Testnet overrides', async () => {
  const origin = 'https://api.bybit.eu';
  const v5 = build(async (url, init) => {
    assert.equal(new URL(url).origin, origin);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['X-BAPI-SIGN'], signature(''));
    return response({ userID: 17 });
  }, { environment: 'mainnet', origin });
  assert.deepEqual(await v5.getKeyInfo(), { userID: 17 });
  assert.throws(() => build(() => assert.fail(), { environment: 'mainnet', origin: origin + '.invalid' }), TypeError);
  assert.throws(() => build(() => assert.fail(), { environment: 'testnet', origin }), TypeError);
});

test('uses a bounded complete execution window by symbol without suppressing foreign orders', async () => {
  const trades = [{ ...order, execId: 'one', execTime: String(time - 500) },
    { ...order, orderId: 'manual-order', execId: 'two', execTime: String(time) }];
  let visits = 0;
  const v5 = build(async (url, init) => {
    const request = new URL(url);
    assert.equal(request.pathname, '/v5/execution/list');
    assert.equal(request.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(request.searchParams.get('startTime'), String(time - 1_000));
    assert.equal(request.searchParams.get('endTime'), String(time));
    assert.equal(request.searchParams.has('orderId'), false);
    assert.equal(request.searchParams.has('execType'), false);
    assert.equal(init.headers['X-BAPI-SIGN'], signature(request.search.slice(1)));
    return visits++ === 0 ? page([trades[0]], 'next') : page([trades[1]]);
  });
  assert.deepEqual(await v5.getExecutions({ symbol: 'BTCUSDT', startTime: time - 1_000, endTime: time }), trades);
  assert.throws(() => v5.getExecutions({ symbol: 'BTCUSDT', startTime: time - 8 * 86400_000, endTime: time }), BybitRequestError);
});

test('signs the exact execution query for one order and rejects a different order in the response', async () => {
  const fill = { ...order, execId: 'fill-1', execType: 'Trade', execQty: '0.002', execTime: String(time) };
  let mismatched = false;
  const v5 = build(async (url, init) => {
    const request = new URL(url);
    assert.equal(request.pathname, '/v5/execution/list');
    assert.equal(request.searchParams.get('symbol'), order.symbol);
    assert.equal(request.searchParams.get('orderId'), order.orderId);
    assert.equal(request.searchParams.get('execType'), 'Trade');
    assert.equal(init.headers['X-BAPI-SIGN'], signature(request.search.slice(1)));
    return page([{ ...fill, ...(mismatched && { orderId: 'foreign-order' }) }]);
  });
  assert.deepEqual(await v5.getOrderExecutions(order), [fill]);
  mismatched = true;
  await assert.rejects(v5.getOrderExecutions(order), BybitRequestError);
});

test('signs the exact encoded query, paginates positions, and keeps flat symbol rows', async () => {
  const reads = [];
  const first = { symbol: 'BTCUSDT', positionIdx: 1, size: '0' };
  const last = { symbol: 'BTCUSDT', positionIdx: 2, size: '0' };
  const v5 = build(async (url, init) => {
    const request = new URL(url);
    reads.push(request);
    assert.equal(request.origin, 'https://api-testnet.bybit.com');
    assert.equal(request.pathname, '/v5/position/list');
    assert.equal(request.searchParams.get('category'), 'linear');
    assert.equal(request.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['X-BAPI-SIGN'], signature(request.search.slice(1)));
    assert.equal(init.headers['X-BAPI-API-KEY'], apiKey);
    return reads.length === 1 ? page([first], 'cursor+%32=/') : page([last]);
  });
  assert.deepEqual(await v5.getPositions({ symbol: 'BTCUSDT' }), [first, last]);
  assert.equal(reads[1].searchParams.get('cursor'), 'cursor+%32=/');
});

const oneWayHistory = { symbol: 'VANAUSDT', positionIdx: 0, seq: 10, positionStatus: 'Normal',
  createdTime: '1796000000000', updatedTime: '1796000000123', markPrice: '1.02', leverage: '5' };
const terminalPlaceholder = { symbol: 'VANAUSDT', positionIdx: 0, size: '0', side: '', seq: -1, positionStatus: '',
  createdTime: '', updatedTime: '', openTime: '', markPrice: '', avgPrice: '', positionValue: '', unrealisedPnl: '', isReduceOnly: false };

test('keeps the first real one-way row when Bybit appends the empty exact-position placeholder', async () => {
  for (const first of [
    { ...oneWayHistory, size: '0', side: '', openTime: '0', avgPrice: '0' },
    { ...oneWayHistory, size: '2', side: 'Buy', openTime: oneWayHistory.createdTime, avgPrice: '1', positionValue: '2.04', unrealisedPnl: '0.04' },
  ]) {
    const queries = [];
    const v5 = build((url, init) => {
      const request = new URL(url);
      assert.equal(request.pathname, '/v5/position/list');
      assert.equal(request.searchParams.get('symbol'), 'VANAUSDT');
      assert.equal(init.headers['X-BAPI-SIGN'], signature(request.search.slice(1)));
      queries.push(request.searchParams.get('cursor'));
      return queries.length === 1 ? page([first], 'VANAUSDT%2C0%2C0') : page([terminalPlaceholder]);
    });
    assert.deepEqual(await v5.getPositions({ symbol: 'VANAUSDT' }), [first]);
    assert.deepEqual(queries, [null, 'VANAUSDT%2C0%2C0']);
  }
});

test('reads an initialized never-traded one-way slot followed by the terminal empty placeholder', async () => {
  const symbol = '1000PEPEUSDT';
  const first = { ...oneWayHistory, symbol, seq: -1, size: '0', side: '', openTime: 0, avgPrice: '0',
    positionValue: '', unrealisedPnl: '', isReduceOnly: false };
  const last = { ...terminalPlaceholder, symbol };
  const client = (row) => build((url) => new URL(url).searchParams.has('cursor') ? page([last]) :
    page([row], `${symbol}%2C0%2C0`));
  assert.deepEqual(await client(first).getPositions({ symbol }), [first]);
  for (const patch of [{ size: '1', side: 'Buy' }, { isReduceOnly: true }, { markPrice: '' }, { avgPrice: '1' },
    { updatedTime: '' }, { positionValue: '1' }, { unrealisedPnl: '1' }, { openTime: '1' }]) {
    await assert.rejects(client({ ...first, ...patch }).getPositions({ symbol }), { responseIssue: 'duplicateRow' });
  }
});

test('still blocks ambiguous terminal duplicates and never uses the exact echo rule in broad reads', async () => {
  const oneWay = { ...oneWayHistory, size: '2', side: 'Buy' };
  const echo = (initial, secondPage, cursor = '', firstCursor = 'VANAUSDT%2C0%2C10') => {
    let seen = false;
    return build(() => seen ? page(secondPage, cursor) : (seen = true, page([initial], firstCursor)));
  };
  const duplicated = { name: 'BybitRequestError', responseIssue: 'duplicateRow', definitive: false };
  for (const patch of [{}, { size: '3' }, { side: 'Sell' }, { seq: 11 }, { seq: undefined }, { positionStatus: 'Liq' }, { updatedTime: '1796000000124' }]) {
    await assert.rejects(echo(oneWay, [{ ...oneWay, ...patch }]).getPositions({ symbol: 'VANAUSDT' }), duplicated);
  }
  const genuineClose = { ...oneWay, size: '0', side: '', seq: 11, updatedTime: '1796000000124' };
  await assert.rejects(echo(oneWay, [genuineClose]).getPositions({ symbol: 'VANAUSDT' }), duplicated);
  for (const patch of [{ seq: undefined }, { side: 'Buy' }, { size: '1' }, { markPrice: '1' }, { createdTime: '1796000000000' }, { positionStatus: 'Normal' }]) {
    await assert.rejects(echo(oneWay, [{ ...terminalPlaceholder, ...patch }]).getPositions({ symbol: 'VANAUSDT' }), duplicated);
  }
  await assert.rejects(echo({ ...oneWay, seq: undefined }, [terminalPlaceholder]).getPositions({ symbol: 'VANAUSDT' }), duplicated);
  await assert.rejects(echo(oneWay, [terminalPlaceholder], 'still-more').getPositions({ symbol: 'VANAUSDT' }), duplicated);
  await assert.rejects(echo(oneWay, [terminalPlaceholder], '', 'opaque-token').getPositions({ symbol: 'VANAUSDT' }), duplicated);
  await assert.rejects(echo(oneWay, [terminalPlaceholder]).getPositions(), duplicated);
  await assert.rejects(build(() => page([oneWay, oneWay])).getPositions({ symbol: 'VANAUSDT' }), duplicated);
  await assert.rejects(echo({ ...oneWay, positionIdx: 1 }, [{ ...terminalPlaceholder, positionIdx: 1 }]).getPositions({ symbol: 'VANAUSDT' }), duplicated);
});

test('gets key/account info and requests all active order kinds and exact public market rows', async () => {
  const result = { symbol: 'BTCUSDT', quoteCoin: 'USDT' };
  const seen = [];
  const v5 = build((url, init) => {
    const request = new URL(url);
    assert.equal(request.origin, 'https://api.bybit.com');
    seen.push(request.pathname);
    if (request.pathname === '/v5/user/query-api') {
      assert.equal(init.headers['X-BAPI-SIGN'], signature(''));
      return response({ userID: 17 });
    }
    if (request.pathname === '/v5/account/info') return response({ unifiedMarginStatus: 5 });
    if (request.pathname === '/v5/order/realtime') {
      assert.equal(request.searchParams.get('openOnly'), '0');
      assert.equal(request.searchParams.get('settleCoin'), 'USDT');
      assert.equal(request.searchParams.has('orderFilter'), false);
      return page([order]);
    }
    assert.equal(request.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(init.headers['X-BAPI-API-KEY'], undefined);
    return response({ category: 'linear', list: [result] });
  }, { environment: 'mainnet' });
  assert.deepEqual(await v5.getKeyInfo(), { userID: 17 });
  assert.deepEqual(await v5.getAccountInfo(), { unifiedMarginStatus: 5 });
  assert.deepEqual(await v5.getOpenOrders(), [order]);
  assert.deepEqual(await v5.getInstrument('BTCUSDT'), result);
  assert.deepEqual(await v5.getTicker('BTCUSDT'), { ...result, serverTime: time });
  assert.deepEqual(seen, ['/v5/user/query-api', '/v5/account/info', '/v5/order/realtime', '/v5/market/instruments-info', '/v5/market/tickers']);
});

test('fails closed on a duplicate row, a cursor cycle, truncated result, or wrong market row', async () => {
  const invalid = (error) => error instanceof BybitRequestError && error.definitive === false;
  await assert.rejects(build(() => page([order, order])).getOpenOrders(), invalid);
  await assert.rejects(build(() => page([], 'unchanged')).getPositions(), invalid);
  await assert.rejects(build(() => response({ category: 'linear', list: [] })).getPositions(), invalid);
  await assert.rejects(build(() => page([order])).getOpenOrders({ symbol: 'ETHUSDT' }), invalid);
  await assert.rejects(build(() => page([{ symbol: 'BTCUSDT', positionIdx: 0 }])).getPositions({ symbol: 'ETHUSDT' }), invalid);
  await assert.rejects(build(() => page([{ symbol: 'ETHUSDT' }])).getTicker('BTCUSDT'), invalid);
  await assert.rejects(build(() => page([{ symbol: 'BTCUSDT' }, { symbol: 'BTCUSDT' }])).getInstrument('BTCUSDT'), invalid);
});

test('looks up an exact order through realtime then history and never substitutes another ID', async () => {
  const paths = [];
  const query = { symbol: 'BTCUSDT', orderId: order.orderId, orderLinkId: order.orderLinkId };
  const v5 = build((url) => {
    const request = new URL(url);
    paths.push(request.pathname);
    assert.equal(request.searchParams.get('orderId'), order.orderId);
    assert.equal(request.searchParams.get('orderLinkId'), order.orderLinkId);
    if (request.pathname.endsWith('/realtime')) return page([{ ...order, orderLinkId: 'wrong-link' }]);
    return page([order]);
  });
  assert.deepEqual(await v5.getOrder(query), order);
  assert.deepEqual(paths, ['/v5/order/realtime', '/v5/order/history']);
  assert.equal(await build(() => page([])).getOrder(query), undefined);
  await assert.rejects(build(() => response({}, 10016)).getOrder(query), BybitRequestError);
});

test('exposes only the HTTP status when a Bybit read is rejected at the HTTP layer', async () => {
  const v5 = build(() => Response.json({ retCode: 110007, retMsg: 'private upstream message', result: {} }, { status: 403 }));
  await assert.rejects(v5.getPositions(), {
    name: 'BybitRequestError', kind: 'http', httpStatus: 403, retCode: undefined, definitive: false,
  });
});

test('reports a read deadline during either fetch or body consumption without exposing the original error', async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const hang = (signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new TypeError('private request details')), { once: true });
  });
  const timeout = build((url, { signal }) => hang(signal));
  const streamTimeout = build((url, { signal }) => new Response(new ReadableStream({
    start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }); },
  })));
  const checks = [timeout.getPositions(), streamTimeout.getPositions()].map((result) => assert.rejects(result, (error) => {
    assert.ok(error instanceof BybitRequestError);
    assert.equal(error.kind, 'timeout');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.message, /private|fixture/);
    return true;
  }));
  deadline.abort(new DOMException('private deadline details', 'TimeoutError'));
  await Promise.all(checks);
});

test('classifies a failed read without a deadline as a network error', async () => {
  const v5 = build(() => { throw new TypeError('private network error', { cause: apiSecret }); });
  await assert.rejects(v5.getPositions(), (error) => {
    assert.ok(error instanceof BybitRequestError);
    assert.equal(error.kind, 'network');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.message, /private|fixture/);
    return true;
  });
});

test('uses a fixed cause for invalid read shapes without exposing rejected values', async () => {
  for (const [fixture, responseIssue] of [
    [() => new Response('private invalid JSON'), 'envelope'],
    [() => response({ category: 'private category', list: [] }), 'linearList'],
    [() => page([{ symbol: 'BTCUSDT', positionIdx: 'private index' }]), 'positionIdentity'],
    [() => page([{ symbol: 'ETHUSDT', positionIdx: 0 }]), 'foreignSymbol'],
    [() => page([{ symbol: 'BTCUSDT', positionIdx: 0 }, { symbol: 'BTCUSDT', positionIdx: 0 }]), 'duplicateRow'],
    [() => page([], 'private repeated cursor'), 'pagination'],
  ]) {
    await assert.rejects(build(fixture).getPositions({ symbol: 'BTCUSDT' }), (error) => {
      assert.ok(error instanceof BybitRequestError);
      assert.equal(error.kind, 'invalidResponse');
      assert.equal(error.responseIssue, responseIssue);
      assert.equal(error.definitive, false);
      assert.doesNotMatch(error.message, /private|fixture/);
      return true;
    });
  }
  await assert.rejects(build(() => page([{ symbol: 'BTCUSDT' }])).getOpenOrders(), {
    name: 'BybitRequestError', kind: 'invalidResponse', responseIssue: 'orderIdentity',
  });
});

test('gives an incomplete paginated read a distinct classification', async () => {
  let visits = 0;
  const v5 = build(() => page([], `cursor-${++visits}`));
  await assert.rejects(v5.getPositions(), { name: 'BybitRequestError', kind: 'incompleteResponse', definitive: false });
  assert.equal(visits, 20);
});

test('exposes the numeric Bybit read rejection code without retaining response fields', async () => {
  const v5 = build(() => response({ payload: apiSecret }, 10005));
  await assert.rejects(v5.getAccountInfo(), (error) => {
    assert.ok(error instanceof BybitRequestError);
    assert.equal(error.kind, 'exchange');
    assert.equal(error.retCode, 10005);
    assert.equal(error.httpStatus, undefined);
    assert.doesNotMatch(String(error) + JSON.stringify(error), /not for logs|fixture/);
    return true;
  });
});

test('calls the synchronous authorization after signing and immediately before each POST', async () => {
  const calls = [];
  const v5 = build((url, init) => {
    calls.push(new URL(url).pathname);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['X-BAPI-SIGN'], signature(init.body));
    assert.deepEqual(JSON.parse(init.body), body);
    return response({ orderId: order.orderId, orderLinkId: order.orderLinkId });
  }, { now: () => { calls.push('sign'); return time; } });
  const authorize = () => calls.push('authorize');
  assert.deepEqual(await v5.placeOrder(body, authorize), { orderId: order.orderId, orderLinkId: order.orderLinkId });
  await v5.cancelOrder(body, authorize);
  assert.deepEqual(calls, ['sign', 'authorize', '/v5/order/create', 'sign', 'authorize', '/v5/order/cancel']);

  const blocked = new Error('lease changed');
  await assert.rejects(v5.placeOrder(body, () => { throw blocked; }), (error) => error === blocked);
  await assert.rejects(v5.placeOrder(body, async () => {}), TypeError);
  await assert.rejects(v5.placeOrder(body), TypeError);
  assert.equal(calls.filter((call) => call.startsWith('/')).length, 2);
});

test('separates known rejects from ambiguous responses and does not retry or expose response text', async () => {
  for (const [fixture, expectedCode, definitive] of [
    [() => response({}, 110007), 110007, true],
    [() => response({}, 110072), 110072, false],
    [() => response({}, 10014), 10014, false],
    [() => response({}, 110001), 110001, false],
    [() => response({}, 10016), 10016, false],
    [() => Response.json({ retCode: 110007, retMsg: 'private body', result: {} }, { status: 429 }), undefined, false],
    [() => Response.json({ retCode: 110007 }), undefined, false],
    [() => Response.json({ retCode: 0 }), undefined, false],
    [() => response({ orderId: order.orderId, orderLinkId: 'wrong-link' }), undefined, false],
    [() => { throw new Error('private network error'); }, undefined, false],
  ]) {
    let attempts = 0;
    await assert.rejects(build(() => { attempts++; return fixture(); }).placeOrder(body, () => {}), (error) => {
      assert.ok(error instanceof BybitRequestError);
      assert.equal(error.retCode, expectedCode);
      assert.equal(error.definitive, definitive);
      assert.doesNotMatch(error.message, /private|not for logs|fixture/);
      return true;
    });
    assert.equal(attempts, 1);
  }
});

test('only accepts explicit exchange environments', () => {
  for (const environment of ['demo', 'https://example.test', undefined]) {
    assert.throws(() => build(() => assert.fail('must not fetch'), { environment }), TypeError);
  }
});

const book = { s: 'BTCUSDT', b: [['9.99', '2']], a: [['10.01', '3']], ts: time - 25, cts: time - 200 };

test('gets unsigned depth-one best quotes and uses the matching-engine timestamp', async () => {
  const v5 = build((url, init) => {
    const request = new URL(url);
    assert.equal(request.pathname, '/v5/market/orderbook');
    assert.deepEqual(Object.fromEntries(request.searchParams), { category: 'linear', symbol: 'BTCUSDT', limit: '1' });
    assert.equal(init.method, 'GET');
    assert.equal(init.headers['X-BAPI-SIGN'], undefined);
    assert.equal(init.headers['X-BAPI-API-KEY'], undefined);
    return response(book);
  });
  assert.deepEqual(await v5.getBestQuote('BTCUSDT'), {
    symbol: 'BTCUSDT', bid1Price: '9.99', ask1Price: '10.01', serverTime: book.cts,
  });
});

test('reads an unsigned, bounded book with the original decimal price and size of each level', async () => {
  const b = [['9.99', '0.123456789012345678'], ['9.98', '2']];
  const a = [['10.01', '3'], ['10.02', '4.000000000000000001']];
  const v5 = build((url, init) => {
    const request = new URL(url);
    assert.equal(request.pathname, '/v5/market/orderbook');
    assert.deepEqual(Object.fromEntries(request.searchParams), { category: 'linear', symbol: 'BTCUSDT', limit: '50' });
    assert.equal(init.headers['X-BAPI-SIGN'], undefined);
    return response({ ...book, b, a });
  });
  assert.deepEqual(await v5.getBestQuote('BTCUSDT', { depth: 50 }), {
    symbol: 'BTCUSDT', bid1Price: '9.99', ask1Price: '10.01', serverTime: book.cts, bids: b, asks: a,
  });
});

test('rejects duplicate, unsorted, malformed and oversized depth without using a partial quote', async () => {
  for (const patch of [
    { b: [['9.99', '2'], ['9.990', '3']] }, { a: [['10.01', '3'], ['10.00', '4']] },
    { b: [['9.99', '2'], ['9.98', '0']] }, { b: [['9.99', '2'], ['9.98', '2'], ['9.97', '2']] },
  ]) {
    const v5 = build(() => response({ ...book, ...patch }));
    await assert.rejects(v5.getBestQuote('BTCUSDT', { depth: 2 }), BybitRequestError);
  }
  const v5 = build(() => assert.fail('invalid depth must not fetch'));
  await assert.rejects(v5.getBestQuote('BTCUSDT', { depth: 1001 }), TypeError);
});

test('gets the exact signed linear taker-fee rate for the requested symbol', async () => {
  const v5 = build((url, init) => {
    const request = new URL(url);
    assert.equal(request.pathname, '/v5/account/fee-rate');
    assert.deepEqual(Object.fromEntries(request.searchParams), { category: 'linear', symbol: 'BTCUSDT' });
    assert.equal(init.method, 'GET');
    assert.equal(init.headers['X-BAPI-SIGN'], signature(request.search.slice(1)));
    assert.equal(init.headers['X-BAPI-API-KEY'], apiKey);
    return response({ list: [{ symbol: 'BTCUSDT', takerFeeRate: '0.0011', makerFeeRate: '-0.00001' }] });
  });
  assert.equal(await v5.getTakerFeeRate('BTCUSDT'), '0.0011');
});

test('rejects missing, duplicate, foreign or invalid fee rates without substitution', async () => {
  for (const list of [[], [{ symbol: 'ETHUSDT', takerFeeRate: '0.001' }],
    [{ symbol: 'BTCUSDT', takerFeeRate: '-0.001' }], [{ symbol: 'BTCUSDT', takerFeeRate: '1' }],
    [{ symbol: 'BTCUSDT', takerFeeRate: '0.001' }, { symbol: 'BTCUSDT', takerFeeRate: '0.002' }],
  ]) {
    await assert.rejects(build(() => response({ list })).getTakerFeeRate('BTCUSDT'), BybitRequestError);
  }
});

test('rejects unusable book rows and timestamps without falling back to response time', async () => {
  for (const patch of [
    { s: 'ETHUSDT' }, { b: [] }, { a: [['0', '3']] }, { b: [['not-a-price', '2']] }, { b: [['9.99']] },
    { a: [['10.01', '0']] }, { cts: undefined }, { cts: 0 }, { cts: String(time) }, { cts: time + 0.1 },
  ]) {
    const v5 = build(() => response({ ...book, ...patch }));
    await assert.rejects(v5.getBestQuote('BTCUSDT'), BybitRequestError);
  }
});

test('only identical executions may overlap two pages of a history read', async () => {
  const fill = { ...order, execId: 'overlap', execType: 'Trade', execQty: '0.002', execTime: String(time) };
  const query = { symbol: order.symbol, startTime: time - 100, endTime: time };
  for (const qty of [fill.execQty, '0.003']) {
    const client = build(async (url) => new URL(url).searchParams.has('cursor')
      ? page([{ ...fill, execQty: qty }]) : page([fill], 'next'));
    if (qty === fill.execQty) assert.deepEqual(await client.getExecutions(query), [fill]);
    else await assert.rejects(client.getExecutions(query), BybitRequestError);
  }
});
