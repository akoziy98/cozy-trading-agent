import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BybitRequestError, createBybitV5 } from './v5-client.mjs';
import { isEntryPriceDeltaPct, openBrokerLedger } from './ledger.mjs';
import { OrderPolicyError, planOrderWithRisk } from './order-policy.mjs';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const UID = /^[1-9][0-9]{0,19}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const LINK = /^[A-Za-z0-9_-]{1,36}$/;
const decimal = /^\d{1,24}(?:\.\d{1,18})?$/;
const signedDecimal = /^-?\d{1,24}(?:\.\d{1,18})?$/;
const openStatuses = new Set(['Created', 'New', 'PartiallyFilled', 'Untriggered', 'Triggered', 'Active']);
const entrySetups = new Set(['continuation', 'reversal']);
const terminalStatuses = {
  Filled: 'filled', Cancelled: 'cancelled', PartiallyFilledCanceled: 'cancelled',
  Rejected: 'rejected', Deactivated: 'cancelled',
};
const defaultMaxAgeMs = 30_000;
const profitExitBookDepth = 50;
const maxOperationRows = 100;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const sameScope = (left, right) => left?.symbol === right?.symbol && left?.positionIdx === right?.positionIdx;
const positive = (value) => valid(value, decimal) && Number.isFinite(Number(value)) && Number(value) > 0;
const canonicalDecimal = (value) => value.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
const sameDecimal = (left, right) =>
  valid(left, decimal) && valid(right, decimal) && canonicalDecimal(left) === canonicalDecimal(right);

function decimalUnits(value) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
}

function tradeTiming(onTiming, event) {
  if (typeof onTiming !== 'function') return;
  try { void Promise.resolve(onTiming(event)).catch(() => undefined); }
  catch { /* Optional timing telemetry must not affect authorization or execution. */ }
}

function exactExecutionTimes(rows, filledQuantity) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  let atMs = Infinity, lastAtMs = 0, filled = 0n;
  for (const row of rows) {
    const time = Number(row.execTime);
    if (!Number.isSafeInteger(time) || time <= 0 || !positive(row.execQty)) return;
    atMs = Math.min(atMs, time);
    lastAtMs = Math.max(lastAtMs, time);
    filled += decimalUnits(row.execQty);
  }
  if (filled === decimalUnits(filledQuantity)) return { atMs, lastAtMs };
}

const bybitErrorLabels = new Map([
  [10000, 'сервер не успел обработать запрос'], [10001, 'Bybit отклонил параметры запроса'],
  [10002, 'запрос не уложился в допустимое окно времени'], [10003, 'Bybit не принял API-ключ в этой среде'],
  [10004, 'Bybit не принял подпись запроса'], [10005, 'у API-ключа недостаточно прав'],
  [10006, 'превышен лимит запросов'], [10007, 'Bybit не подтвердил аутентификацию'],
  [10009, 'Bybit ограничивает доступ из этого региона'], [10010, 'IP не входит в список разрешённых для ключа'],
  [10016, 'ошибка на стороне Bybit'], [10024, 'запрос остановлен проверкой ограничений Bybit'],
  [10028, 'этот запрос доступен только для Unified-аккаунта'],
  [10029, 'Bybit не принял тикер, проверьте доступность инструмента для аккаунта'],
  [33004, 'срок действия API-ключа истёк'],
  [110003, 'цена заявки вне допустимого диапазона'], [110004, 'недостаточно средств в кошельке'],
  [110006, 'не хватает средств на маржу позиции'], [110007, 'недостаточно доступного баланса'],
  [110012, 'недостаточно доступного баланса'], [110017, 'после округления объём заявки равен нулю'],
  [110029, 'данный инструмент не поддерживает режим хеджирования'],
]);

const bybitResponseIssues = new Map([
  ['envelope', 'неверная структура ответа API'], ['linearList', 'невалидный список линейных контрактов или позиций'],
  ['positionIdentity', 'невалидный тикер или индекс позиции'], ['orderIdentity', 'невалидный идентификатор заявки'],
  ['pagination', 'невалидная пагинация'],
  ['foreignSymbol', 'ответ содержит другой тикер'], ['duplicateRow', 'ответ содержит повторяющуюся запись'],
]);

const bybitOrderReasons = new Map([
  ['EC_LimitOrderInvalidPrice', 'недопустимая цена лимитной заявки'],
  ['EC_NoEnoughQtyToFill', 'недостаточно объёма для исполнения'],
  ['EC_NoImmediateQtyToFill', 'недостаточно ликвидности для немедленного исполнения'],
  ['EC_InvalidSymbolStatus', 'инструмент недоступен для такой заявки'],
  ['EC_BySelfMatch', 'заявка пересеклась с другой заявкой этого же счёта'],
  ['EC_InvalidPriceScale', 'цена не соответствует шагу инструмента'],
  ['EC_EcInvalidQty', 'недопустимый объём заявки'],
  ['EC_InvalidAmount', 'недопустимая сумма заявки'],
  ['EC_ReachRiskPriceLimit', 'цена вышла за пределы лимита риска'],
  ['EC_ReachMarketPriceLimit', 'цена вышла за пределы биржевого лимита'],
]);

const orderPolicyLabels = new Map([
  ['invalid', 'Параметры заявки или торговой конфигурации не прошли проверку.'],
  ['action', 'Поддерживаются только вход и полное закрытие позиции.'],
  ['mode', 'Сторона заявки или слот позиции не соответствует режиму счёта.'],
  ['market', 'Инструмент или котировка не соответствуют правилам линейных USDT-перпетуалов.'],
  ['decimal', 'Цена, объём или другой числовой параметр заявки имеет неверный формат.'],
  ['account', 'Состояние счёта или право работать с этим слотом позиции не подтверждено.'],
  ['direction', 'Направление заявки конфликтует с существующей позицией или активной заявкой.'],
  ['close', 'Не подтверждена ровно одна принадлежащая агенту позиция без активной заявки на вход.'],
  ['price', 'Не удалось подобрать лимитную цену в пределах шага цены и допуска на проскальзывание.'],
  ['quantity', 'Объём заявки не соответствует минимуму, максимуму или шагу объёма Bybit.'],
  ['notional', 'Не удалось рассчитать номинал заявки по правилам Cozy и Bybit.'],
]);

const notionalConstraintLabels = new Map([
  ['entryLimit', 'Запрошенная сумма заявки превышает целевой размер входа Cozy.'],
]);

const profitExitConstraintLabels = new Map([
  ['invalidTerms', 'Не подтверждены цена входа, комиссия или условия прибыльного выхода.'],
  ['threshold', 'Исполнимая цена в стакане не достигает чистого порога выхода.'],
  ['depth', 'В стакане не подтверждён полный объём позиции в пределах цены выхода.'],
]);

function profitExitDiagnostic(details, { ticker, position, outcome } = {}) {
  const { bid = ticker?.bid1Price, ask = ticker?.ask1Price, limitPrice,
    availableSize, requiredSize, targetNetPct } = details ?? {};
  return [positive(position?.markPrice) && `Mark ${position.markPrice}.`,
    positive(bid) && positive(ask) && `Стакан bid ${bid}, ask ${ask}.`,
    positive(limitPrice) && `Лимит IOC ${limitPrice}.`,
    valid(availableSize, decimal) && positive(requiredSize) && `В стакане ${availableSize} из ${requiredSize}.`,
    valid(targetNetPct, decimal) && `Чистый порог ${targetNetPct}%.`,
    positive(outcome?.averageFillPrice) && `Средняя цена исполнения ${outcome.averageFillPrice}.`,
  ].filter(Boolean).join(' ');
}

function safeOrderPolicyDiagnostic(error, intent, instrument, ticker, position) {
  if (!(error instanceof OrderPolicyError)) return undefined;
  if (error.code === 'profitExit') {
    return [profitExitConstraintLabels.get(error.constraint) ?? 'Не удалось проверить прибыльный выход.',
      profitExitDiagnostic(error.details, { ticker, position })].filter(Boolean).join(' ');
  }
  const label = (error.code === 'notional' && notionalConstraintLabels.get(error.constraint)) || orderPolicyLabels.get(error.code);
  if (intent.action !== 'open' || !['quantity', 'notional'].includes(error.code)) return label;
  const limits = instrument?.lotSizeFilter;
  const budget = typeof intent.notionalUsdt === 'number' ? String(intent.notionalUsdt) : intent.notionalUsdt;
  return [label, valid(budget, decimal) && `Запрошено ${budget} USDT.`,
    valid(limits?.minNotionalValue, decimal) && `Минимум по сумме ${limits.minNotionalValue} USDT.`,
    valid(limits?.minOrderQty, decimal) && `Минимум по объёму ${limits.minOrderQty}.`,
    valid(limits?.qtyStep, decimal) && `Шаг объёма ${limits.qtyStep}.`,
  ].filter(Boolean).join(' ');
}

function safeRequestDiagnostic(error) {
  if (!(error instanceof BybitRequestError)) return undefined;
  const { retCode, httpStatus, kind, responseIssue } = error;
  if (Number.isSafeInteger(retCode) && retCode !== 0) {
    const label = bybitErrorLabels.get(retCode);
    return `Код Bybit ${retCode}${label ? ` — ${label}` : ''}.`;
  }
  switch (kind) {
    case 'http':
      return Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? `Bybit вернул HTTP ${httpStatus}.` : 'Ошибка HTTP при чтении Bybit.';
    case 'timeout': return 'Истекло время ожидания ответа Bybit.';
    case 'network': return 'Сетевая ошибка при запросе к Bybit.';
    case 'incompleteResponse': return 'Bybit не вернул все страницы ответа.';
    case 'invalidResponse': {
      const issue = bybitResponseIssues.get(responseIssue);
      return issue ? `Ответ Bybit не прошёл проверку — ${issue}.` : 'Ответ Bybit не соответствует ожидаемому формату.';
    }
    default: return undefined;
  }
}

export class BybitBrokerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BybitBrokerError';
  }
}

function validMaxAgeMs(value) {
  return Number.isSafeInteger(value) && value >= 250 && value <= 30_000;
}

function validSlippageBps(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000;
}

function ageIssue(label, ageMs, limitMs, { allowFuture = false } = {}) {
  if (!Number.isFinite(ageMs) || (!allowFuture && ageMs < 0))
    return `${label}: не удалось определить возраст данных (предел ${limitMs} мс).`;
  if (Math.abs(ageMs) > limitMs) {
    const age = Math.ceil(Math.abs(ageMs));
    const detail = ageMs < 0 ? `метка времени на ${age} мс впереди локальных часов` : `возраст ${age} мс`;
    return `${label}: ${detail}, предел ${limitMs} мс.`;
  }
}

function requireAuthorization(authorize, ...args) {
  const result = authorize(...args);
  if (typeof result?.then === 'function') {
    void Promise.resolve(result).catch(() => undefined);
    throw new BybitBrokerError('Bybit requires synchronous authorization to write');
  }
  if (result === false) throw new BybitBrokerError('Bybit write was not authorized');
}

export function uidOf(key) {
  if (valid(key?.userIDInt64, UID)) return key.userIDInt64;
  if (valid(key?.userID, UID)) return key.userID;
  if (Number.isSafeInteger(key?.userID) && key.userID > 0) return String(key.userID);
}

function hasPositionIdx(mode, idx) {
  return mode === 'oneWay' ? idx === 0 : mode === 'hedge' ? idx === 1 || idx === 2 : [0, 1, 2].includes(idx);
}

function readPositions(rows, mode, ownerAgentId, expectedSymbol, observedAt) {
  if (!Array.isArray(rows)) throw new BybitBrokerError('Incomplete Bybit positions');
  const seen = new Set();
  return rows.flatMap((row) => {
    const { symbol, positionIdx, size, side, markPrice, positionValue, positionStatus,
      avgPrice, unrealisedPnl, leverage, openTime } = row ?? {};
    if (!valid(symbol, SYMBOL) || (expectedSymbol && symbol !== expectedSymbol) ||
        !hasPositionIdx(mode, positionIdx) || !valid(size, decimal)) {
      throw new BybitBrokerError('Unsupported Bybit position or position mode');
    }
    const key = symbol + ':' + positionIdx;
    if (seen.has(key)) throw new BybitBrokerError('Duplicate Bybit position');
    seen.add(key);
    if (!positive(size)) return [];
    if (!['Buy', 'Sell'].includes(side) || (positionIdx === 1 && side !== 'Buy') ||
        (positionIdx === 2 && side !== 'Sell') || !positive(markPrice) ||
        (positionStatus && positionStatus !== 'Normal')) {
      throw new BybitBrokerError('Invalid or non-normal Bybit position');
    }
    const markNotional = Number(size) * Number(markPrice);
    const notionalUsdt = Math.max(markNotional, positive(positionValue) ? Number(positionValue) : 0);
    if (!Number.isFinite(notionalUsdt) || notionalUsdt > Number.MAX_SAFE_INTEGER) {
      throw new BybitBrokerError('Unsupported Bybit position value');
    }
    return [{ ...(ownerAgentId && { ownerAgentId }), symbol, positionIdx, side, size, notionalUsdt,
      markPrice, ...(positive(avgPrice) && { entryPrice: avgPrice }), ...(positive(leverage) && { leverage }),
      ...(valid(unrealisedPnl, signedDecimal) && Number.isFinite(Number(unrealisedPnl)) && { unrealizedPnlUsdt: unrealisedPnl }),
      // Bybit openTime is the current position's integer epoch ms. Its default 0 and the legacy
      // createdTime/updatedTime are not evidence of when the current position was opened.
      ...(Number.isSafeInteger(openTime) && openTime >= 1_000_000_000_000 && openTime <= observedAt && { openedAtMs: openTime }),
    }];
  });
}

function readOrders(rows, mode, isOwn, agentId, expectedSymbol) {
  if (!Array.isArray(rows)) throw new BybitBrokerError('Incomplete Bybit orders');
  const seen = new Set();
  return rows.map((row) => {
    const { symbol, positionIdx, side, reduceOnly, orderId, orderLinkId, orderStatus, leavesValue } = row ?? {};
    if (!valid(symbol, SYMBOL) || (expectedSymbol && expectedSymbol !== symbol) ||
        !hasPositionIdx(mode, positionIdx) || typeof reduceOnly !== 'boolean' ||
        !['Buy', 'Sell'].includes(side) || !valid(orderId, ID) || !openStatuses.has(orderStatus) || seen.has(orderId) ||
        (orderLinkId !== undefined && orderLinkId !== '' && !valid(orderLinkId, LINK)) ||
        (!reduceOnly && (!positive(leavesValue) || Number(leavesValue) > Number.MAX_SAFE_INTEGER))) {
      throw new BybitBrokerError('Invalid or incomplete Bybit order');
    }
    seen.add(orderId);
    return {
      symbol, positionIdx, side, reduceOnly, orderId,
      ...(valid(orderLinkId, LINK) && { orderLinkId }),
      ...(isOwn(orderLinkId) && { ownerAgentId: agentId }),
      open: true,
      intent: reduceOnly ? 'exit' : 'entry',
      ...(reduceOnly ? {} : { remainingNotionalUsdt: leavesValue }),
      orderStatus,
    };
  });
}

function orderOutcome(row, record) {
  if (!row || row.symbol !== record.symbol || !valid(row.orderId, ID) ||
      (record.orderLinkId && row.orderLinkId !== record.orderLinkId) ||
      (record.orderId && row.orderId !== record.orderId) ||
      (record.kind === 'cancel' && (row.reduceOnly !== false ||
        (record.body?.positionIdx !== undefined && row.positionIdx !== record.body.positionIdx))) ||
      (record.kind === 'create' && (!record.body || row.positionIdx !== record.body.positionIdx ||
        row.side !== record.body.side || row.reduceOnly !== record.body.reduceOnly ||
        !sameDecimal(row.qty, record.body.qty) || !sameDecimal(row.price, record.body.price)))) return;
  const filled = row.cumExecQty;
  if (!valid(filled, decimal) || (record.kind === 'create' && decimalUnits(filled) > decimalUnits(record.body.qty))) return;
  const details = {
    orderId: row.orderId,
    ...(valid(row.orderLinkId, LINK) && { orderLinkId: row.orderLinkId }),
    filledQuantity: filled,
    ...(positive(filled) && positive(row.avgPrice) && { averageFillPrice: row.avgPrice }),
    ...(valid(row.updatedTime, /^\d{10,16}$/) && Number.isSafeInteger(Number(row.updatedTime)) && { updatedAt: Number(row.updatedTime) }),
  };
  if (Object.hasOwn(terminalStatuses, row.orderStatus)) {
    const status = terminalStatuses[row.orderStatus];
    if ((status === 'filled' && (!positive(filled) ||
      (record.kind === 'create' && !sameDecimal(filled, record.body.qty)))) ||
      (status === 'rejected' && positive(filled))) return;
    const rejectLabel = status === 'rejected' && bybitOrderReasons.get(row.rejectReason);
    return { ...details, status, terminal: true,
      ...(rejectLabel && { explanation: `Bybit подтвердил отклонение заявки. ${row.rejectReason} — ${rejectLabel}.` }) };
  }
  if (openStatuses.has(row.orderStatus)) return { ...details, status: positive(filled) ? 'partial' : 'accepted', terminal: false };
}

const createRef = (link) => 'c-' + link;
const resultsFor = (snapshot, scope) => ({
  orders: snapshot.orders.filter((item) => !scope || sameScope(item, scope))
    .slice(0, maxOperationRows).map(({ symbol, orderId, orderLinkId, orderStatus }) => ({
      symbol, orderId, ...(orderLinkId && { orderLinkId }), status: orderStatus,
    })),
  positions: snapshot.positions.filter((item) => !scope || sameScope(item, scope))
    .slice(0, maxOperationRows).map(({ symbol, positionIdx, size }) => ({ symbol, positionIdx, size })),
});
const insufficient = () => ({ status: 'uncertain', reason: 'Bybit account or order outcome needs reconciliation' });

/** One explicitly exclusive UTA 2.0 account, used by one runtime process. */
export async function createBybitBroker({
  environment, agentId, stateDirectory, accountUid, exclusive, requireSubaccount = false, positionMode, slippageBps = 50,
  apiKey, apiSecret, client, fetchImpl, confirmConnection, now = Date.now, monotonic = () => performance.now(),
} = {}) {
  if (!['testnet', 'mainnet'].includes(environment) || !valid(agentId, UUID) ||
      typeof stateDirectory !== 'string' || !isAbsolute(stateDirectory) || !valid(accountUid, UID) ||
      (confirmConnection !== undefined && typeof confirmConnection !== 'function') ||
      exclusive !== true || typeof requireSubaccount !== 'boolean' ||
      (positionMode !== undefined && !['oneWay', 'hedge'].includes(positionMode)) ||
      !validSlippageBps(slippageBps)) {
    throw new BybitBrokerError('Invalid Bybit account or broker configuration');
  }
  const api = client ?? createBybitV5({ environment, apiKey, apiSecret, fetchImpl, now });
  const ledger = await openBrokerLedger({ stateDirectory, identity: [environment, accountUid, agentId].join(':') });
  const prefix = 'cz' + sha(agentId).slice(0, 10);
  const ownLink = (link) => valid(link, LINK) && link.startsWith(prefix) && ledger.has(createRef(link));
  let work = Promise.resolve();
  let closed = false;
  const pendingTiming = new Map();
  const executionTimingReads = new Set();
  let executionSettings = { accountSnapshotMaxAgeMs: defaultMaxAgeMs, orderbookMaxAgeMs: defaultMaxAgeMs,
    marketSlippageBps: slippageBps };

  function setExecutionSettings(settings) {
    const { accountSnapshotMaxAgeMs, orderbookMaxAgeMs, marketSlippageBps } = settings ?? {};
    if (!validMaxAgeMs(accountSnapshotMaxAgeMs) || !validMaxAgeMs(orderbookMaxAgeMs) || !validSlippageBps(marketSlippageBps))
      throw new BybitBrokerError('Invalid Bybit execution settings');
    executionSettings = { accountSnapshotMaxAgeMs, orderbookMaxAgeMs, marketSlippageBps };
  }

  function enqueue(use) {
    if (closed) return Promise.reject(new BybitBrokerError('Bybit broker is closed'));
    const next = work.then(use);
    work = next.catch(() => undefined);
    return next;
  }

  async function verifyAccount() {
    const [key, account] = await Promise.all([api.getKeyInfo(), api.getAccountInfo()]);
    const permissions = key?.permissions?.ContractTrade;
    if (uidOf(key) !== accountUid || (requireSubaccount && (key?.isMaster !== false || !valid(key?.parentUid, UID) ||
        key.parentUid === accountUid)) || key.readOnly !== 0 || !Array.isArray(permissions) ||
        !permissions.includes('Order') || !permissions.includes('Position')) {
      throw new BybitBrokerError('Bybit key must belong to the expected account and allow contract orders and positions');
    }
    if (![5, 6].includes(account?.unifiedMarginStatus) ||
        !['REGULAR_MARGIN', 'ISOLATED_MARGIN'].includes(account.marginMode) || account.isMasterTrader === true) {
      throw new BybitBrokerError('Bybit broker requires a UTA 2.0 account in cross or isolated margin mode');
    }
  }

  async function lookup(record) {
    try {
      return orderOutcome(await api.getOrder({
        symbol: record.symbol,
        ...(record.orderId && { orderId: record.orderId }),
        ...(record.orderLinkId && { orderLinkId: record.orderLinkId }),
      }), record);
    } catch { return undefined; }
  }

  async function reconcilePending() {
    for (const record of ledger.pending()) {
      const outcome = await lookup(record);
      if (outcome?.terminal) await completeOutcome(record, outcome);
    }
    return ledger.pending().length === 0;
  }

  function recordExecutionTiming(record, outcome) {
    const onTiming = pendingTiming.get(record.ref);
    pendingTiming.delete(record.ref);
    if (!onTiming || !positive(outcome.filledQuantity)) return;
    const { orderId } = outcome;
    const { symbol, orderLinkId } = record;
    const task = Promise.resolve().then(async () => {
      let times;
      try {
        const query = { symbol, orderId, orderLinkId };
        times = exactExecutionTimes(await api.getOrderExecutions(query), outcome.filledQuantity);
        if (!times) {
          // Execution history can lag the terminal order read briefly.
          await sleep(250);
          times = exactExecutionTimes(await api.getOrderExecutions(query), outcome.filledQuantity);
        }
      } catch { /* Exact execution time is unavailable. The verified order outcome still stands. */ }
      tradeTiming(onTiming, { stage: 'execution', orderId, orderLinkId, ...(times ?? { atMs: null }) });
    });
    executionTimingReads.add(task);
    void task.then(() => executionTimingReads.delete(task));
  }

  async function completeOutcome(record, outcome) {
    const { body, preparedAt } = record;
    if (record.kind === 'create') recordExecutionTiming(record, outcome);
    if (record.kind !== 'create' || !body || !Number.isSafeInteger(preparedAt)) return ledger.complete(record.ref);
    if (body.reduceOnly) {
      const positionClosed = outcome.status === 'filled' && sameDecimal(outcome.filledQuantity, body.qty);
      return positionClosed ? ledger.complete(record.ref, null) : ledger.complete(record.ref);
    }
    const updatedAt = outcome.updatedAt;
    if (!positive(outcome.filledQuantity)) return ledger.complete(record.ref);
    if ((!entrySetups.has(record.entrySetup) && record.entryPriceDeltaPct === undefined) ||
        preparedAt < 1_000_000_000_000 || !Number.isSafeInteger(updatedAt) || updatedAt < preparedAt || updatedAt > now()) {
      return ledger.complete(record.ref, null);
    }
    // This metadata can label an entry whose exchange opening time falls within the confirmed order's lifetime.
    // It does not determine ownership or replace an unavailable exchange timestamp.
    return ledger.complete(record.ref, { symbol: record.symbol, positionIdx: body.positionIdx, side: body.side,
      size: outcome.filledQuantity, openedAfterMs: preparedAt, openedBeforeMs: updatedAt });
  }

  function accountAgeIssue(startedAt, label = 'Сверка счёта Bybit') {
    return ageIssue(label, monotonic() - startedAt, executionSettings.accountSnapshotMaxAgeMs);
  }

  async function requireCurrentConnection() {
    if (!confirmConnection) return;
    let active;
    try { active = await confirmConnection(); } catch { /* Do not leak authentication errors from the host. */ }
    if (active !== true) throw new BybitBrokerError('Cozy Bybit connection is no longer authorized');
    return monotonic();
  }

  function quoteAgeIssue(ticker) {
    const age = Number.isSafeInteger(ticker?.serverTime) && ticker.serverTime > 0 ? now() - ticker.serverTime : NaN;
    return ageIssue('Стакан Bybit', age, executionSettings.orderbookMaxAgeMs, { allowFuture: true });
  }

  function scopeMatches(exact, snapshot, scope, mode) {
    const current = readPositions(exact, mode, undefined, scope.symbol, now());
    const previous = snapshot.positions.filter(({ symbol }) => symbol === scope.symbol);
    return exact.some((row) => row.positionIdx === scope.positionIdx) && current.length === previous.length &&
      current.every((row) => previous.some((item) =>
        sameScope(row, item) && row.side === item.side && sameDecimal(row.size, item.size) &&
        (scope.profitExit === undefined || !sameScope(row, scope) || sameDecimal(row.entryPrice, item.entryPrice)) &&
        (row.openedAtMs === undefined || item.openedAtMs === undefined || row.openedAtMs === item.openedAtMs)));
  }

  async function resolveScope({ config, symbol, direction, onRejection } = {}) {
    function reject(detail) {
      try { void Promise.resolve(onRejection?.(detail)).catch(() => undefined); }
      catch { /* Diagnostics cannot affect the scope check. */ }
      return undefined;
    }
    if (config?.environment !== environment || !valid(symbol, SYMBOL) || !['long', 'short'].includes(direction))
      return reject('Тикер, сторона или среда не прошли проверку брокера.');
    const startedAt = monotonic();
    let failedStep = 'Не удалось подтвердить, что Bybit отвечает за привязанный счёт.';
    try {
      // This is mode evidence only. Do not fetch order state, consult/reconcile the ledger or authorize any trade.
      await verifyAccount();
      failedStep = 'Не удалось прочитать состояние позиции по этому тикеру на Bybit.';
      const positions = await api.getPositions({ symbol });
      if (!Array.isArray(positions) || !positions.length || positions.length > 2)
        return reject('Bybit не вернул данные о режиме позиции по этому тикеру.');
      const expired = accountAgeIssue(startedAt, 'Сверка режима позиции Bybit');
      if (expired) return reject(expired);
      const mode = positions.some((row) => row?.positionIdx === 0) ? 'oneWay' : 'hedge';
      if (positionMode !== undefined && positionMode !== mode)
        return reject('Режим позиции на Bybit не совпадает с режимом, ожидаемым брокером.');
      // The exact-symbol V5 collector verifies pagination. These checks reject foreign or duplicate rows,
      // malformed active positions and mixed position modes even for an injected implementation.
      failedStep = 'Данные Bybit о режиме и сторонах позиции по тикеру не прошли проверку.';
      readPositions(positions, mode, undefined, symbol);
      const positionIdx = mode === 'oneWay' ? 0 : direction === 'long' ? 1 : 2;
      if (!positions.some((row) => row.positionIdx === positionIdx))
        return reject('Ответ Bybit не подтверждает слот позиции для нужной стороны.');
      return { symbol, positionIdx };
    } catch (error) {
      const detail = safeRequestDiagnostic(error);
      return reject(detail ? `${failedStep} ${detail}` : failedStep);
    }
  }

  async function readAccount(config) {
    const startedAt = monotonic();
    const empty = { environment, exclusive, ready: false, positions: [], orders: [] };
    if (config?.environment !== environment) return { snapshot: empty, startedAt };
    let failedStep = 'Не удалось подтвердить привязанный счёт и торговые права на Bybit.';
    try {
      await verifyAccount();
      failedStep = 'Не удалось сверить предыдущие заявки.';
      const resolved = await reconcilePending();
      failedStep = 'Не удалось прочитать или проверить позиции и открытые заявки Bybit.';
      const [positions, orders] = await Promise.all([api.getPositions(), api.getOpenOrders()]);
      const observedAt = now();
      const checkedPositions = readPositions(positions, positionMode, agentId, undefined, observedAt);
      for (const current of checkedPositions) {
        const entry = ledger.getPosition(current.symbol, current.positionIdx);
        if (!entry || current.side !== entry.side || !Number.isSafeInteger(current.openedAtMs) ||
            !valid(entry.size, decimal) || decimalUnits(current.size) > decimalUnits(entry.size)) continue;
        const entryStarts = entry.openedAfterMs ?? entry.openedAtMs;
        const entryEnds = entry.openedBeforeMs ?? entry.openedAtMs;
        if (current.openedAtMs >= entryStarts && current.openedAtMs <= entryEnds) {
          if (entry.entrySetup !== undefined) current.entrySetup = entry.entrySetup;
          if (entry.entryPriceDeltaPct !== undefined) current.entryPriceDeltaPct = entry.entryPriceDeltaPct;
        }
      }
      const checkedOrders = readOrders(orders, positionMode, ownLink, agentId);
      const expired = accountAgeIssue(startedAt);
      const unreadyReason = resolved ? expired : 'Итог предыдущей заявки ещё не подтверждён.';
      return { snapshot: { ...empty, positions: checkedPositions, orders: checkedOrders, ready: !unreadyReason },
        startedAt, unreadyReason, stale: Boolean(expired && unreadyReason === expired) };
    } catch (error) {
      return { snapshot: empty, startedAt, unreadyReason: [failedStep, safeRequestDiagnostic(error)].filter(Boolean).join(' ') };
    }
  }

  async function place({ intent, config, decisionId, authorize, report, onTiming }) {
    if (typeof report !== 'function') throw new BybitBrokerError('Bybit order reporting callback is required');
    const rejectBeforeSend = (detail, error) => report({ status: 'rejected',
      explanation: ['Cozy не отправил заявку.', detail, safeRequestDiagnostic(error)].filter(Boolean).join(' ') });
    if (!valid(decisionId, UUID) || typeof authorize !== 'function' ||
        config?.mode !== 'trade' || config.environment !== environment || !valid(intent?.symbol, SYMBOL) ||
        !hasPositionIdx(positionMode, intent.positionIdx) || !['open', 'close'].includes(intent.action)) {
      await rejectBeforeSend('Неверные параметры решения, тикера, слота позиции или торговой среды.');
      return;
    }
    const entryPriceDeltaPct = intent.action === 'open' ? intent.entryPriceDeltaPct : undefined;
    if (entryPriceDeltaPct !== undefined && !isEntryPriceDeltaPct(entryPriceDeltaPct)) {
      await rejectBeforeSend('Исходное отклонение цены для входа не прошло проверку.');
      return;
    }
    const orderLinkId = prefix + sha(decisionId).slice(0, 24);
    const ref = createRef(orderLinkId);
    if (ledger.has(ref)) return;
    const profitExit = intent.action === 'close' && intent.profitExit !== undefined;
    // Independent reads do not need to hold up each other. Check the exact
    // scope only once, after Cozy confirms the binding, and obtain the book
    // after that check so its quote is not consumed by other network reads.
    const [initial, connection, parameters, fee] = await Promise.allSettled([
      readAccount(config), requireCurrentConnection(), Promise.resolve().then(() => api.getInstrument(intent.symbol)),
      profitExit ? Promise.resolve().then(() => api.getTakerFeeRate(intent.symbol)) : undefined,
    ]);
    if (connection.status === 'rejected') {
      await rejectBeforeSend('Не удалось подтвердить, что подключение Bybit ещё разрешено в Cozy.');
      return;
    }
    if (initial.status === 'rejected') {
      await rejectBeforeSend('Не удалось сверить счёт Bybit.', initial.reason);
      return;
    }
    if (parameters.status === 'rejected') {
      await rejectBeforeSend('Не удалось прочитать параметры инструмента Bybit.', parameters.reason);
      return;
    }
    if (fee.status === 'rejected') {
      await rejectBeforeSend('Не удалось подтвердить ставку комиссии Bybit для прибыльного выхода.', fee.reason);
      return;
    }

    // A slow independent dependency can consume a previously good account
    // snapshot. Refresh once before staging a payload. Never retry a write.
    let account = initial.value;
    if (account.stale || (account.snapshot.ready && accountAgeIssue(account.startedAt))) account = await readAccount(config);
    const { snapshot, startedAt, unreadyReason } = account;
    const confirmedAt = connection.value;
    const connectionAgeIssue = () => confirmedAt === undefined ? undefined :
      accountAgeIssue(confirmedAt, 'Подтверждение подключения Cozy');
    let preflightStep = unreadyReason ?? connectionAgeIssue();
    if (!snapshot.ready || preflightStep) {
      await rejectBeforeSend(preflightStep ?? 'Не удалось сверить счёт Bybit.');
      return;
    }

    const instrument = parameters.value;
    const effectiveMode = intent.positionIdx === 0 ? 'oneWay' : 'hedge';
    const position = profitExit ? snapshot.positions.find((row) => sameScope(row, intent)) : undefined;
    const quoteOptions = profitExit ? { depth: profitExitBookDepth } : undefined;
    let body, entryNotionalUsdt, ticker, plannedSlippageBps, profitExitQuote;
    try {
      preflightStep = 'Не удалось сверить позицию или активные заявки Bybit перед отправкой.';
      const [positions, orders] = await Promise.all([
        api.getPositions({ symbol: intent.symbol }), api.getOpenOrders({ symbol: intent.symbol }),
      ]);
      const currentOrders = readOrders(orders, effectiveMode, ownLink, agentId, intent.symbol);
      // The exchange can keep existing reduce-only protection while the agent reduces the same position.
      // Working entries still conflict with a close because they can increase or recreate exposure.
      if (!scopeMatches(positions, snapshot, intent, effectiveMode) ||
          currentOrders.some((order) => sameScope(order, intent) &&
            (!order.reduceOnly || (intent.action === 'open' && order.ownerAgentId !== agentId)))) {
        preflightStep = 'Позиция или активные заявки Bybit изменились во время подготовки заявки или не прошли сверку.';
        throw new BybitBrokerError('Bybit position or working orders changed before dispatch');
      }
      snapshot.orders = [...snapshot.orders.filter((order) => order.symbol !== intent.symbol), ...currentOrders];
      if (intent.action === 'open' && snapshot.positions.some((item) => sameScope(item, intent))) {
        preflightStep = 'В этом слоте уже есть позиция.';
        throw new BybitBrokerError('Bybit position slot is not flat');
      }

      preflightStep = 'Не удалось прочитать котировку стакана Bybit.';
      ticker = await api.getBestQuote(intent.symbol, quoteOptions);
      if (quoteAgeIssue(ticker) && !accountAgeIssue(startedAt) && !connectionAgeIssue()) {
        preflightStep = 'Не удалось обновить устаревшую котировку стакана Bybit.';
        ticker = await api.getBestQuote(intent.symbol, quoteOptions);
      }
      const expired = accountAgeIssue(startedAt) ?? connectionAgeIssue() ?? quoteAgeIssue(ticker);
      if (expired) {
        preflightStep = expired;
        throw new BybitBrokerError('Bybit preflight data expired before staging');
      }
      tradeTiming(onTiming, { stage: 'orderbook', atMs: ticker.serverTime, orderLinkId });
      plannedSlippageBps = executionSettings.marketSlippageBps;
      preflightStep = 'Не удалось подготовить параметры заявки.';
      ({ body, entryNotionalUsdt, profitExitQuote } = planOrderWithRisk({ intent, config, account: snapshot, instrument, ticker,
        positionMode: effectiveMode, slippageBps: plannedSlippageBps, orderLinkId, agentId, takerFeeRate: fee.value }));
    } catch (error) {
      await rejectBeforeSend(safeOrderPolicyDiagnostic(error, intent, instrument, ticker, position) ?? preflightStep, error);
      return;
    }

    function reportOrder(event, outcome) {
      if (!profitExitQuote) return report(event);
      const detail = profitExitDiagnostic(profitExitQuote, { position, outcome });
      return report({ ...event, explanation: [event.explanation, detail].filter(Boolean).join(' ') });
    }

    const record = { ref, kind: 'create', symbol: intent.symbol, orderLinkId, decisionId, body, preparedAt: ticker.serverTime,
      ...(intent.action === 'open' && entrySetups.has(intent.entrySetup) && { entrySetup: intent.entrySetup }),
      ...(entryPriceDeltaPct !== undefined && { entryPriceDeltaPct }) };
    if (!(await ledger.put(record))) return;
    let sent = false;
    let acknowledgement, sendDiagnostic;
    let dispatchStep = 'Транспорт не подтвердил выполнение последней проверки перед отправкой.';
    try {
      acknowledgement = await api.placeOrder(body, () => {
        const expired = closed ? 'Брокер остановился до отправки.' :
          accountAgeIssue(startedAt) ?? connectionAgeIssue() ?? quoteAgeIssue(ticker);
        const updatedSlippage = plannedSlippageBps === executionSettings.marketSlippageBps ? undefined :
          'Допуск проскальзывания изменился, пока заявка готовилась.';
        if (expired || updatedSlippage) {
          dispatchStep = expired ?? updatedSlippage;
          throw new BybitBrokerError('Bybit order failed its final checks before dispatch');
        }
        dispatchStep = 'Cozy не подтвердил окончательный допуск к операции.';
        if (intent.action === 'open') requireAuthorization(authorize, snapshot, { entryNotionalUsdt });
        else requireAuthorization(authorize, snapshot);
        if (typeof onTiming === 'function') {
          pendingTiming.set(ref, onTiming);
          tradeTiming(onTiming, { stage: 'submission', atMs: now(), orderLinkId });
        }
        sent = true;
      });
      if (!sent) throw new BybitBrokerError('Bybit transport did not run final authorization');
    } catch (error) {
      if (!sent) {
        await ledger.complete(ref);
        if (error instanceof BybitBrokerError) {
          const detail = profitExitQuote && profitExitDiagnostic(profitExitQuote, { position });
          await rejectBeforeSend([dispatchStep, detail].filter(Boolean).join(' '));
          return;
        }
        throw error;
      }
      if (error?.definitive === true) {
        await ledger.complete(ref);
        pendingTiming.delete(ref);
        await reportOrder({ status: 'rejected', orderLinkId,
          explanation: ['Bybit отклонил запрос на выставление заявки.', safeRequestDiagnostic(error)].filter(Boolean).join(' ') });
        return;
      }
      sendDiagnostic = safeRequestDiagnostic(error);
    }
    const accepted = valid(acknowledgement?.orderId, ID) && acknowledgement?.orderLinkId === orderLinkId;
    if (accepted) {
      await ledger.noteOrderId(ref, acknowledgement.orderId);
      await reportOrder({ status: 'accepted', orderId: acknowledgement.orderId, orderLinkId });
    }
    const final = await lookup(accepted ? { ...record, orderId: acknowledgement.orderId } : record);
    if (final?.terminal) await completeOutcome(record, final);
    if (final && (!accepted || final.status !== 'accepted')) {
      await reportOrder({
        status: final.status === 'cancelled' && positive(final.filledQuantity) ? 'partial' : final.status,
        orderId: final.orderId, orderLinkId,
        ...(final.status === 'rejected' && { explanation: final.explanation ?? 'Bybit подтвердил отклонение заявки. Причина в ответе не распознана.' }),
      }, final);
    } else if (!final && !accepted) await reportOrder({ status: 'uncertain', orderLinkId,
      explanation: [sendDiagnostic ?? 'Bybit не подтвердил приём заявки.',
        'Сверка по исходному ID не подтвердила итог. Заявку повторно не отправляем.'].join(' ') });
  }

  async function cancel({ order, operationId, config, authorize }) {
    if (config?.mode !== 'trade' || config.environment !== environment || !valid(operationId, UUID) ||
        typeof authorize !== 'function' || order?.ownerAgentId !== agentId || order?.intent !== 'entry' ||
        order.reduceOnly !== false || order.open !== true || !valid(order.symbol, SYMBOL) ||
        !ownLink(order.orderLinkId) || !valid(order.orderId, ID)) return { status: 'uncertain' };
    const { snapshot, startedAt } = await readAccount(config);
    if (!snapshot.ready) return { status: 'uncertain' };
    const record = {
      ref: 'x-' + sha(operationId + ':' + order.orderId).slice(0, 32),
      kind: 'cancel', symbol: order.symbol, operationId, orderLinkId: order.orderLinkId, orderId: order.orderId,
      body: { positionIdx: order.positionIdx },
    };
    const normalize = (outcome) => outcome?.terminal && ['cancelled', 'filled'].includes(outcome.status)
      ? { status: outcome.status, filledQuantity: outcome.filledQuantity }
      : { status: 'uncertain' };
    const existing = await lookup(record);
    if (existing?.terminal || ledger.has(record.ref)) return normalize(existing);

    const working = snapshot.orders.find((item) => item.orderId === order.orderId &&
      sameScope(item, order) && item.orderLinkId === order.orderLinkId && item.reduceOnly === false &&
      item.ownerAgentId === agentId);
    if (!working || !existing || accountAgeIssue(startedAt)) return { status: 'uncertain' };
    if (!(await ledger.put(record))) return { status: 'uncertain' };
    let sent = false;
    try {
      await requireCurrentConnection();
      await api.cancelOrder({ category: 'linear', symbol: order.symbol, orderId: order.orderId }, () => {
        if (closed || accountAgeIssue(startedAt)) throw new BybitBrokerError('Bybit order snapshot expired before cancellation');
        requireAuthorization(authorize);
        sent = true;
      });
      if (!sent) throw new BybitBrokerError('Bybit transport did not run final authorization');
    } catch (error) {
      if (!sent || error?.definitive === true) await ledger.complete(record.ref);
      if (!sent) return { status: 'uncertain' };
    }
    const after = await lookup(record);
    if (after?.terminal) await ledger.complete(record.ref);
    return normalize(after);
  }

  async function summarize(operation, config, authorize) {
    const { snapshot } = await readAccount(config);
    if (!snapshot.ready) return insufficient();
    const scope = operation.scope;
    if (operation.type !== 'stop' && (!valid(scope?.symbol, SYMBOL) || !hasPositionIdx(positionMode, scope.positionIdx))) {
      return { status: 'failed', reason: 'Invalid Bybit position scope' };
    }
    const results = resultsFor(snapshot, operation.type === 'stop' ? undefined : scope);
    if (operation.type === 'handback' && (results.positions.length || results.orders.length)) {
      return { status: 'failed', reason: 'Handback requires a flat scope without working orders', ...results };
    }
    if (authorize) requireAuthorization(authorize);
    return { status: 'completed', ...results };
  }

  return {
    environment,
    setExecutionSettings,
    verifyAccount: () => enqueue(verifyAccount),
    snapshot: ({ config }) => enqueue(async () => (await readAccount(config)).snapshot),
    resolveScope: (request) => enqueue(() => resolveScope(request)),
    submit: (request) => enqueue(() => place(request)),
    cancelEntry: (request) => enqueue(() => cancel(request)),
    stop: ({ config, authorize }) => enqueue(() => summarize({ type: 'stop' }, config, authorize)),
    takeover: ({ scope, config, authorize }) => enqueue(() => summarize({ type: 'takeover', scope }, config, authorize)),
    handback: ({ scope, config, authorize }) => enqueue(() => summarize({ type: 'handback', scope }, config, authorize)),
    reconcileOperation: ({ operation, config, previousResult }) => enqueue(async () => {
      if (['stop', 'takeover', 'handback'].includes(operation?.type)) return summarize(operation, config);
      if (operation?.type !== 'cancelEntries' || config?.environment !== environment || !valid(operation.id, UUID)) {
        return insufficient();
      }
      await verifyAccount();
      const references = new Map(ledger.pending().filter((record) => record.kind === 'cancel' && record.operationId === operation.id)
        .map((record) => [record.orderId, record]));
      const reportedOrders = previousResult?.orders ?? [];
      if (!Array.isArray(reportedOrders) || reportedOrders.some((order) =>
        !valid(order?.symbol, SYMBOL) || !valid(order.orderId, ID) || !ownLink(order.orderLinkId))) return insufficient();
      for (const order of reportedOrders) {
        if (!references.has(order.orderId)) {
          references.set(order.orderId, { kind: 'cancel', symbol: order.symbol, orderId: order.orderId, orderLinkId: order.orderLinkId });
        }
      }
      if (references.size > maxOperationRows) return insufficient();
      const orders = [];
      for (const record of references.values()) {
        const outcome = await lookup(record);
        if (!outcome?.terminal || !['cancelled', 'filled'].includes(outcome.status)) return insufficient();
        if (record.ref) await ledger.complete(record.ref);
        orders.push({
          symbol: record.symbol, orderId: record.orderId, orderLinkId: record.orderLinkId,
          status: outcome.status, filledQuantity: outcome.filledQuantity,
        });
      }
      // After a crash the per-order journal may represent just the first
      // cancellation in the owner's batch. Confirm there is no remaining
      // owned entry before claiming the entire operation completed.
      const { snapshot } = await readAccount(config);
      if (!snapshot.ready || snapshot.orders.some((order) => order.intent === 'entry' && order.ownerAgentId === agentId)) {
        return insufficient();
      }
      return { status: 'completed', orders };
    }),
    async close() {
      closed = true;
      await work;
      await Promise.all(executionTimingReads);
      await ledger.close?.();
    },
  };
}
