import { isDeepStrictEqual } from 'node:util';
import { createHmac, createSecretKey } from 'node:crypto';

const origins = new Map([
  ['mainnet', 'https://api.bybit.com'],
  ['testnet', 'https://api-testnet.bybit.com'],
]);
const mainnetOrigins = new Set([
  origins.get('mainnet'), 'https://api.bytick.com', 'https://api.bybit.tr', 'https://api.bybit.kz',
  'https://api.bybitgeorgia.ge', 'https://api.bybit.ae', 'https://api.bybit.eu', 'https://api.bybit.id',
  'https://api.manepa.jp', 'https://api.spark-fintech.com',
]);
const recvWindow = '5000';
const timeoutMs = 8_000;
const maxResponseBytes = 1024 * 1024;
const maxPages = 20;
const maxBookDepth = 1000;

// Only explicit request, account, or order validation failures are decisive.
// Duplicate submissions, missing orders, server/rate errors and undocumented
// codes do not show whether an earlier or current mutation reached the exchange.
const definiteRejections = new Set([
  10001, 10002, 10003, 10004, 10005, 10007, 10008, 10009, 10010, 10024, 10027, 10028, 10029,
  110003, 110004, 110006, 110007, 110012, 110017, 110029, 110074,
]);

const symbolPattern = /^[A-Z0-9][A-Z0-9_-]{1,47}$/;
const orderIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const orderLinkPattern = /^[A-Za-z0-9_-]{1,36}$/;
const decimalPattern = /^\d{1,24}(?:\.\d{1,18})?$/;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const failedHttpStatus = (value) => Number.isInteger(value) && value >= 100 && value <= 599 && (value < 200 || value >= 300);
const requestMessages = new Map([
  ['network', 'Bybit request outcome is unavailable.'],
  ['timeout', 'Bybit request outcome is unavailable.'],
  ['http', 'Bybit returned an invalid response.'],
  ['invalidResponse', 'Bybit returned an invalid response.'],
  ['incompleteResponse', 'Bybit did not provide a complete paginated response.'],
]);
const responseIssues = new Set([
  'envelope', 'linearList', 'positionIdentity', 'orderIdentity', 'pagination', 'foreignSymbol', 'duplicateRow',
]);

export class BybitRequestError extends Error {
  constructor({ retCode, kind = 'network', httpStatus, responseIssue } = {}) {
    const exchange = Number.isSafeInteger(retCode);
    const failureKind = requestMessages.has(kind) ? kind : 'network';
    super(exchange ? `Bybit returned error ${retCode}.` : requestMessages.get(failureKind));
    this.name = 'BybitRequestError';
    this.kind = exchange ? 'exchange' : failureKind;
    this.retCode = exchange ? retCode : undefined;
    this.definitive = definiteRejections.has(this.retCode);
    if (this.kind === 'http' && failedHttpStatus(httpStatus)) this.httpStatus = httpStatus;
    if (this.kind === 'invalidResponse' && responseIssues.has(responseIssue)) this.responseIssue = responseIssue;
  }
}

function invalidResponse(responseIssue) {
  return new BybitRequestError({ kind: 'invalidResponse', responseIssue });
}

function transportError(error, signal) {
  const timedOut = signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError');
  return new BybitRequestError({ kind: timedOut ? 'timeout' : 'network' });
}

function requireSymbol(symbol) {
  if (!matches(symbol, symbolPattern)) throw new TypeError('An uppercase Bybit symbol is required.');
  return symbol;
}

function requireOrderIdentity(orderId, orderLinkId) {
  if ((orderId !== undefined && !matches(orderId, orderIdPattern)) ||
      (orderLinkId !== undefined && !matches(orderLinkId, orderLinkPattern)) ||
      (orderId === undefined && orderLinkId === undefined)) {
    throw new TypeError('A valid Bybit order identity is required.');
  }
}

async function readEnvelope(response, signal, isPost) {
  const responseIssue = isPost ? undefined : 'envelope';
  let reader, payload, httpStatus;
  let reading = false;
  try {
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxResponseBytes) {
      if (!response.ok && failedHttpStatus(response.status)) httpStatus = response.status;
      void response.body?.cancel().catch(() => {});
      throw invalidResponse(responseIssue);
    }
    reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    for (;;) {
      reading = true;
      const { value, done } = await reader.read();
      reading = false;
      if (done) break;
      length += value.byteLength;
      if (length > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        throw invalidResponse(responseIssue);
      }
      chunks.push(value);
    }
    payload = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch (error) {
    if (httpStatus !== undefined) throw new BybitRequestError({ kind: 'http', httpStatus });
    if (reading) throw transportError(error, signal);
    throw invalidResponse(responseIssue);
  } finally {
    reader?.releaseLock();
  }
  if (!record(payload) || !Number.isSafeInteger(payload.retCode) || !record(payload.result)) throw invalidResponse(responseIssue);
  if (payload.retCode !== 0) {
    if (typeof payload.retMsg !== 'string') throw invalidResponse(responseIssue);
    throw new BybitRequestError({ retCode: payload.retCode });
  }
  return payload;
}

function linearList(result) {
  if (result.category !== 'linear' || !Array.isArray(result.list) || result.list.some((row) => !record(row))) {
    throw invalidResponse('linearList');
  }
  return result.list;
}

function orderIdentity(row) {
  if (!matches(row.orderId, orderIdPattern) || !matches(row.symbol, symbolPattern)) throw invalidResponse('orderIdentity');
  return row.orderId;
}

function positionIdentity(row) {
  if (!matches(row.symbol, symbolPattern) || ![0, 1, 2].includes(row.positionIdx)) throw invalidResponse('positionIdentity');
  return `${row.symbol}:${row.positionIdx}`;
}

function exactPositionCursor(cursor, symbol) {
  const parts = cursor.split(/%2c/i);
  return parts.length === 3 && parts[0] === symbol && parts.slice(1).every((part) => /^-?\d{1,20}$/.test(part));
}

function exactOneWayRecord(row) {
  const timestamp = (value) => matches(value, /^\d{1,20}$/) && /[1-9]/.test(value);
  if (row.positionIdx !== 0 || row.positionStatus !== 'Normal' || !timestamp(row.createdTime) || !timestamp(row.updatedTime)) return false;
  if (row.seq === -1) {
    // A symbol that has never been traded may still have an initialized flat slot.
    return row.size === '0' && row.side === '' && (row.openTime === 0 || row.openTime === '0') && row.avgPrice === '0' &&
      row.positionValue === '' && row.unrealisedPnl === '' && row.isReduceOnly === false &&
      matches(row.markPrice, decimalPattern) && /[1-9]/.test(row.markPrice);
  }
  return Number.isSafeInteger(row.seq) && row.seq >= 0 && matches(row.size, decimalPattern) &&
    (/[1-9]/.test(row.size) ? ['Buy', 'Sell'].includes(row.side) : row.side === '');
}

function terminalEmptyPosition(row) {
  return row.positionIdx === 0 && row.size === '0' && row.side === '' && row.seq === -1 && row.positionStatus === '' &&
    (row.openTime === undefined || row.openTime === '') && row.isReduceOnly === false &&
    ['createdTime', 'updatedTime', 'markPrice', 'avgPrice', 'positionValue', 'unrealisedPnl'].every((field) => row[field] === '');
}

const scopeQuery = (symbol) => symbol === undefined ? { settleCoin: 'USDT' } : { symbol: requireSymbol(symbol) };

function bookLevel(level) {
  if (!Array.isArray(level) || level.length !== 2 ||
      !level.every((value) => matches(value, decimalPattern) && /[1-9]/.test(value))) {
    throw invalidResponse();
  }
  return level;
}

function bookLevels(rows, depth, descending) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > depth) throw invalidResponse();
  let previous;
  for (const row of rows) {
    const [price] = bookLevel(row);
    const [whole, fraction = ''] = price.split('.');
    const priceUnits = BigInt(whole + fraction.padEnd(18, '0'));
    if (previous !== undefined && (descending ? priceUnits >= previous : priceUnits <= previous)) throw invalidResponse();
    previous = priceUnits;
  }
  return rows;
}

export function createBybitV5({ environment, apiKey, apiSecret, origin = origins.get(environment), fetchImpl = fetch, now = Date.now } = {}) {
  if (!origin || (environment === 'mainnet' ? !mainnetOrigins.has(origin) : origin !== origins.get(environment)) ||
      !matches(apiKey, /^[A-Za-z0-9_-]{1,128}$/) || !matches(apiSecret, /^[!-~]{1,512}$/) ||
      typeof fetchImpl !== 'function' || typeof now !== 'function') {
    throw new TypeError('Bybit requires an explicit environment and valid API credentials.');
  }
  const secret = createSecretKey(apiSecret, 'utf8');

  async function request(path, { params, body, beforeSend, signal = AbortSignal.timeout(timeoutMs), signed = true } = {}) {
    const isPost = body !== undefined;
    const query = params ? new URLSearchParams(params).toString() : '';
    const wireBody = isPost ? JSON.stringify(body) : undefined;
    const url = `${origin}${path}${query ? `?${query}` : ''}`;
    const headers = { Accept: 'application/json' };
    if (isPost) headers['Content-Type'] = 'application/json';
    if (signed) {
      const stamp = now();
      if (!Number.isSafeInteger(stamp) || stamp < 0) throw new TypeError('Bybit signing requires a valid clock.');
      const timestamp = String(stamp);
      Object.assign(headers, {
        'X-BAPI-API-KEY': apiKey,
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-RECV-WINDOW': recvWindow,
        'X-BAPI-SIGN': createHmac('sha256', secret).update(timestamp + apiKey + recvWindow + (wireBody ?? query)).digest('hex'),
      });
    }
    const init = {
      method: isPost ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal, headers,
      ...(isPost && { body: wireBody }),
    };
    if (isPost) {
      const authorization = beforeSend();
      if (typeof authorization?.then === 'function') {
        void Promise.resolve(authorization).catch(() => {});
        throw new TypeError('Bybit order authorization must be synchronous.');
      }
    }
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      throw transportError(error, signal);
    }
    return readEnvelope(response, signal, isPost);
  }

  async function collect(path, query, limit, identity, exactSymbol) {
    const signal = AbortSignal.timeout(timeoutMs);
    const pages = new Set();
    const identities = new Map();
    const rows = [];
    let cursor = '';
    for (let page = 0; page < maxPages; page++) {
      const { result } = await request(path, {
        params: { category: 'linear', ...query, limit: String(limit), ...(cursor && { cursor }) }, signal,
      });
      const list = linearList(result);
      if (list.length > limit || typeof result.nextPageCursor !== 'string' || result.nextPageCursor.length > 2048) {
        throw invalidResponse('pagination');
      }
      for (const row of list) {
        if (exactSymbol !== undefined && row.symbol !== exactSymbol) throw invalidResponse('foreignSymbol');
        const key = identity(row);
        if (identities.has(key)) {
          if (path === '/v5/execution/list' && isDeepStrictEqual(identities.get(key), row)) continue;
          // On an exact one-way read Bybit can append a synthetic empty slot after
          // the real record. Do not mistake the terminal placeholder for a close.
          if (path === '/v5/position/list' && exactSymbol !== undefined && page === 1 &&
              rows.length === 1 && list.length === 1 && result.nextPageCursor === '' &&
              exactPositionCursor(cursor, exactSymbol) && exactOneWayRecord(rows[0]) && terminalEmptyPosition(row)) return rows;
          throw invalidResponse('duplicateRow');
        }
        identities.set(key, row);
        rows.push(row);
      }
      cursor = result.nextPageCursor;
      if (!cursor) return rows;
      if (pages.has(cursor)) throw invalidResponse('pagination');
      pages.add(cursor);
    }
    throw new BybitRequestError({ kind: 'incompleteResponse' });
  }

  async function market(path, symbol) {
    const { result, time } = await request(path, { params: { category: 'linear', symbol: requireSymbol(symbol) }, signed: false });
    const list = linearList(result);
    if (list.length !== 1 || list[0].symbol !== symbol || (result.nextPageCursor ?? '') !== '') throw invalidResponse();
    return { row: list[0], time };
  }

  async function submit(path, body, beforeSend) {
    if (!record(body) || typeof beforeSend !== 'function') {
      throw new TypeError('A Bybit order body and synchronous authorization are required.');
    }
    const { orderId, orderLinkId } = body;
    requireOrderIdentity(orderId, orderLinkId);
    const { result } = await request(path, { body, beforeSend });
    if (!matches(result.orderId, orderIdPattern) ||
        (result.orderLinkId !== '' && !matches(result.orderLinkId, orderLinkPattern)) ||
        (orderId !== undefined && result.orderId !== orderId) ||
        (orderLinkId !== undefined && result.orderLinkId !== orderLinkId)) {
      throw invalidResponse();
    }
    return result;
  }

  return {
    getKeyInfo: () => request('/v5/user/query-api').then(({ result }) => result),
    getAccountInfo: () => request('/v5/account/info').then(({ result }) => result),
    async getTradeBehaviour() {
      const { result: { lpaPerp } } = await request('/v5/account/user-setting-config');
      if (typeof lpaPerp !== 'boolean') throw invalidResponse();
      return { lpaPerp };
    },
    getPositions: async ({ symbol } = {}) => collect('/v5/position/list', scopeQuery(symbol), 100, positionIdentity, symbol),
    getOpenOrders: async ({ symbol } = {}) =>
      collect('/v5/order/realtime', { ...scopeQuery(symbol), openOnly: '0' }, 50, orderIdentity, symbol),
    getExecutions({ symbol, startTime, endTime } = {}) {
      if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime <= 0 ||
          endTime < startTime || endTime - startTime > 7 * 24 * 60 * 60 * 1000) throw invalidResponse();
      return collect('/v5/execution/list', { symbol: requireSymbol(symbol), startTime, endTime }, 100, (row) => {
        if (!matches(row.execId, orderIdPattern) || !matches(row.execTime, /^\d{10,16}$/) ||
            Number(row.execTime) < startTime || Number(row.execTime) > endTime) throw invalidResponse();
        return row.execId;
      }, symbol);
    },
    getOrderExecutions({ symbol, orderId, orderLinkId } = {}) {
      requireSymbol(symbol);
      if (!matches(orderId, orderIdPattern)) throw invalidResponse('orderIdentity');
      requireOrderIdentity(orderId, orderLinkId);
      return collect('/v5/execution/list', { symbol, orderId, execType: 'Trade' }, 100, (row) => {
        if (row.orderId !== orderId || (orderLinkId !== undefined && row.orderLinkId !== orderLinkId) ||
            row.execType !== 'Trade' || !matches(row.execId, orderIdPattern) || !matches(row.execQty, decimalPattern) ||
            !matches(row.execTime, /^\d{10,16}$/) || !Number.isSafeInteger(Number(row.execTime))) throw invalidResponse();
        return row.execId;
      }, symbol);
    },
    getInstrument: async (symbol) => (await market('/v5/market/instruments-info', symbol)).row,
    async getTakerFeeRate(symbol) {
      const { result } = await request('/v5/account/fee-rate', {
        params: { category: 'linear', symbol: requireSymbol(symbol) },
      });
      const { list } = result;
      if (!Array.isArray(list) || list.length !== 1 || list[0]?.symbol !== symbol ||
          !matches(list[0].takerFeeRate, /^0{1,24}(?:\.\d{1,18})?$/)) throw invalidResponse();
      return list[0].takerFeeRate;
    },
    async getBestQuote(symbol, { depth = 1 } = {}) {
      if (!Number.isSafeInteger(depth) || depth < 1 || depth > maxBookDepth) throw new TypeError('Invalid Bybit order book depth.');
      const { result } = await request('/v5/market/orderbook', {
        params: { category: 'linear', symbol: requireSymbol(symbol), limit: String(depth) }, signed: false,
      });
      const { s, b, a, cts } = result;
      if (s !== symbol || !Number.isSafeInteger(cts) || cts <= 0 || !Array.isArray(b) || !Array.isArray(a)) throw invalidResponse();
      const quote = { symbol, bid1Price: bookLevel(b[0])[0], ask1Price: bookLevel(a[0])[0], serverTime: cts };
      if (depth === 1) return quote;
      return { ...quote, bids: bookLevels(b, depth, true), asks: bookLevels(a, depth, false) };
    },
    async getTicker(symbol) {
      const { row, time } = await market('/v5/market/tickers', symbol);
      if (!Number.isSafeInteger(time) || time <= 0) throw invalidResponse();
      return { ...row, serverTime: time };
    },
    async getOrder({ symbol, orderId, orderLinkId } = {}) {
      requireOrderIdentity(orderId, orderLinkId);
      const query = { ...scopeQuery(requireSymbol(symbol)), ...(orderId && { orderId }), ...(orderLinkId && { orderLinkId }) };
      for (const path of ['/v5/order/realtime', '/v5/order/history']) {
        const rows = await collect(path, query, 50, orderIdentity);
        const exact = rows.filter((row) => row.symbol === symbol && (orderId === undefined || row.orderId === orderId) &&
          (orderLinkId === undefined || row.orderLinkId === orderLinkId));
        if (exact.length > 1) throw invalidResponse();
        if (exact.length === 1) return exact[0];
      }
      return undefined;
    },
    placeOrder: (body, beforeSend) => submit('/v5/order/create', body, beforeSend),
    cancelOrder: (body, beforeSend) => submit('/v5/order/cancel', body, beforeSend),
  };
}
