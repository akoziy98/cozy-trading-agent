import { createHmac, createSecretKey } from 'node:crypto';

const origins = new Map([
  ['mainnet', 'https://api.bybit.com'],
  ['testnet', 'https://api-testnet.bybit.com'],
]);
const recvWindow = '5000';
const snapshotTimeoutMs = 8_000;
const maxResponseBytes = 1024 * 1024;
const maxPages = 10;
const openStatuses = ['New', 'PartiallyFilled', 'Untriggered'];
const errorText = {
  configuration: 'Bybit observation requires an explicit environment and valid API credentials.',
  unavailable: 'The Bybit account could not be reached in time.',
  rejected: 'Bybit refused the account read.',
  rateLimited: 'Bybit limited the account reads. Wait before retrying.',
  invalidResponse: 'Bybit returned an invalid account response.',
  incomplete: 'Bybit did not return a complete account snapshot.',
  cancelled: 'The Bybit observation was cancelled.',
};

export class BybitObservationError extends Error {
  constructor(code) {
    super(errorText[code]);
    this.name = 'BybitObservationError';
    this.code = code;
  }
}

function invalidResponse() {
  return new BybitObservationError('invalidResponse');
}

function decimal(value, { signed = false, optional = false } = {}) {
  if (optional && (value === undefined || value === '')) return null;
  const pattern = signed ? /^-?\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/;
  if (typeof value !== 'string' || value.length > 64 || !pattern.test(value)) throw invalidResponse();
  return value;
}

function timestamp(value) {
  if (value === undefined || value === '' || value === '0') return null;
  const milliseconds = Number(value);
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(milliseconds)) throw invalidResponse();
  return milliseconds;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function instrumentScope(row) {
  const { symbol, positionIdx, side } = row;
  if (typeof symbol !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{1,47}$/.test(symbol) ||
      ![0, 1, 2].includes(positionIdx) || !['Buy', 'Sell'].includes(side)) throw invalidResponse();
  return { symbol, positionIdx, side };
}

function readPosition(row) {
  if (!isRecord(row)) throw invalidResponse();
  const size = decimal(row.size);
  if (Number(size) === 0) return null;
  const scope = instrumentScope(row);
  if ((scope.positionIdx === 1 && scope.side !== 'Buy') || (scope.positionIdx === 2 && scope.side !== 'Sell')) {
    throw invalidResponse();
  }
  return {
    ...scope, size,
    entryPrice: decimal(row.avgPrice, { optional: true }),
    markPrice: decimal(row.markPrice, { optional: true }),
    notionalUsdt: decimal(row.positionValue, { optional: true }),
    unrealizedPnlUsdt: decimal(row.unrealisedPnl, { signed: true, optional: true }),
    takeProfit: decimal(row.takeProfit, { optional: true }),
    stopLoss: decimal(row.stopLoss, { optional: true }),
    updatedAtMs: timestamp(row.updatedTime),
  };
}

function readOrder(row) {
  if (!isRecord(row)) throw invalidResponse();
  const { orderId, orderStatus: status, orderType, reduceOnly } = row;
  if (typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(orderId) ||
      !openStatuses.includes(status) || !['Limit', 'Market'].includes(orderType) ||
      typeof reduceOnly !== 'boolean') throw invalidResponse();
  return {
    orderId, ...instrumentScope(row),
    size: decimal(row.qty),
    remainingSize: decimal(row.leavesQty, { optional: true }),
    remainingNotionalUsdt: decimal(row.leavesValue, { optional: true }),
    reduceOnly, status, orderType,
    price: decimal(row.price, { optional: true }),
    triggerPrice: decimal(row.triggerPrice, { optional: true }),
    updatedAtMs: timestamp(row.updatedTime),
  };
}

function readWallet(result) {
  if (!Array.isArray(result.list) || result.list.length > 1) throw invalidResponse();
  const account = result.list[0];
  if (account !== undefined && (!isRecord(account) || account.accountType !== 'UNIFIED' || !Array.isArray(account.coin))) {
    throw invalidResponse();
  }
  const assets = account?.coin.filter((asset) => asset?.coin === 'USDT') ?? [];
  if (assets.length > 1) throw invalidResponse();
  const options = { signed: true, optional: true };
  return {
    totalEquityUsd: decimal(account?.totalEquity, options),
    availableBalanceUsd: decimal(account?.totalAvailableBalance, options),
    usdtEquity: decimal(assets[0]?.equity, options),
    usdtWalletBalance: decimal(assets[0]?.walletBalance, options),
  };
}

async function readBody(response) {
  if (!response.body || Number(response.headers.get('content-length')) > maxResponseBytes) {
    void response.body?.cancel().catch(() => {});
    throw invalidResponse();
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        throw invalidResponse();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof BybitObservationError) throw error;
    throw new BybitObservationError('unavailable');
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    throw invalidResponse();
  }
}

export function createBybitObserver({ environment, apiKey, apiSecret, fetchImpl = fetch, now = Date.now } = {}) {
  const origin = origins.get(environment);
  if (!origin || typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(apiKey) ||
      typeof apiSecret !== 'string' || !/^[!-~]{1,512}$/.test(apiSecret) ||
      typeof fetchImpl !== 'function' || typeof now !== 'function') {
    throw new BybitObservationError('configuration');
  }
  const secret = createSecretKey(apiSecret, 'utf8');

  function currentTime() {
    const milliseconds = now();
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new BybitObservationError('configuration');
    return milliseconds;
  }

  async function get(path, parameters, signal) {
    const query = new URLSearchParams(parameters).toString();
    const time = String(currentTime());
    const signature = createHmac('sha256', secret).update(time + apiKey + recvWindow + query).digest('hex');
    let response;
    try {
      signal.throwIfAborted();
      response = await fetchImpl(`${origin}${path}?${query}`, {
        method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
        headers: {
          Accept: 'application/json',
          'X-BAPI-API-KEY': apiKey,
          'X-BAPI-TIMESTAMP': time,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': signature,
        },
      });
    } catch {
      throw new BybitObservationError('unavailable');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 429) throw new BybitObservationError('rateLimited');
      throw new BybitObservationError(response.status >= 500 ? 'unavailable' : 'rejected');
    }
    const payload = await readBody(response);
    if (!isRecord(payload) || !Number.isSafeInteger(payload.retCode)) throw invalidResponse();
    if (payload.retCode === 10006 || payload.retCode === 429) throw new BybitObservationError('rateLimited');
    if (payload.retCode !== 0) throw new BybitObservationError('rejected');
    if (!isRecord(payload.result)) throw invalidResponse();
    return payload.result;
  }

  async function collect(path, limit, parameters, readRow, identity, signal) {
    const cursors = new Set();
    const identities = new Set();
    const rows = [];
    let cursor;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const result = await get(path, {
        category: 'linear', settleCoin: 'USDT', ...parameters, limit: String(limit),
        ...(cursor && { cursor }),
      }, signal);
      if (result.category !== 'linear' || !Array.isArray(result.list) || result.list.length > limit ||
          typeof result.nextPageCursor !== 'string' || result.nextPageCursor.length > 2048) {
        throw invalidResponse();
      }
      for (const item of result.list) {
        const row = readRow(item);
        if (row === null) continue;
        const key = identity(row);
        if (identities.has(key)) throw new BybitObservationError('incomplete');
        identities.add(key);
        rows.push(row);
      }
      cursor = result.nextPageCursor;
      if (!cursor) return rows;
      if (cursors.has(cursor)) throw new BybitObservationError('incomplete');
      cursors.add(cursor);
    }
    throw new BybitObservationError('incomplete');
  }

  return {
    async snapshot({ includeWallet = false, signal: callerSignal } = {}) {
      if (callerSignal?.aborted) throw new BybitObservationError('cancelled');
      const startedAtMs = currentTime();
      const stop = new AbortController();
      const deadline = AbortSignal.timeout(snapshotTimeoutMs);
      const signal = AbortSignal.any([stop.signal, deadline, ...(callerSignal ? [callerSignal] : [])]);
      try {
        const [positions, orders, wallet] = await Promise.all([
          collect('/v5/position/list', 100, {}, readPosition, (row) => `${row.symbol}:${row.positionIdx}`, signal),
          collect('/v5/order/realtime', 50, { openOnly: '0' }, readOrder, (row) => row.orderId, signal),
          includeWallet && get('/v5/account/wallet-balance', { accountType: 'UNIFIED', coin: 'USDT' }, signal).then(readWallet),
        ]);
        if (callerSignal?.aborted) throw new BybitObservationError('cancelled');
        if (deadline.aborted) throw new BybitObservationError('unavailable');
        return { environment, ready: true, startedAtMs, observedAtMs: currentTime(), positions, orders,
          ...(includeWallet && { wallet }) };
      } catch (error) {
        if (callerSignal?.aborted) throw new BybitObservationError('cancelled');
        throw error;
      } finally {
        stop.abort();
      }
    },
  };
}
