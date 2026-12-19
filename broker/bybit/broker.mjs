import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BybitRequestError, createBybitV5 } from './v5-client.mjs';
import { isEntryPriceDeltaPct, openBrokerLedger } from './ledger.mjs';
import { canIncrease, readScaleIn } from '../../agent-runtime/scale-in.mjs';
import { insideCountertrendStop } from '../../agent-runtime/decisions/countertrend-exit.mjs';
import { createScaleInState } from './scale-in-state.mjs';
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
const restingTimeInForce = new Set(['PostOnly', 'GTC']);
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

const decimalScale = 10n ** 18n;
function fromDecimalUnits(value) {
  return canonicalDecimal(`${value / decimalScale}.${String(value % decimalScale).padStart(18, '0')}`);
}

const isResting = (body) => body?.orderType === 'Limit' && restingTimeInForce.has(body.timeInForce);

function termsMatch(row, body) {
  // Bybit can shrink a resting reduce-only order when the position gets smaller.
  const quantityMatches = isResting(body) && body.reduceOnly
    ? positive(row.qty) && decimalUnits(row.qty) <= decimalUnits(body.qty) : sameDecimal(row.qty, body.qty);
  return sameScope(row, body) && row.side === body.side && row.reduceOnly === body.reduceOnly &&
    quantityMatches && sameDecimal(row.price, body.price) &&
    (!isResting(body) || (row.orderType === body.orderType && row.timeInForce === body.timeInForce));
}

function exactStrategyTerms(row, record) {
  return record.kind !== 'create' || !isResting(record.body) || (sameDecimal(row.qty, record.body.qty) &&
    [row.triggerPrice, row.takeProfit, row.stopLoss].every((level) => level === undefined || level === '' || sameDecimal(level, '0')));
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
  ['action', 'Тип заявки не поддерживает запрошенное действие.'],
  ['limitOrder', 'Параметры лимитной заявки не прошли проверку.'],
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
  ['exchangeMinimum', 'Запрошенная сумма заявки ниже минимума Bybit.'],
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
  const label = (intent.limitOrder !== undefined && error.code === 'price' && 'Цена заявки не соответствует биржевому шагу или диапазону.') ||
    (error.code === 'notional' && notionalConstraintLabels.get(error.constraint)) || orderPolicyLabels.get(error.code);
  if (intent.action !== 'open' || !['quantity', 'notional'].includes(error.code)) return label;
  const limits = instrument?.lotSizeFilter;
  const budget = typeof intent.notionalUsdt === 'number' ? String(intent.notionalUsdt) : intent.notionalUsdt;
  return [label, intent.limitOrder?.quantity === undefined && valid(budget, decimal) && `Запрошено ${budget} USDT.`,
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

function readOrders(rows, mode, isOwn, agentId, expectedSymbol, working, positions = []) {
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
    const record = working?.get(orderLinkId);
    const outcome = record && orderOutcome(row, record);
    if (record && (!outcome || outcome.terminal)) throw new BybitBrokerError('Resting Bybit order does not match the journal');
    let exposure = 0n;
    if (!reduceOnly && outcome) {
      const position = positions.find((item) => sameScope(item, row) && item.side === side);
      const unaccounted = positive(outcome.filledQuantity) &&
        (!position || decimalUnits(position.size) < decimalUnits(outcome.filledQuantity));
      const quantity = decimalUnits(unaccounted ? row.qty : row.leavesQty);
      const limitExposure = (decimalUnits(row.price) * quantity + decimalScale - 1n) / decimalScale;
      const initialQty = decimalUnits(record.body.qty);
      const approvedExposure = valid(record.entryNotionalUsdt, decimal)
        ? (decimalUnits(record.entryNotionalUsdt) * quantity + initialQty - 1n) / initialQty : 0n;
      exposure = limitExposure > approvedExposure ? limitExposure : approvedExposure;
    }
    const remaining = !reduceOnly && decimalUnits(leavesValue) > exposure ? decimalUnits(leavesValue) : exposure;
    return {
      symbol, positionIdx, side, reduceOnly, orderId,
      ...(valid(orderLinkId, LINK) && { orderLinkId }),
      ...(isOwn(orderLinkId) && { ownerAgentId: agentId }),
      open: true,
      intent: reduceOnly ? 'exit' : 'entry',
      ...(reduceOnly ? {} : { remainingNotionalUsdt: outcome ? fromDecimalUnits(remaining) : leavesValue }),
      ...(outcome && { decisionId: record.decisionId, price: canonicalDecimal(row.price), timeInForce: row.timeInForce,
        ...(record.revision !== undefined && { revision: record.revision }),
        quantity: canonicalDecimal(row.qty), remainingQuantity: canonicalDecimal(row.leavesQty), filledQuantity: outcome.filledQuantity }),
      orderStatus,
    };
  });
}

function orderOutcome(row, record) {
  if (!row || row.symbol !== record.symbol || !valid(row.orderId, ID) ||
      (record.orderLinkId && row.orderLinkId !== record.orderLinkId) ||
      (record.orderId && row.orderId !== record.orderId) ||
      (record.kind === 'cancel' && (row.reduceOnly !== (record.body?.reduceOnly ?? false) ||
        (record.body?.positionIdx !== undefined && row.positionIdx !== record.body.positionIdx))) ||
      ((record.kind === 'create' || isResting(record.body)) && (!record.body || !termsMatch(row, { symbol: record.symbol, ...record.body })))) return;
  const filled = row.cumExecQty;
  const exactQty = record.kind === 'create' || isResting(record.body);
  if (!valid(filled, decimal) || (exactQty && decimalUnits(filled) > decimalUnits(row.qty)) ||
      (record.orderEvent && decimalUnits(filled) < decimalUnits(record.orderEvent.filledQuantity))) return;
  if (record.orderEvent && ['filled', 'cancelled', 'rejected'].includes(record.orderEvent.status) &&
      (terminalStatuses[row.orderStatus] !== record.orderEvent.status || !sameDecimal(filled, record.orderEvent.filledQuantity))) return;
  const details = {
    orderId: row.orderId,
    ...(valid(row.orderLinkId, LINK) && { orderLinkId: row.orderLinkId }),
    filledQuantity: filled,
    ...(positive(filled) && positive(row.avgPrice) && { averageFillPrice: row.avgPrice }),
    ...(valid(row.updatedTime, /^\d{10,16}$/) && Number.isSafeInteger(Number(row.updatedTime)) && { updatedAt: Number(row.updatedTime) }),
    ...(positive(filled) || (row.orderStatus === 'Cancelled' && row.cancelType === 'CancelByUser' &&
      (!row.rejectReason || row.rejectReason === 'EC_NoError')) ? { accepted: true } : {}),
    ...(!positive(filled) && row.rejectReason === 'EC_PostOnlyWillTakeLiquidity' && { postOnlyRejected: true }),
  };
  if (Object.hasOwn(terminalStatuses, row.orderStatus)) {
    const status = terminalStatuses[row.orderStatus];
    if ((status === 'filled' && (!positive(filled) ||
      (exactQty && !sameDecimal(filled, row.qty)))) ||
      (status === 'rejected' && positive(filled))) return;
    const rejectLabel = status === 'rejected' && bybitOrderReasons.get(row.rejectReason);
    return { ...details, status, terminal: true,
      ...(rejectLabel && { explanation: `Bybit подтвердил отклонение заявки. ${row.rejectReason} — ${rejectLabel}.` }) };
  }
  if (openStatuses.has(row.orderStatus)) {
    if (isResting(record.body) && (!['New', 'PartiallyFilled'].includes(row.orderStatus) || !positive(row.leavesQty) ||
        (row.orderStatus === 'PartiallyFilled') !== positive(filled) ||
        decimalUnits(row.leavesQty) + decimalUnits(filled) !== decimalUnits(row.qty))) return;
    return { ...details, status: positive(filled) ? 'partial' : 'accepted', terminal: false };
  }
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
  apiKey, apiSecret, client, fetchImpl, confirmConnection, strategyTracking = false, now = Date.now, monotonic = () => performance.now(),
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
  const accountFingerprint = sha(`${environment}:${accountUid}`);
  const scaleIn = createScaleInState({ stateDirectory, accountFingerprint, environment, agentId });
  let scaleInUnavailable = false;
  async function observeScaleIn(record, outcome) {
    try { await scaleIn.observe(record, outcome, api); return true; }
    catch {
      // Keep the durable intent pending for replay. A broken scale-in store
      // must not suppress the independent account loss/time stop.
      scaleInUnavailable = true;
      return false;
    }
  }
  const prefix = 'cz' + sha(agentId).slice(0, 10);
  const linkFor = (decisionId) => prefix + sha(decisionId).slice(0, 24);
  const ownLink = (link) => valid(link, LINK) && link.startsWith(prefix) && ledger.has(createRef(link));
  let work = Promise.resolve();
  let closed = false;
  const pendingTiming = new Map();
  const executionTimingReads = new Set();
  const reportingEvents = new Map();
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

  async function rememberRestingOutcome(record, outcome) {
    if (!isResting(record.body)) return;
    if (record.kind === 'create') await ledger.noteOrderId(record.ref, outcome.orderId);
    const reportCreate = record.kind === 'create' && valid(record.decisionId, UUID);
    const reportCancel = record.kind === 'cancel' && record.revision !== undefined && ['cancelled', 'filled'].includes(outcome.status);
    if (reportCreate || reportCancel) await ledger.noteOrderEvent(record.ref, {
      status: outcome.status, filledQuantity: canonicalDecimal(outcome.filledQuantity),
    });
  }

  async function reconcilePending(records, orders) {
    const working = new Map();
    const opening = new Map();
    let resolved = true;
    for (const record of records) {
      const resting = record.kind === 'create' && isResting(record.body);
      const listed = resting && orders.find((row) => row.orderLinkId === record.orderLinkId);
      const observed = listed ? orderOutcome(listed, record) : await lookup(record);
      const outcome = strategyTracking && listed && !exactStrategyTerms(listed, record) ? undefined : observed;
      if (outcome?.terminal && !listed) {
        await rememberRestingOutcome(record, outcome);
        await completeOutcome(record, outcome);
      } else if (resting && listed && outcome && !outcome.terminal) {
        await rememberRestingOutcome(record, outcome);
        await observeScaleIn(record, outcome);
        working.set(record.orderLinkId, { ...record, orderId: outcome.orderId });
        if (!record.body.reduceOnly && positive(outcome.filledQuantity)) {
          const entry = entryProof(record, outcome);
          if (entry) opening.set(`${record.symbol}:${record.body.positionIdx}`, {
            ...entry, entrySetup: record.entrySetup, entryPriceDeltaPct: record.entryPriceDeltaPct,
          });
        }
      } else if (!(strategyTracking && resting && listed && valid(listed.orderId, ID) &&
        (!record.orderId || record.orderId === listed.orderId) && listed.symbol === record.symbol &&
        listed.positionIdx === record.body.positionIdx && listed.side === record.body.side && listed.reduceOnly === record.body.reduceOnly)) {
        resolved = false;
      }
    }
    return { resolved, working, opening };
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

  function entryProof(record, outcome) {
    const { body, preparedAt } = record;
    const updatedAt = outcome.updatedAt;
    if ((!entrySetups.has(record.entrySetup) && record.entryPriceDeltaPct === undefined) ||
        !Number.isSafeInteger(preparedAt) || preparedAt < 1_000_000_000_000 || !Number.isSafeInteger(updatedAt) ||
        updatedAt < preparedAt || updatedAt > now()) return undefined;
    // This metadata can label an entry whose exchange opening time falls within the confirmed order's lifetime.
    // It does not determine ownership or replace an unavailable exchange timestamp.
    return { symbol: record.symbol, positionIdx: body.positionIdx, side: body.side,
      size: outcome.filledQuantity, openedAfterMs: preparedAt, openedBeforeMs: updatedAt };
  }

  async function completeOutcome(record, outcome) {
    const { body, preparedAt } = record;
    const receipt = strategyTracking ? strategyReceipt(outcome, record) : undefined;
    if (!await observeScaleIn(record, outcome)) return;
    if (record.kind === 'create') recordExecutionTiming(record, outcome);
    if (record.kind !== 'create' || !body || !Number.isSafeInteger(preparedAt)) return ledger.complete(record.ref, undefined, false, receipt);
    if (body.reduceOnly) {
      // The exact resting order size can represent a reduction of a larger position.
      const positionClosed = !isResting(body) && outcome.status === 'filled' && sameDecimal(outcome.filledQuantity, body.qty);
      return ledger.complete(record.ref, positionClosed ? null : undefined, false, receipt);
    }
    if (!positive(outcome.filledQuantity)) return ledger.complete(record.ref, undefined, false, receipt);
    // An add cannot replace the original entry proof or restart the holding clock.
    if (record.scaleInTradeId && record.scaleInTradeId !== record.decisionId)
      return ledger.complete(record.ref, undefined, false, receipt);
    return ledger.complete(record.ref, entryProof(record, outcome) ?? null, false, receipt);
  }

  function strategyReceipt(outcome, record) {
    const { status, orderId, filledQuantity, averageFillPrice, updatedAt, accepted } = outcome;
    const decisionId = record?.decisionId ?? (record?.strategyTracked ? record.operationId : undefined);
    return { status: outcome.postOnlyRejected ? 'rejected' : status, filledQuantity: canonicalDecimal(filledQuantity ?? '0'),
      ...(orderId && { orderId }), ...(averageFillPrice && { averageFillPrice }),
      ...(updatedAt && { updatedAt }), ...(accepted !== undefined && { accepted }),
      ...(decisionId && hasPositionIdx(undefined, record.body?.positionIdx) && {
        decisionId, symbol: record.symbol, positionIdx: record.body.positionIdx, observedAt: now(),
      }) };
  }

  async function completeWithoutFill(ref, status) {
    await ledger.complete(ref, undefined, false, strategyTracking ? { status, filledQuantity: '0' } : undefined);
  }

  async function readStrategyEvidence({ config, symbol, sinceMs, checkpoint, knownDecisionIds = [], intents = [] }) {
    if (config?.environment !== environment || !valid(symbol, SYMBOL) || !Array.isArray(intents) || intents.length > 100 ||
        !Array.isArray(knownDecisionIds) || knownDecisionIds.length > 512 ||
        (sinceMs !== undefined && (!Number.isSafeInteger(sinceMs) || sinceMs <= 0))) throw new BybitBrokerError('Invalid recovery scope');
    await requireCurrentConnection();
    await verifyAccount();
    const asOfMs = now();
    const [positions, orders] = await Promise.all([api.getPositions({ symbol }), api.getOpenOrders({ symbol })]);
    const mode = positions.some(({ positionIdx }) => positionIdx === 0) ? 'oneWay' : 'hedge';
    if (!positions.length || positions.length > 2 || (positionMode && positionMode !== mode))
      throw new BybitBrokerError('Unverified position mode during recovery');
    const rawPositions = readPositions(positions, mode, agentId, symbol, asOfMs).map((position) => {
      const { takeProfit, stopLoss, trailingStop } = positions.find((row) => sameScope(row, position));
      return { ...position, protection: { takeProfit: takeProfit ?? '0', stopLoss: stopLoss ?? '0', trailingStop: trailingStop ?? '0' } };
    });
    const open = readOrders(orders, mode, ownLink, agentId, symbol).map((order) => {
      const row = orders.find(({ orderId }) => orderId === order.orderId);
      return { ...order, price: row.price, quantity: row.qty, timeInForce: row.timeInForce,
        filledQuantity: row.cumExecQty, remainingQuantity: row.leavesQty, triggerPrice: row.triggerPrice };
    });
    const week = 7 * 86_400_000;
    const complete = sinceMs === undefined || (sinceMs <= asOfMs && asOfMs - sinceMs <= 4 * week);
    const executions = new Map();
    if (complete && sinceMs !== undefined) {
      for (let from = sinceMs; from <= asOfMs; from += week + 1) {
        for (const row of await api.getExecutions({ symbol, startTime: from, endTime: Math.min(asOfMs, from + week) })) {
          if (row.execType === 'Funding' || row.execType === 'Settle') continue;
          if (row.symbol !== symbol || !valid(row.execId, ID) || !valid(row.orderId, ID) ||
              !positive(row.execQty) || !positive(row.execPrice) || !Number.isSafeInteger(Number(row.execTime)) ||
              !['Buy', 'Sell'].includes(row.side)) throw new BybitBrokerError('Unverified Bybit execution');
          const item = { execId: row.execId, orderId: row.orderId, orderLinkId: row.orderLinkId || undefined,
            side: row.side, qty: canonicalDecimal(row.execQty), price: canonicalDecimal(row.execPrice), at: Number(row.execTime),
            ...(hasPositionIdx(mode, row.positionIdx) && { positionIdx: row.positionIdx }) };
          if (executions.has(item.execId) && JSON.stringify(executions.get(item.execId)) !== JSON.stringify(item))
            throw new BybitBrokerError('Conflicting Bybit executions');
          executions.set(item.execId, item);
        }
      }
    }
    const known = ledger.pending();
    const outcomes = [];
    for (const intent of intents) {
      const { decisionId, action } = intent;
      if (!valid(decisionId, UUID) || !['open', 'enter', 'take_profit', 'exit', 'cancel'].includes(action))
        throw new BybitBrokerError('Invalid stored strategy intention');
      const orderLinkId = action === 'cancel' ? intent.request?.orderLinkId : linkFor(decisionId);
      const orderId = action === 'cancel' ? intent.request?.orderId : intent.orderId;
      const ref = action === 'cancel' ? (valid(orderId, ID) ? 'x-' + sha(decisionId + ':' + orderId).slice(0, 32) : undefined)
        : createRef(orderLinkId);
      const record = known.find(({ ref: key }) => ref === key);
      const stored = ref && ledger.receipt(ref);
      let row, verified;
      if (record) {
        row = orders.find((order) => order.orderLinkId === orderLinkId && (!orderId || order.orderId === orderId)) ??
          await api.getOrder({ symbol, orderLinkId, ...(record.orderId && { orderId: record.orderId }) });
        verified = row && exactStrategyTerms(row, record) ? orderOutcome(row, record) : undefined;
      }
      // The exact limit terms remain visible when an operator amended the exchange row.
      const amended = Boolean(record && row && !verified);
      const actual = row && { orderId: row.orderId, orderLinkId: row.orderLinkId, price: row.price, qty: row.qty,
        side: row.side, timeInForce: row.timeInForce, reduceOnly: row.reduceOnly, positionIdx: row.positionIdx };
      const terminal = amended && terminalStatuses[row.orderStatus];
      const externalTerminal = stored?.external ? stored : terminal && valid(row.orderId, ID) &&
        row.symbol === symbol && row.orderLinkId === orderLinkId && (!record.orderId || record.orderId === row.orderId) &&
        record.body?.positionIdx === row.positionIdx && valid(row.cumExecQty, decimal) && positive(row.qty) &&
        decimalUnits(row.cumExecQty) <= decimalUnits(row.qty) ? strategyReceipt({ status: terminal, orderId: row.orderId,
          filledQuantity: row.cumExecQty, accepted: terminal !== 'rejected' }, record) : undefined;
      const provedAcceptance = verified?.accepted ?? (verified?.status === 'accepted' ? true : undefined);
      const receipt = verified ? { ...verified, status: verified.postOnlyRejected ? 'rejected' :
        verified.status === 'accepted' ? 'working' : verified.status,
        ...(provedAcceptance !== undefined && { accepted: provedAcceptance }) }
        : stored ?? { status: ref && !ledger.has(ref) ? 'not_dispatched' : 'unknown', filledQuantity: '0' };
      const bindingId = receipt.orderId ?? record?.orderId ?? orderId;
      const fills = action === 'cancel' ? [] : [...executions.values()].filter((fill) =>
        fill.orderId === bindingId || (orderLinkId && fill.orderLinkId === orderLinkId));
      if (!amended && !stored?.external && action !== 'cancel' && bindingId && positive(receipt.filledQuantity) &&
          typeof api.getOrderExecutions === 'function') {
        const exact = await api.getOrderExecutions({ symbol, orderId: bindingId, orderLinkId });
        for (const fill of exact) {
          if (!valid(fill.execId, ID) || !positive(fill.execQty) || !positive(fill.execPrice) ||
              !Number.isSafeInteger(Number(fill.execTime))) throw new BybitBrokerError('Unverified exact strategy execution');
          fills.push({ execId: fill.execId, qty: canonicalDecimal(fill.execQty), price: canonicalDecimal(fill.execPrice), at: Number(fill.execTime) });
        }
      }
      outcomes.push({ ...receipt, decisionId, orderLinkId, ...(bindingId && { orderId: bindingId }), amended, executions: fills,
        ...(externalTerminal && { externalTerminal }), ...(actual && { actual }), ...(amended && { expected: record.body }) });
    }
    const ids = new Set([...knownDecisionIds, ...intents.map(({ decisionId }) => decisionId)]);
    const untracked = known.filter((record) => record.symbol === symbol && !ids.has(record.decisionId ?? record.operationId))
      .map((record) => ({ symbol, positionIdx: record.body?.positionIdx }));
    const unmatchedCompleted = ledger.strategyReceipts().filter((item) => item.symbol === symbol &&
      item.observedAt > (checkpoint ?? 0) && !ids.has(item.decisionId)).map(({ positionIdx }) => ({ symbol, positionIdx }));
    return { accountFingerprint, asOfMs, complete, positionMode: mode, positions: rawPositions, orders: open, outcomes,
      untracked, unmatchedCompleted, executions: [...executions.values()].sort((first, second) => first.at - second.at) };
  }

  async function retireStrategyOrders({ positionIdx, ...request }) {
    const latest = await readStrategyEvidence(request);
    const scope = { symbol: request.symbol, positionIdx };
    if (!hasPositionIdx(latest.positionMode, positionIdx) || [...latest.positions, ...latest.orders].some((row) => sameScope(row, scope)) ||
        latest.untracked.some((row) => row.positionIdx === undefined || sameScope(row, scope)) || latest.outcomes.some((row) =>
          !row.externalTerminal && (row.status === 'unknown' || row.status === 'working' || row.status === 'partial')))
      throw new BybitBrokerError('Manual strategy recovery requires a confirmed clear scope');
    for (const outcome of latest.outcomes) {
      if (!outcome.amended || !outcome.externalTerminal) continue;
      const intent = request.intents.find(({ decisionId }) => decisionId === outcome.decisionId);
      const ref = intent.action === 'cancel' ? 'x-' + sha(intent.decisionId + ':' + outcome.externalTerminal.orderId).slice(0, 32) :
        createRef(outcome.orderLinkId);
      await ledger.complete(ref, undefined, false, { ...outcome.externalTerminal, external: true });
    }
    return latest;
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
        (scope.action !== 'increase' || !sameScope(row, scope) || (row.openedAtMs === item.openedAtMs &&
          sameDecimal(row.entryPrice, item.entryPrice) && (item.entryPriceDeltaPct === undefined ||
            insideCountertrendStop(item, row.markPrice)))) &&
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
    let verifiedOrders, working;
    try {
      await verifyAccount();
      scaleInUnavailable = false;
      const pending = ledger.pending();
      const resting = pending.some((record) => record.kind === 'create' && isResting(record.body));
      let orders, positions, state;
      if (resting) {
        failedStep = 'Не удалось прочитать или проверить открытые заявки Bybit.';
        orders = await api.getOpenOrders();
        readOrders(orders, positionMode, ownLink, agentId);
        failedStep = 'Не удалось сверить предыдущие заявки.';
        state = await reconcilePending(pending, orders);
        working = state.working;
        verifiedOrders = readOrders(orders, positionMode, ownLink, agentId, undefined, working);
        failedStep = 'Не удалось прочитать или проверить позиции Bybit.';
        positions = await api.getPositions();
      } else {
        failedStep = 'Не удалось сверить предыдущие заявки.';
        state = await reconcilePending(pending, []);
        working = state.working;
        failedStep = 'Не удалось прочитать или проверить позиции и открытые заявки Bybit.';
        [positions, orders] = await Promise.all([api.getPositions(), api.getOpenOrders()]);
      }
      failedStep = 'Не удалось прочитать или проверить позиции и открытые заявки Bybit.';
      const observedAt = now();
      const checkedPositions = readPositions(positions, positionMode, agentId, undefined, observedAt);
      for (const current of checkedPositions) {
        const entry = state.opening.get(`${current.symbol}:${current.positionIdx}`) ?? ledger.getPosition(current.symbol, current.positionIdx);
        if (!entry || current.side !== entry.side || !Number.isSafeInteger(current.openedAtMs) ||
            !valid(entry.size, decimal) || decimalUnits(current.size) > decimalUnits(entry.size)) continue;
        const entryStarts = entry.openedAfterMs ?? entry.openedAtMs;
        const entryEnds = entry.openedBeforeMs ?? entry.openedAtMs;
        if (current.openedAtMs >= entryStarts && current.openedAtMs <= entryEnds) {
          if (entry.entrySetup !== undefined) current.entrySetup = entry.entrySetup;
          if (entry.entryPriceDeltaPct !== undefined) current.entryPriceDeltaPct = entry.entryPriceDeltaPct;
        }
      }
      const checkedOrders = readOrders(orders, positionMode, ownLink, agentId, undefined, working, checkedPositions);
      let entriesBlocked;
      try { entriesBlocked = await scaleIn.project(checkedPositions, checkedOrders, ledger.pending(), observedAt, api); }
      catch { scaleInUnavailable = true; }
      for (const order of checkedOrders) {
        const record = working.get(order.orderLinkId);
        if (!record?.scaleInTradeId || record.scaleInTradeId === record.decisionId || order.reduceOnly) continue;
        const pos = checkedPositions.find((row) => sameScope(row, order) && row.side === order.side);
        if (scaleInUnavailable || pos?.scaleIn?.tradeId !== record.scaleInTradeId || pos.scaleIn.mismatch ||
            !readScaleIn(config) || (pos.entryPriceDeltaPct !== undefined && !insideCountertrendStop(pos, pos.markPrice)))
          order.withdrawIncrease = true;
      }
      const positionOutOfDate = checkedOrders.some((order) => order.intent === 'entry' && positive(order.filledQuantity) &&
        !checkedPositions.some((position) => sameScope(position, order) && position.side === order.side &&
          decimalUnits(position.size) >= decimalUnits(order.filledQuantity)));
      const expired = accountAgeIssue(startedAt);
      const unreadyReason = state.resolved && !positionOutOfDate ? expired : 'Итог предыдущей заявки ещё не подтверждён.';
      return { snapshot: { ...empty, positions: checkedPositions, orders: checkedOrders, ready: !unreadyReason,
        ...((entriesBlocked || scaleInUnavailable) && { entriesBlocked: true }),
        ...(working.size > 0 && !expired && { ordersReady: true }) },
        startedAt, working, unreadyReason, verified: true, stale: Boolean(expired && unreadyReason === expired) };
    } catch (error) {
      if (verifiedOrders && working.size > 0 && !accountAgeIssue(startedAt)) {
        return { snapshot: { ...empty, orders: verifiedOrders, ordersReady: true }, startedAt, working, verified: true,
          unreadyReason: [failedStep, safeRequestDiagnostic(error)].filter(Boolean).join(' ') };
      }
      return { snapshot: empty, startedAt, unreadyReason: [failedStep, safeRequestDiagnostic(error)].filter(Boolean).join(' ') };
    }
  }

  function flushRestingEvents(report) {
    if (typeof report !== 'function') return;
    for (const { ref, event } of ledger.orderEvents()) {
      if (reportingEvents.has(ref)) continue;
      const delivery = Promise.resolve().then(() => report(event)).then(() => ledger.acknowledgeOrderEvent(ref, event));
      reportingEvents.set(ref, delivery);
      const clear = () => reportingEvents.delete(ref);
      void delivery.then(clear, clear);
    }
  }

  async function place({ intent, config, decisionId, revision, authorize, report, onTiming, strategyCheck, refreshEntry }) {
    if (typeof report !== 'function') throw new BybitBrokerError('Bybit order reporting callback is required');
    const rejectBeforeSend = (detail, error) => report({ status: 'rejected',
      explanation: ['Cozy не отправил заявку.', detail, safeRequestDiagnostic(error)].filter(Boolean).join(' ') });
    if (!valid(decisionId, UUID) || typeof authorize !== 'function' ||
        config?.mode !== 'trade' || config.environment !== environment || !valid(intent?.symbol, SYMBOL) ||
        !hasPositionIdx(positionMode, intent.positionIdx) || !['open', 'increase', 'close', 'reduce'].includes(intent.action) ||
        (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))) {
      await rejectBeforeSend('Неверные параметры решения, тикера, слота позиции или торговой среды.');
      return;
    }
    const increasing = intent.action === 'increase';
    const entry = increasing || intent.action === 'open';
    const trackOpen = !strategyTracking && intent.action === 'open' && readScaleIn(config) !== undefined;
    if ((increasing && (strategyTracking || !readScaleIn(config))) || ((increasing || trackOpen) && !revision)) {
      await rejectBeforeSend('Для доборов нужны разрешённые параметры и подтверждённая ревизия.');
      return;
    }
    const entryPriceDeltaPct = intent.action === 'open' ? intent.entryPriceDeltaPct : undefined;
    if (entryPriceDeltaPct !== undefined && !isEntryPriceDeltaPct(entryPriceDeltaPct)) {
      await rejectBeforeSend('Исходное отклонение цены для входа не прошло проверку.');
      return;
    }
    const orderLinkId = linkFor(decisionId);
    const ref = createRef(orderLinkId);
    if (ledger.has(ref)) return;
    const verifyStrategy = async () => {
      if (strategyTracking && typeof strategyCheck?.verify !== 'function')
        throw new BybitBrokerError('Strategy recovery proof is missing');
      if (strategyCheck && strategyCheck.verify(await readStrategyEvidence({ ...strategyCheck.request, config })) !== true)
        throw new BybitBrokerError('The strategy position or order changed during reconciliation');
    };
    const profitExit = intent.action === 'close' && intent.profitExit !== undefined;
    const explicit = intent.limitOrder !== undefined;
    // Independent reads do not need to hold up each other. Check the exact
    // scope only once, after Cozy confirms the binding, and obtain the book
    // after that check so its quote is not consumed by other network reads.
    const [initial, connection, parameters, fee, tradeBehaviour] = await Promise.allSettled([
      readAccount(config), requireCurrentConnection(), Promise.resolve().then(() => api.getInstrument(intent.symbol)),
      profitExit ? Promise.resolve().then(() => api.getTakerFeeRate(intent.symbol)) : undefined,
      explicit ? Promise.resolve().then(() => api.getTradeBehaviour()) : undefined,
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
    if (explicit && (tradeBehaviour.status !== 'fulfilled' || tradeBehaviour.value?.lpaPerp !== true)) {
      await rejectBeforeSend('Bybit не подтвердил режим отклонения фьючерсных заявок за пределами допустимой цены.', tradeBehaviour.reason);
      return;
    }

    // A slow independent dependency can consume a previously good account
    // snapshot. Refresh once before staging a payload. Never retry a write.
    let account = initial.value;
    if (account.stale || (account.snapshot.ready && accountAgeIssue(account.startedAt))) account = await readAccount(config);
    const confirmedAt = connection.value;
    const connectionAgeIssue = () => confirmedAt === undefined ? undefined :
      accountAgeIssue(confirmedAt, 'Подтверждение подключения Cozy');
    let preflightStep = account.unreadyReason ?? connectionAgeIssue();
    if (entry && account.snapshot.entriesBlocked) preflightStep = 'Не удалось сверить учёт исполнений с позицией.';
    if (!account.snapshot.ready || preflightStep) {
      await rejectBeforeSend(preflightStep ?? 'Не удалось сверить счёт Bybit.');
      return;
    }

    // Cancel only agent-owned resting limits before an immediate close. An entry
    // could add exposure in the same slot and a closer reduce-only limit can cap the IOC.
    if (intent.action === 'close' && !explicit &&
        account.snapshot.positions.some((position) => sameScope(position, intent))) {
      const scoped = account.snapshot.orders.filter((order) => sameScope(order, intent));
      if (strategyTracking && scoped.length) {
        await rejectBeforeSend('Сначала необходимо сверить и снять работающие заявки стратегии.');
        return;
      }
      if (!scoped.some((order) => !order.reduceOnly && !account.working.has(order.orderLinkId))) {
        for (const order of scoped.filter((item) => account.working.has(item.orderLinkId) &&
            (!profitExit || (!item.reduceOnly && account.working.get(item.orderLinkId).scaleInTradeId)))) {
          const outcome = await cancel({ order, operationId: decisionId, config, authorize: () => authorize(account.snapshot) },
            { restingOnly: true, account });
          if (!['cancelled', 'filled'].includes(outcome.status)) {
            await rejectBeforeSend('Сверка отмены активной лимитной заявки перед закрытием ещё не завершена.');
            return;
          }
          account = await readAccount(config);
          if (!account.snapshot.ready || connectionAgeIssue()) {
            await rejectBeforeSend(account.unreadyReason ?? connectionAgeIssue());
            return;
          }
          if (!account.snapshot.positions.some((position) => sameScope(position, intent))) break;
        }
      }
    }
    const { snapshot, startedAt } = account;

    const instrument = parameters.value;
    const effectiveMode = intent.positionIdx === 0 ? 'oneWay' : 'hedge';
    const position = snapshot.positions.find((row) => sameScope(row, intent));
    const quoteOptions = profitExit ? { depth: profitExitBookDepth } : undefined;
    let body, entryNotionalUsdt, ticker, plannedSlippageBps, profitExitQuote;
    try {
      preflightStep = 'Не удалось сверить позицию или активные заявки Bybit перед отправкой.';
      if (trackOpen) scaleIn.enable();
      if (increasing) {
        preflightStep = 'Не удалось подтвердить исходную сделку, исполнения, паузу и лимит доборов.';
        if (position?.ownerAgentId !== agentId || position.side !== intent.side ||
            !canIncrease(position, config, revision, now()) || snapshot.orders.some((row) => sameScope(row, intent)) ||
            !(await scaleIn.verify(position, api, now())))
          throw new BybitBrokerError('Scale-in evidence is incomplete');
      }
      const exact = { symbol: intent.symbol };
      const readingOrders = api.getOpenOrders(exact);
      const [orders, positions] = snapshot.orders.some((order) => order.symbol === intent.symbol && order.timeInForce)
        ? [await readingOrders, await api.getPositions(exact)] : await Promise.all([readingOrders, api.getPositions(exact)]);
      const currentOrders = readOrders(orders, effectiveMode, ownLink, agentId, intent.symbol, account.working, snapshot.positions);
      // The exchange can keep existing reduce-only protection while the agent reduces the same position.
      // Working entries still conflict with a close because they can increase or recreate exposure.
      if (!scopeMatches(positions, snapshot, intent, effectiveMode) ||
          currentOrders.some((order) => sameScope(order, intent) &&
            (increasing || !order.reduceOnly || (intent.action === 'open' && order.ownerAgentId !== agentId))) ||
          snapshot.orders.some((order) => order.symbol === intent.symbol && !order.reduceOnly && order.timeInForce &&
            !currentOrders.some((row) => row.orderId === order.orderId && row.filledQuantity === order.filledQuantity))) {
        preflightStep = 'Позиция или активные заявки Bybit изменились во время подготовки заявки или не прошли сверку.';
        throw new BybitBrokerError('Bybit position or working orders changed before dispatch');
      }
      if (increasing) {
        const latest = readPositions(positions, effectiveMode, agentId, intent.symbol, now()).find((row) => sameScope(row, intent));
        // Retain the proven trade identity, but use the freshest account facts for risk/exit checks.
        delete position.unrealizedPnlUsdt;
        Object.assign(position, latest);
      }
      snapshot.orders = [...snapshot.orders.filter((order) => order.symbol !== intent.symbol), ...currentOrders];
      if (intent.action === 'open' && snapshot.positions.some((item) => sameScope(item, intent))) {
        preflightStep = 'В этом слоте уже есть позиция.';
        throw new BybitBrokerError('Bybit position slot is not flat');
      }

      if (strategyCheck || strategyTracking) {
        preflightStep = 'Состояние стратегии изменилось перед отправкой.';
        await verifyStrategy();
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
      if (increasing && position.entryPriceDeltaPct !== undefined && ![position.markPrice, body.price,
        intent.side === 'Buy' ? ticker.ask1Price : ticker.bid1Price].every((price) => insideCountertrendStop(position, price))) {
        preflightStep = 'Цена добора вышла за исходную границу стопа.';
        throw new BybitBrokerError('Scale-in beyond the original stop');
      }
    } catch (error) {
      await rejectBeforeSend(safeOrderPolicyDiagnostic(error, intent, instrument, ticker, position) ?? preflightStep, error);
      return;
    }

    function reportOrder(event, outcome) {
      if (!profitExitQuote) return report(event);
      const detail = profitExitDiagnostic(profitExitQuote, { position, outcome });
      return report({ ...event, explanation: [event.explanation, detail].filter(Boolean).join(' ') });
    }

    const scaleInTradeId = trackOpen ? decisionId : revision && position?.scaleIn?.tradeId;
    const record = { ref, kind: 'create', symbol: intent.symbol, orderLinkId, decisionId, body, preparedAt: ticker.serverTime,
      ...(scaleInTradeId && { scaleInTradeId }),
      ...(revision !== undefined && { revision }),
      ...(isResting(body) && entryNotionalUsdt !== undefined && { entryNotionalUsdt }),
      ...(intent.action === 'open' && entrySetups.has(intent.entrySetup) && { entrySetup: intent.entrySetup }),
      ...(entryPriceDeltaPct !== undefined && { entryPriceDeltaPct }) };
    if (!(await ledger.put(record))) return;
    let sent = false;
    let acknowledgement, sendDiagnostic;
    let dispatchStep = 'Транспорт не подтвердил выполнение последней проверки перед отправкой.';
    try {
      // Run the optional entry refresh after all network reads and staging. The
      // synchronous transport guard below still checks quote age and authorization.
      if (entry && refreshEntry && await refreshEntry() !== true) {
        dispatchStep = 'Не удалось повторно подтвердить сигнал входа перед отправкой.';
        throw new BybitBrokerError('Entry signal changed during preflight');
      }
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
        if (entry) requireAuthorization(authorize, snapshot, { entryNotionalUsdt });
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
        await completeWithoutFill(ref, 'not_dispatched');
        if (error instanceof BybitBrokerError) {
          const detail = profitExitQuote && profitExitDiagnostic(profitExitQuote, { position });
          await rejectBeforeSend([dispatchStep, detail].filter(Boolean).join(' '));
          return;
        }
        throw error;
      }
      if (error?.definitive === true) {
        await completeWithoutFill(ref, 'rejected');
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
      if (isResting(body)) {
        await ledger.noteOrderEvent(ref, { status: 'accepted', filledQuantity: '0' });
        await reportOrder({ status: 'accepted', orderId: acknowledgement.orderId, orderLinkId, filledQuantity: '0' });
        await ledger.acknowledgeOrderEvent(ref, { status: 'accepted', filledQuantity: '0' });
      } else {
        await reportOrder({ status: 'accepted', orderId: acknowledgement.orderId, orderLinkId });
      }
    }
    const final = await lookup(accepted ? { ...record, orderId: acknowledgement.orderId } : record);
    if (final) await rememberRestingOutcome(record, final);
    if (final?.terminal) await completeOutcome(record, final);
    else if (final) await observeScaleIn(record, final);
    if (final && (!accepted || final.status !== 'accepted')) {
      const resting = isResting(body);
      await reportOrder({
        status: !resting && final.status === 'cancelled' && positive(final.filledQuantity) ? 'partial' : final.status,
        orderId: final.orderId, orderLinkId,
        ...(resting && { filledQuantity: canonicalDecimal(final.filledQuantity) }),
        ...(final.status === 'rejected' && { explanation: final.explanation ?? 'Bybit подтвердил отклонение заявки. Причина в ответе не распознана.' }),
      }, final);
      if (resting) await ledger.acknowledgeOrderEvent(ref, { status: final.status, filledQuantity: canonicalDecimal(final.filledQuantity) });
    } else if (!final && !accepted) await reportOrder({ status: 'uncertain', orderLinkId,
      explanation: [sendDiagnostic ?? 'Bybit не подтвердил приём заявки.',
        'Сверка по исходному ID не подтвердила итог. Заявку повторно не отправляем.'].join(' ') });
  }

  async function cancel({ order, operationId, revision, config, authorize, strategyCheck }, { restingOnly = false, account } = {}) {
    if (config?.mode !== 'trade' || config.environment !== environment || !valid(operationId, UUID) ||
        typeof authorize !== 'function' || order?.ownerAgentId !== agentId || typeof order.reduceOnly !== 'boolean' ||
        order.intent !== (order.reduceOnly ? 'exit' : 'entry') || order.open !== true || !valid(order.symbol, SYMBOL) ||
        !hasPositionIdx(positionMode, order.positionIdx) || !ownLink(order.orderLinkId) || !valid(order.orderId, ID) ||
        (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) ||
        (restingOnly ? !restingTimeInForce.has(order.timeInForce) || !['Buy', 'Sell'].includes(order.side) ||
          !positive(order.price) || !positive(order.quantity) : order.reduceOnly)) return { status: 'uncertain' };
    const { snapshot, startedAt, working: resting } = account ?? await readAccount(config);
    if (!snapshot.ready && !(restingOnly && snapshot.ordersReady)) return { status: 'uncertain' };
    const record = {
      ref: 'x-' + sha(operationId + ':' + order.orderId).slice(0, 32),
      kind: 'cancel', symbol: order.symbol, operationId, orderLinkId: order.orderLinkId, orderId: order.orderId,
      body: { positionIdx: order.positionIdx, ...(restingOnly && { reduceOnly: order.reduceOnly, side: order.side,
        orderType: 'Limit', timeInForce: order.timeInForce, qty: order.quantity, price: order.price }) },
      ...(revision !== undefined && { revision }),
      ...(strategyCheck && { strategyTracked: true }),
    };
    const normalize = (outcome) => outcome?.terminal && ['cancelled', 'filled'].includes(outcome.status)
      ? { status: outcome.status, filledQuantity: restingOnly ? canonicalDecimal(outcome.filledQuantity) : outcome.filledQuantity,
        ...(restingOnly && { orderId: outcome.orderId, orderLinkId: record.orderLinkId }) }
      : { status: 'uncertain' };
    const existing = await lookup(record);
    if (existing?.terminal || ledger.has(record.ref)) return normalize(existing);
    if (strategyCheck && strategyCheck.verify(await readStrategyEvidence({ ...strategyCheck.request, config })) !== true)
      return { status: 'uncertain' };

    const working = snapshot.orders.find((item) => item.orderId === order.orderId &&
      sameScope(item, order) && item.orderLinkId === order.orderLinkId && item.reduceOnly === order.reduceOnly &&
      item.ownerAgentId === agentId);
    const verifiedResting = !restingOnly || (resting.has(order.orderLinkId) &&
      working?.timeInForce === order.timeInForce && working.side === order.side && sameDecimal(working.price, order.price) &&
      sameDecimal(working.quantity, order.quantity));
    if (!working || !verifiedResting || !existing || accountAgeIssue(startedAt) || ledger.pending().some((item) =>
      item.kind === 'cancel' && item.orderId === order.orderId && item.orderLinkId === order.orderLinkId)) return { status: 'uncertain' };
    if (!(await ledger.put(record))) return { status: 'uncertain' };
    let sent = false, definitivelyRejected = false;
    try {
      await requireCurrentConnection();
      await api.cancelOrder({ category: 'linear', symbol: order.symbol, orderId: order.orderId }, () => {
        if (closed || accountAgeIssue(startedAt)) throw new BybitBrokerError('Bybit order snapshot expired before cancellation');
        requireAuthorization(authorize);
        sent = true;
      });
      if (!sent) throw new BybitBrokerError('Bybit transport did not run final authorization');
    } catch (error) {
      if (!sent) {
        await completeWithoutFill(record.ref, 'not_dispatched');
        return { status: 'uncertain' };
      }
      definitivelyRejected = error?.definitive === true;
    }
    const after = await lookup(record);
    if (after?.terminal) {
      if (restingOnly) {
        const original = resting.get(order.orderLinkId);
        if (original) {
          await rememberRestingOutcome(original, after);
          await completeOutcome(original, after);
        }
      }
      await rememberRestingOutcome(record, after);
    }
    if (after?.terminal) await completeOutcome(record, after);
    else if (definitivelyRejected) await completeWithoutFill(record.ref, 'rejected');
    return normalize(after);
  }

  async function summarize(operation, config, authorize) {
    let snapshot;
    if (strategyTracking && operation.type !== 'handback') {
      if (config?.environment !== environment) return insufficient();
      try {
        await verifyAccount();
        const [rawPositions, rawOrders] = await Promise.all([api.getPositions(), api.getOpenOrders()]);
        snapshot = { ready: rawPositions.length <= maxOperationRows && rawOrders.length <= maxOperationRows,
          positions: readPositions(rawPositions, positionMode, agentId, undefined, now()),
          orders: readOrders(rawOrders, positionMode, ownLink, agentId) };
      } catch { return insufficient(); }
    } else ({ snapshot } = await readAccount(config));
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
    accountFingerprint,
    strategyEvidence: (request) => enqueue(() => readStrategyEvidence(request)),
    retireStrategyOrders: (request) => enqueue(() => retireStrategyOrders(request)),
    strategyLimitTerms: ({ config, symbol, side, price, quantity }) => enqueue(async () => {
      if (config?.environment !== environment || !valid(symbol, SYMBOL) || !['Buy', 'Sell'].includes(side)) return undefined;
      const instrument = await api.getInstrument(symbol);
      const formatted = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1e12 ?
        (String(value).includes('e') ? value.toFixed(18) : String(value)) : value;
      const p = formatted(price), q = formatted(quantity), tick = instrument?.priceFilter?.tickSize, step = instrument?.lotSizeFilter?.qtyStep;
      if (![p, q, tick, step].every(positive)) return undefined;
      const width = decimalUnits(tick), target = decimalUnits(p), amount = decimalUnits(canonicalDecimal(q));
      if (!width || !amount || amount % decimalUnits(step)) return undefined;
      // Round maker prices away from the opposite side of the book.
      const ticks = side === 'Buy' ? target / width : (target + width - 1n) / width;
      return ticks > 0n ? { price: fromDecimalUnits(ticks * width), quantity: fromDecimalUnits(amount), timeInForce: 'PostOnly' } : undefined;
    }),
    setExecutionSettings,
    verifyAccount: () => enqueue(verifyAccount),
    snapshot: ({ config, report }) => enqueue(async () => {
      const { snapshot, verified } = await readAccount(config);
      if (verified) flushRestingEvents(report);
      return snapshot;
    }),
    resolveScope: (request) => enqueue(() => resolveScope(request)),
    submit: (request) => enqueue(() => place(request)),
    cancelEntry: (request) => enqueue(() => cancel(request)),
    cancelOrder: (request) => enqueue(() => cancel(request, { restingOnly: true })),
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
      await Promise.allSettled(reportingEvents.values());
      try { scaleIn.close(); } finally { await ledger.close?.(); }
    },
  };
}
