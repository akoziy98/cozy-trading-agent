import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { marketScopes, readContextBody, screenerKey, screenerName } from './agent-market-context.mjs';
import { canIncrease, readScaleIn } from './scale-in.mjs';
import { uuid } from './state.mjs';
import { collectDynamicsMarket, collectStrategyMarkets } from './decisions/dynamics-market.mjs';
import { assessPositionRisk, readPositionRiskLimits } from './decisions/position-risk.mjs';
import { readExecutionSettings } from './execution-settings.mjs';
import { CozyRateLimitError, marketRetryReport, readCozyRateLimit, retryDelay } from './cozy-rate-limit.mjs';
import { allowsRestingLimits, readLimitOrder, restingTimeInForce } from './limit-order.mjs';

const HEARTBEAT_MS = 3_000;
const CONTROL_POLL_MS = 2_000;
const CONTROL_VALID_MS = 5_000;
const MAX_LEASE_MS = 15_000;
const MAX_TRADE_AUTHORIZATION_MS = 15_000;
const MAX_HTTP_MS = 4_000;
const RISK_POLL_MS = 2_000;
const RISK_AGE_MS = 5_000;
const LIVE_MODEL_MS = 30_000;
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const ORDER_ID = /^[A-Za-z0-9_-]+$/;
const isEntry = (action) => action === 'open' || action === 'increase';
const SUBMIT_ACTIONS = ['open', 'increase', 'reduce', 'close'];
const ACTIONS = ['wait', 'hold', ...SUBMIT_ACTIONS, 'cancel'];
const OPERATIONS = ['preview', 'cancelEntries', 'stop', 'takeover', 'handback', 'resolveRecovery'];
const TRADE_STATUSES = ['accepted', 'partial', 'filled', 'uncertain', 'rejected', 'cancelled'];
const SOURCE_AGE_MS = { prices: 5_000, price_window: 5_000, frequency_feature: 5_000, liquidations: 60_000, balance: 60_000 };
const tradeAuthorizationPayload = z.object({
  serverTime: z.iso.datetime(),
  tradeAuthorization: z.object({
    expiresAt: z.iso.datetime(),
    durationMs: z.number().int().positive().max(MAX_TRADE_AUTHORIZATION_MS),
  }),
});

const sameAck = (left, right) => left?.commandVersion === right.commandVersion &&
  left?.globalPauseVersion === right.globalPauseVersion && left?.revision === right.revision;
const sameScope = (left, right) => Boolean(left && right && left.symbol === right.symbol && left.positionIdx === right.positionIdx);
const samePosition = (expected, current) => sameScope(expected, current) && expected.ownerAgentId === current.ownerAgentId &&
  ['Buy', 'Sell'].includes(expected.side) && expected.side === current.side &&
  (expected.openedAtMs === undefined || expected.openedAtMs === current.openedAtMs);
const hasScope = (value) => SYMBOL.test(value?.symbol) && [0, 1, 2].includes(value?.positionIdx);
const shortText = (value) => typeof value === 'string' ? value.replaceAll('\0', '').slice(0, 500) : undefined;
const journalSecret = /cozy_agent_[A-Za-z0-9_-]{20,}|\b(?:sk|sess)-[A-Za-z0-9_-]{16,}|(?:api[_ -]?(?:key|secret)|password|token)\s*[:=]\s*["']?[A-Za-z0-9_./+\-=]{12,}|\bBearer\s+[A-Za-z0-9_./+\-=]{12,}/iu;

function journalExplanation(value) {
  if (typeof value !== 'string') return;
  const singleLine = value.toWellFormed().replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim();
  if (journalSecret.test(singleLine)) return;
  return singleLine.slice(0, 500).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() || undefined;
}

class TradeBlocked extends Error {
  constructor(reason, explanation) {
    super(reason);
    this.explanation = explanation;
  }
}

class CozyControlRejection extends Error {}

function freshObservation(market, row, metric, elapsed) {
  const value = row?.metrics?.[metric];
  if (!Number.isFinite(value) || market.snapshotStatus !== 'fresh') return;
  const hasRowSource = Object.hasOwn(market.rowMetricSources ?? {}, metric);
  const key = hasRowSource ? market.rowMetricSources[metric] : market.metricSources?.[metric];
  const source = hasRowSource ? row.sources?.[key] : market.sources?.[key];
  if (source?.status === 'fresh' && Number.isFinite(source.asOfMs) && Number.isFinite(source.ageMs) &&
      source.ageMs >= 0 && source.ageMs + elapsed <= SOURCE_AGE_MS[key]) return value;
}

export function freshRows(market, elapsed) {
  return market.rows.map((row) => ({
    symbol: row.symbol,
    metrics: Object.fromEntries(Object.keys(row.metrics).flatMap((metric) => {
      const value = freshObservation(market, row, metric, elapsed);
      return value === undefined ? [] : [[metric, value]];
    })),
  }));
}

function freshInput(scopes, elapsed) {
  const markets = scopes.map(({ name, market }) => ({ name, rows: freshRows(market, elapsed) }));
  return {
    freshRows: markets[0].rows,
    ...(markets[0].name !== undefined && { freshMarkets: markets }),
  };
}

function findScope(scopes, name) {
  if (name === undefined) return scopes[0];
  return scopes.find((scope) => scope.name !== undefined && screenerKey(scope.name) === screenerKey(name));
}

const symbolSourceKey = (scope, symbol) => `${scope.name ?? ''}\0${symbol}`;

function readDecision(value) {
  if (!ACTIONS.includes(value?.action)) throw new Error('Invalid strategy action');
  if (value.symbol !== undefined && !SYMBOL.test(value.symbol)) throw new Error('Invalid strategy symbol');
  if (value.screener !== undefined && !screenerName.safeParse(value.screener).success) throw new Error('Invalid strategy screener');
  if (value.requiredMetrics !== undefined && (!Array.isArray(value.requiredMetrics) ||
      value.requiredMetrics.length > 32 || value.requiredMetrics.some((metric) => typeof metric !== 'string')))
    throw new Error('Invalid strategy metric requirements');
  if ((SUBMIT_ACTIONS.includes(value.action) || value.action === 'cancel') && !hasScope(value))
    throw new Error('Invalid strategy position scope');
  if (value.action === 'cancel' && !validId(value.orderId, 64)) throw new Error('Invalid strategy order ID');
  if (isEntry(value.action) && (!['Buy', 'Sell'].includes(value.side) ||
      (value.positionIdx === 1 && value.side !== 'Buy') || (value.positionIdx === 2 && value.side !== 'Sell')))
    throw new Error('Invalid strategy entry side');
  if (value.limitOrder === undefined) return value;
  const limitOrder = readLimitOrder(value.limitOrder);
  if (!SUBMIT_ACTIONS.includes(value.action) || !limitOrder || (value.action === 'reduce' && !limitOrder.quantity))
    throw new Error('Invalid strategy limit order');
  return { ...value, limitOrder };
}

function leaseDeadline(response, sentAt, previousAck, acknowledgement) {
  const { lease, serverTime, command, globalPause, revision } = response;
  if (!lease || !command.enabled || command.stopped === true || globalPause.paused || revision === null ||
      !sameAck(previousAck, acknowledgement) || !sameAck(response.acknowledgement, acknowledgement)) return 0;
  const duration = Math.min(MAX_LEASE_MS, lease.durationMs, Date.parse(lease.expiresAt) - Date.parse(serverTime));
  return duration > 0 ? sentAt + duration : 0;
}

function tradeAuthorizationDeadline(response, sentAt, previousAck, acknowledgement) {
  if (response.command.stopped === true || response.revision === null ||
      !sameAck(previousAck, acknowledgement) || !sameAck(response.acknowledgement, acknowledgement)) return 0;
  const parsed = tradeAuthorizationPayload.safeParse(response);
  if (!parsed.success) return 0;
  const { serverTime, tradeAuthorization: { durationMs, expiresAt } } = parsed.data;
  // Charge the heartbeat round trip against the grant without trusting the local wall clock.
  const duration = Math.min(durationMs, Date.parse(expiresAt) - Date.parse(serverTime));
  return duration > 0 ? sentAt + duration : 0;
}

function operationState(status, reason, fields = {}) {
  return { phase: 'final', status, result: { reason, ...fields } };
}

function riskNumber(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) return value;
}

const NOTIONAL_DECIMALS = 18;
const NOTIONAL_SCALE = 10n ** BigInt(NOTIONAL_DECIMALS);

function riskNotional(value, roundUp = true) {
  if (riskNumber(value) === undefined) return;
  const parsed = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/u.exec(String(value));
  if (!parsed) return;
  const [, whole, fraction = '', exponent = '0'] = parsed;
  const decimal = BigInt(whole + fraction);
  const shift = NOTIONAL_DECIMALS + Number(exponent) - fraction.length;
  if (shift >= 0) return decimal * (10n ** BigInt(shift));
  const divisor = 10n ** BigInt(-shift);
  return (decimal + (roundUp ? divisor - 1n : 0n)) / divisor;
}

function formatRiskNotional(value) {
  const fraction = String(value % NOTIONAL_SCALE).padStart(NOTIONAL_DECIMALS, '0').replace(/0+$/u, '');
  return `${value / NOTIONAL_SCALE}${fraction ? `,${fraction}` : ''}`;
}

const isOpenPosition = (position) => riskNumber(position.size) !== 0;
const isEntryOrder = (order) => order.open !== false && order.reduceOnly !== true;
const entryScopeKey = ({ symbol, positionIdx }) => `${symbol}:${positionIdx}`;
const isOwnedResting = (order, agentId) => order?.ownerAgentId === agentId && order.open === true &&
  hasScope(order) && validId(order.orderId, 64) && restingTimeInForce.includes(order.timeInForce);
const hasVerifiedOrders = (account) => (account?.ready === true || account?.ordersReady === true) && Array.isArray(account.orders);

function reconciliationEventId({ decisionId, orderId, status, filledQuantity }) {
  const hash = createHash('sha256').update(JSON.stringify([decisionId, orderId, status, filledQuantity])).digest();
  hash[6] = (hash[6] & 15) | 0x40;
  hash[8] = (hash[8] & 63) | 0x80;
  const id = hash.subarray(0, 16).toString('hex');
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

function hasAccountRows(account) {
  return Array.isArray(account?.positions) && Array.isArray(account?.orders) &&
    [...account.positions, ...account.orders].every((item) => item && typeof item === 'object');
}

function openingExposure(account, agentId) {
  return [
    ...account.positions.filter((position) => position.ownerAgentId === agentId && isOpenPosition(position)).map((position) => ({
      ...position, amount: riskNumber(position.size) > 0 ? riskNotional(position.notionalUsdt) : undefined,
    })),
    ...account.orders.filter((order) => isEntryOrder(order) && (account.exclusive === true || order.ownerAgentId === agentId)).map((order) => ({
      ...order, amount: order.open === true ? riskNotional(order.remainingNotionalUsdt) : undefined,
    })),
  ];
}

function accountExposure(account, config, agentId) {
  const limit = riskNotional(config.limits.maxTotalNotionalUsdt, false);
  if (!limit || !account?.ready || !hasAccountRows(account)) return;
  let reserved = 0n, used = 0n;
  for (const row of openingExposure(account, agentId)) {
    if (row.amount === undefined) return;
    if (row.open === true) reserved += row.amount;
    used += row.amount;
  }
  const decimal = (n) => formatRiskNotional(n).replace(',', '.');
  return { reservedNotionalUsdt: decimal(reserved), remainingNotionalUsdt: decimal(used < limit ? limit - used : 0n) };
}

function checkIncrease(original, current, intent, config, revision, nowMs) {
  const matches = current.positions.filter((row) => sameScope(row, intent));
  const [next] = matches;
  if (intent.limitOrder?.quantity !== undefined || matches.length !== 1 ||
      !samePosition(original, next) || next.side !== intent.side ||
      !canIncrease(original, config, revision, nowMs) || !canIncrease(next, config, revision, nowMs) ||
      original.size !== next.size || original.entryPrice !== next.entryPrice ||
      original.scaleIn.tradeId !== next.scaleIn.tradeId || original.scaleIn.adds !== next.scaleIn.adds ||
      original.scaleIn.lastFillAtMs !== next.scaleIn.lastFillAtMs ||
      current.orders.some((row) => row.open !== false && sameScope(row, intent))) {
    throw new TradeBlocked('accountUncertain', 'Не подтверждены исходная сделка, лимит доборов, пауза или отсутствие заявок в слоте.');
  }
}

function entrySlotReason(account, config, agentId) {
  const limit = config.limits?.maxPositions;
  if (!Number.isSafeInteger(limit) || limit <= 0 || !hasAccountRows(account)) return;
  const exposure = openingExposure(account, agentId);
  if (exposure.some((item) => !hasScope(item) || item.amount === undefined)) return;
  const occupied = new Set(exposure.map(entryScopeKey)).size;
  if (occupied >= limit) return `Лимит слотов исчерпан. Занято ${occupied} из ${limit}.`;
}

function authorizeAccount(account, config, intent, agentId, planned, preparing = false) {
  if (account?.ready !== true)
    throw new TradeBlocked('accountUncertain', 'Брокер не подтвердил актуальный снимок счёта.');
  if (account.environment !== config.environment)
    throw new TradeBlocked('accountUncertain', 'Среда биржевого счёта не совпадает с настройками алгоритма.');
  if (!hasAccountRows(account))
    throw new TradeBlocked('accountUncertain', 'Снимок счёта не содержит проверяемых данных о позициях и заявках.');
  const owned = (item) => item.ownerAgentId === agentId;
  const overlaps = (item) => item.symbol === intent.symbol && (!hasScope(item) || sameScope(item, intent));
  const unmanaged = (item) => overlaps(item) && !owned(item);
  const unmanagedOverlap = 'С действием пересекается позиция или заявка, которой агент не управляет.';
  if (account.exclusive !== true && !(Array.isArray(account.allowedScopes) &&
      account.allowedScopes.some((scope) => sameScope(scope, intent)))) {
    const occupied = account.positions.some((item) => isOpenPosition(item) && unmanaged(item)) ||
      account.orders.some((item) => isEntryOrder(item) && unmanaged(item));
    throw new TradeBlocked('accountUncertain', occupied ? unmanagedOverlap : 'Брокер не подтвердил, что агенту доступна эта сторона позиции.');
  }
  const positions = account.positions.filter(isOpenPosition);
  if (!isEntry(intent.action)) {
    if (!positions.some((position) => owned(position) && sameScope(position, intent) && riskNumber(position.size) > 0))
      throw new TradeBlocked('accountUncertain', 'Не подтверждена открытая позиция, которой управляет агент.');
    return;
  }
  if (account.entriesBlocked) throw new TradeBlocked('accountUncertain', 'Идёт сверка объёма позиции с исполнениями.');
  const entries = account.orders.filter(isEntryOrder);
  if ([...positions, ...entries].some(unmanaged)) throw new TradeBlocked('accountUncertain', unmanagedOverlap);
  if (intent.action === 'open' && positions.some((position) => sameScope(position, intent))) {
    throw new TradeBlocked('limitReached', 'Для открытия нужен свободный слот. Увеличение позиции требует отдельного решения.');
  }
  const scopes = new Set([entryScopeKey(intent)]);
  let total = 0n;
  for (const item of openingExposure(account, agentId)) {
    if (!hasScope(item) || item.amount === undefined)
      throw new TradeBlocked('accountUncertain', 'Брокер не подтвердил объём или сторону открытой позиции или действующей заявки.');
    scopes.add(entryScopeKey(item));
    total += item.amount;
  }
  const { entryNotionalUsdt, maxTotalNotionalUsdt, maxPositions } = config.limits;
  const increasing = intent.action === 'increase';
  const target = riskNotional(increasing ? readScaleIn(config)?.notionalUsdt : entryNotionalUsdt);
  const limit = riskNotional(maxTotalNotionalUsdt, false);
  if (!(target > 0n) || !(limit > 0n) || !Number.isSafeInteger(maxPositions) || maxPositions <= 0 || scopes.size > maxPositions)
    throw new TradeBlocked('limitReached', 'Новый вход не укладывается в настроенные лимиты объёма или числа позиций.');
  if (planned === undefined && intent.limitOrder) {
    // Preliminary account checks run before the broker has priced the exact quantity.
    if (!preparing) throw new TradeBlocked('accountUncertain', 'Брокер не подтвердил номинал лимитной заявки.');
    if (intent.limitOrder.quantity !== undefined) return;
  }
  const amount = planned === undefined ? target : riskNotional(planned?.entryNotionalUsdt);
  if (!(amount > 0n)) throw new TradeBlocked('accountUncertain', 'Брокер не подтвердил номинал подготовленной заявки.');
  if (increasing && ((!preparing && planned === undefined) || amount > target || intent.limitOrder?.quantity !== undefined))
    throw new TradeBlocked('limitReached', 'Номинал добора не подтверждён или превышает заданный лимит.');
  if (total + amount > limit) {
    const newOrder = planned !== undefined && amount > target && !intent.limitOrder
      ? 'После округления до минимума Bybit заявке нужно до' : 'Новой заявке нужно до';
    throw new TradeBlocked('limitReached',
      `${newOrder} ${formatRiskNotional(amount)} USDT. Уже занято ${formatRiskNotional(total)} USDT, общий лимит ${formatRiskNotional(limit)} USDT.`);
  }
}

export class AgentRuntime {
  #origin;
  #agentId;
  #token;
  #store;
  #adapter;
  #now;
  #wallNow;
  #log;
  #logTradeTiming;
  #timer;
  #closed = false;
  #heartbeatTask;
  #pollTask;
  #decisionTask;
  #operationTask;
  #riskTask;
  #riskConfig;
  #riskState;
  #sampleTask;
  #sample;
  #nextRisk = 0;
  #nextSample = 0;
  #lastRiskExitScope;
  #nextHeartbeat = 0;
  #nextPoll = 0;
  #heartbeatInterval = HEARTBEAT_MS;
  #pollInterval = CONTROL_POLL_MS;
  #scheduledControl = false;
  #canBundleOperations = false;
  #bundledOperations = false;
  #bundlingHeartbeat = false;
  #controlAuthority = 0;
  #nextDecision = 0;
  #decisionInterval = 10_000;
  #pollDeadline = 0;
  #leaseDeadline = 0;
  #tradeAuthorizationDeadline = 0;
  #executionSettings;
  #control;
  #stop;
  #operations = [];
  #operationQueue = [];
  #manualScopes = [];
  #entryWindowMs;
  #entryWindow;
  #onWindowEnd;
  #windowEndReported = false;
  #marketRetryUntil = 0;

  constructor({ apiOrigin, agentId, token, store, adapter, now = () => performance.now(), wallNow = Date.now, log = () => {},
    logTradeTiming = false, entryWindowMs, onWindowEnd = () => {} }) {
    const origin = new URL(apiOrigin);
    if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))
      throw new Error('Cozy API needs HTTPS or local HTTP');
    if (!uuid.test(agentId) || !token || typeof adapter?.decide !== 'function') throw new Error('Cozy agent, token and decision adapter are required');
    this.#origin = origin.origin;
    this.#agentId = agentId;
    this.#token = token;
    this.#store = store;
    this.#adapter = adapter;
    this.#now = now;
    this.#wallNow = wallNow;
    this.#log = log;
    this.#logTradeTiming = logTradeTiming === true;
    this.#stop = store.stop;
    if (entryWindowMs !== undefined && (!Number.isSafeInteger(entryWindowMs) || entryWindowMs <= 0 || typeof onWindowEnd !== 'function'))
      throw new Error('Invalid runtime entry window');
    this.#entryWindowMs = entryWindowMs;
    this.#onWindowEnd = onWindowEnd;
  }

  async #request(path, body, extraHeaders) {
    const route = path.split('?')[0];
    const requestedAt = this.#now();
    if (route === '/context' && this.#now() < this.#marketRetryUntil) {
      throw new CozyRateLimitError('market', Date.now() + this.#marketRetryUntil - this.#now());
    }
    const response = await fetch(`${this.#origin}/api/agent/v1/agents/${this.#agentId}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...extraHeaders, authorization: `Bearer ${this.#token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(MAX_HTTP_MS),
    });
    if (response.status === 429) {
      const error = await readCozyRateLimit(response, route === '/context' ? 'market' : 'api');
      if (route === '/context') {
        const scheduled = this.#adapter.liveDecisions ? this.#nextSample : this.#nextDecision;
        const nextCheck = scheduled > requestedAt ? scheduled : requestedAt + this.#decisionInterval;
        this.#marketRetryUntil = Math.max(this.#marketRetryUntil, nextCheck, this.#now() + retryDelay(error));
        this.#sample = undefined;
      }
      throw error;
    }
    if (!response.ok) {
      const message = `Cozy ${route} HTTP ${response.status}`;
      if ((route === '/heartbeat' || route === '/operations/poll') && [401, 403, 409].includes(response.status)) {
        throw new CozyControlRejection(message);
      }
      throw new Error(message);
    }
    if (response.status === 204) return undefined;
    return route.endsWith('/context') || route === '/runtime-config' ? readContextBody(response) : response.json();
  }

  #intervalWork() {
    const now = this.#now();
    const windowOpen = this.#entryWindowOpen();
    if (!windowOpen && this.#entryWindow && !this.#windowEndReported) {
      this.#windowEndReported = true;
      this.#decisionTask?.controller?.abort();
      // Let the cancelled turn settle before collecting its last usage update.
      // Heartbeats and the independent risk loop continue unchanged.
      void Promise.resolve(this.#decisionTask?.task).then(() => this.#onWindowEnd(this.#entryWindow))
        .catch(() => this.#log('Cozy entry window summary failed'));
    }
    if (now >= this.#nextHeartbeat && !this.#heartbeatTask) {
      this.#nextHeartbeat = now + this.#heartbeatInterval;
      void this.heartbeat();
    }
    if (now >= this.#nextPoll && this.#control && !this.#pollTask && !this.#bundledOperations && !this.#bundlingHeartbeat) {
      this.#nextPoll = now + this.#pollInterval;
      void this.poll();
    }
    if (this.#operationQueue.length && !this.#operationTask && (!this.#decisionTask || this.#adapter.liveDecisions)) void this.processOperations();
    if (this.#adapter.enforceRisk && now >= this.#nextRisk && this.#control?.revision && now < this.#pollDeadline) {
      this.#nextRisk = now + RISK_POLL_MS;
      void this.superviseRisk();
    }
    if (!this.#adapter.recovery && windowOpen && this.#adapter.liveDecisions && now >= Math.max(this.#nextSample, this.#marketRetryUntil) &&
        this.#control?.revision && !this.#stopped() && now < this.#pollDeadline) {
      this.#nextSample = now + this.#decisionInterval;
      void this.#sampleMarket(this.#control.revision).catch(() => this.#log('Cozy market sample unavailable'));
    }
    const canCheckAccount = this.#canCheckAccount();
    if (!this.#adapter.recovery && windowOpen && now >= this.#nextDecision && (canCheckAccount || now >= this.#marketRetryUntil) &&
        this.#control?.revision && now < this.#pollDeadline) {
      this.#nextDecision = now + this.#decisionInterval;
      void this.cycle();
    }
  }

  #entryWindowOpen() {
    if (this.#entryWindowMs === undefined) return true;
    return this.#entryWindow !== undefined && !this.#windowEndReported &&
      this.#now() < this.#entryWindow.deadline && this.#wallNow() < this.#entryWindow.endsAt;
  }

  start() {
    if (this.#closed || this.#timer) return;
    if (this.#entryWindowMs !== undefined) {
      const startedAt = this.#wallNow();
      this.#entryWindow = Object.freeze({ startedAt, endsAt: startedAt + this.#entryWindowMs,
        deadline: this.#now() + this.#entryWindowMs });
    }
    this.#intervalWork();
    this.#timer = setInterval(() => this.#intervalWork(), 250);
    return this.#entryWindow;
  }

  async close() {
    this.#closed = true;
    this.#leaseDeadline = 0;
    this.#tradeAuthorizationDeadline = 0;
    clearInterval(this.#timer);
    this.#decisionTask?.controller?.abort();
    await Promise.allSettled([this.#heartbeatTask, this.#pollTask, this.#decisionTask?.task, this.#operationTask, this.#riskTask, this.#sampleTask?.task]);
    try {
      try { await this.#adapter.close?.(); } finally { await this.#adapter.broker?.close?.(); }
    } finally {
      try { await this.#adapter.recovery?.close?.(); } finally { await this.#store.close(); }
    }
  }

  heartbeat() {
    if (this.#closed || this.#heartbeatTask) return this.#heartbeatTask;
    const authority = this.#controlAuthority;
    // HTTP dispatch order does not establish which request reads operations first in PostgreSQL.
    this.#bundlingHeartbeat = this.#canBundleOperations && !this.#pollTask;
    this.#heartbeatTask = this.#heartbeat(authority).catch((error) => {
      if (this.#closed || authority !== this.#controlAuthority) return;
      if (error instanceof CozyRateLimitError) {
        this.#nextHeartbeat = Math.max(this.#nextHeartbeat, this.#now() + retryDelay(error));
      }
      this.#leaseDeadline = 0;
      this.#tradeAuthorizationDeadline = 0;
      if (this.#bundledOperations) {
        this.#bundledOperations = false;
        this.#pollDeadline = 0;
      }
      if (this.#bundlingHeartbeat) this.#nextPoll = 0;
      if (error instanceof CozyControlRejection) this.#fenceControlAuthority();
      this.#decisionTask?.controller?.abort();
      this.#log('Cozy heartbeat failed');
    }).finally(() => {
      this.#bundlingHeartbeat = false;
      this.#heartbeatTask = undefined;
    });
    return this.#heartbeatTask;
  }

  async #heartbeat(authority) {
    const sentAt = this.#now();
    const prior = this.#control;
    const previousAck = prior && (!this.#decisionTask || prior.revision === this.#decisionTask.revision)
      ? prior.acknowledgement : undefined;
    const response = await this.#request('/heartbeat', {
      runId: this.#store.runId, acknowledgement: previousAck,
      ...marketRetryReport(prior, this.#marketRetryUntil - sentAt),
      ...(prior?.strategyPineRequired === true && this.#adapter.strategyPine === true && { strategyPine: true }),
    }, this.#bundlingHeartbeat ? { 'X-Cozy-Heartbeat-Operations': '1' } : undefined);
    if (this.#closed || authority !== this.#controlAuthority) return;
    const { command, globalPause, revision } = response;
    if (!Number.isInteger(command?.version) || typeof command?.enabled !== 'boolean' ||
        (command.stopped !== undefined && typeof command.stopped !== 'boolean') ||
        !Number.isInteger(globalPause?.version) || typeof globalPause?.paused !== 'boolean' ||
        !(revision === null || Number.isInteger(revision))) throw new Error('Invalid heartbeat');
    const acknowledgement = { commandVersion: command.version, globalPauseVersion: globalPause.version, revision };
    this.#leaseDeadline = leaseDeadline(response, sentAt, previousAck, acknowledgement);
    this.#tradeAuthorizationDeadline = tradeAuthorizationDeadline(response, sentAt, previousAck, acknowledgement);
    this.#control = { ...response, acknowledgement };
    this.#applyExecutionSettings(response.executionSettings);
    this.#applyControlSchedule(response.controlSchedule, sentAt);
    if (prior && !sameAck(prior.acknowledgement, acknowledgement)) {
      this.#decisionTask?.controller?.abort();
      this.#riskState = undefined;
      this.#nextRisk = 0;
      if (prior.revision !== revision) {
        this.#sample = undefined;
        this.#riskConfig = undefined;
        this.#nextSample = 0;
        this.#lastRiskExitScope = undefined;
        this.#clearOperationState();
        this.#nextPoll = 0;
      }
    }
    this.#canBundleOperations = response.controlProtocolVersion === 2;
    if (this.#bundlingHeartbeat && this.#canBundleOperations && response.operationState) {
      this.#bundledOperations = this.#acceptOperations(response.operationState, sentAt);
    } else if (this.#bundlingHeartbeat) {
      if (this.#bundledOperations) this.#pollDeadline = 0;
      this.#bundledOperations = false;
      this.#nextPoll = 0;
    }
  }

  #applyControlSchedule(schedule, sentAt) {
    const validPeriod = (value) => Number.isSafeInteger(value) && value >= 1_000 && value <= 3_000;
    if (!validPeriod(schedule?.heartbeatIntervalMs) || !validPeriod(schedule?.pollIntervalMs)) {
      this.#heartbeatInterval = HEARTBEAT_MS;
      this.#pollInterval = CONTROL_POLL_MS;
      return;
    }
    this.#heartbeatInterval = schedule.heartbeatIntervalMs;
    this.#pollInterval = schedule.pollIntervalMs;
    if (!this.#scheduledControl) {
      const maximum = Number.isSafeInteger(schedule.startJitterMs) ? Math.min(500, Math.max(0, schedule.startJitterMs)) : 0;
      this.#nextPoll = this.#now() + Math.floor(Math.random() * (maximum + 1));
      this.#nextHeartbeat = sentAt + this.#heartbeatInterval + Math.floor(Math.random() * (maximum + 1));
      this.#scheduledControl = true;
    }
  }

  #applyExecutionSettings(value) {
    const broker = this.#adapter.broker;
    if (typeof broker?.setExecutionSettings !== 'function') return;
    const settings = readExecutionSettings(value);
    // Absent data from an older server or malformed data must not replace the last valid policy.
    if (!settings || Object.keys(settings).every((key) => settings[key] === this.#executionSettings?.[key])) return;
    broker.setExecutionSettings(settings);
    this.#executionSettings = settings;
  }

  poll() {
    if (this.#closed || !this.#control || this.#pollTask || this.#bundledOperations || this.#bundlingHeartbeat) return this.#pollTask;
    const sentAt = this.#now();
    const revision = this.#control.revision;
    const authority = this.#controlAuthority;
    this.#pollTask = this.#request('/operations/poll', { runId: this.#store.runId }).then((response) => {
      if (!this.#closed && authority === this.#controlAuthority && this.#control?.revision === revision) {
        this.#acceptOperations(response, sentAt);
      }
    }).catch((error) => {
      if (this.#closed || authority !== this.#controlAuthority) return;
      if (error instanceof CozyControlRejection) this.#fenceControlAuthority();
      else if (this.#control?.revision !== revision) return;
      if (error instanceof CozyRateLimitError) {
        this.#nextPoll = Math.max(this.#nextPoll, this.#now() + retryDelay(error));
      }
      this.#pollDeadline = 0;
      this.#decisionTask?.controller?.abort();
      this.#log('Cozy operation poll failed');
    }).finally(() => { this.#pollTask = undefined; });
    return this.#pollTask;
  }

  #fenceControlAuthority() {
    this.#controlAuthority++;
    this.#leaseDeadline = 0;
    this.#tradeAuthorizationDeadline = 0;
    this.#clearOperationState();
  }

  #clearOperationState() {
    this.#pollDeadline = 0;
    this.#operations = [];
    this.#operationQueue = [];
    this.#manualScopes = [];
  }

  #acceptOperations({ operations, manualScopes }, sentAt) {
    if (this.#now() >= sentAt + CONTROL_VALID_MS) {
      this.#pollDeadline = 0;
      this.#nextPoll = 0;
      this.#decisionTask?.controller?.abort();
      return false;
    }
    if (!Array.isArray(operations) || !Array.isArray(manualScopes) || manualScopes.some((scope) => !hasScope(scope)) ||
        operations.some(({ id, type, status, scope }) => !uuid.test(id) || !OPERATIONS.includes(type) ||
          !['pending', 'acknowledged', 'uncertain'].includes(status) || (['takeover', 'handback', 'resolveRecovery'].includes(type) && !hasScope(scope))))
      throw new Error('Invalid operation poll');
    this.#operations = operations;
    this.#operationQueue = operations;
    this.#manualScopes = manualScopes;
    this.#pollDeadline = sentAt + CONTROL_VALID_MS;
    if (operations.some(({ type }) => type !== 'preview')) this.#decisionTask?.controller?.abort();
    return true;
  }

  cycle() {
    if (this.#adapter.recovery) return this.superviseRisk();
    const canCheckAccount = this.#canCheckAccount();
    if (this.#closed || !this.#entryWindowOpen() || this.#decisionTask || this.#operationTask ||
        !this.#control?.revision || (!canCheckAccount && this.#now() < this.#marketRetryUntil)) return;
    const revision = this.#control.revision;
    const controller = this.#adapter.liveDecisions ? new AbortController() : undefined;
    const signal = controller && AbortSignal.any([controller.signal, AbortSignal.timeout(LIVE_MODEL_MS)]);
    const task = (signal ? this.#liveCycle(revision, signal, controller.signal) : this.#cycle(revision)).catch(() => {
      if (!signal?.aborted) this.#log('Cozy decision cycle failed');
    })
      .finally(() => { this.#decisionTask = undefined; });
    this.#decisionTask = { task, revision, controller };
    return task;
  }

  #canTrade(revision) {
    return !this.#closed && this.#control?.revision === revision && !this.#stopped() &&
      this.#now() < Math.min(this.#pollDeadline, this.#tradeAuthorizationDeadline);
  }

  #canCheckAccount() {
    return this.#adapter.liveDecisions && (this.#adapter.accountRuleExits === true ||
      (this.#riskConfig?.revision === this.#control?.revision && allowsRestingLimits(this.#riskConfig?.config)));
  }

  #assertLiveWrite(revision, intent) {
    if (!this.#canTrade(revision))
      throw new TradeBlocked('tradeNotAuthorized', 'Не подтверждён действующий торговый допуск для этой ревизии.');
    if (this.#operationTask || this.#manualScopes.some((scope) => sameScope(scope, intent)) ||
        this.#operations.some(({ type, scope }) => (type !== 'preview' && isEntry(intent.action)) || sameScope(scope, intent)))
      throw new TradeBlocked('entryPaused', 'Ручное управление или операция пользователя временно блокирует действие агента.');
    if (this.#adapter.recovery && !this.#adapter.recovery.canWrite(intent))
      throw new TradeBlocked('accountUncertain', 'Требуется сверка состояния стратегии для этого слота.');
    if (isEntry(intent.action) && (!this.#entryWindowOpen() || !this.#control.command.enabled || this.#control.globalPause.paused || this.#now() >= this.#leaseDeadline))
      throw new TradeBlocked('entryPaused', 'Новые входы на паузе или срок разрешения на вход истёк.');
  }

  #currentRisk(revision) {
    const state = this.#riskState;
    const age = this.#now() - state?.observedAt;
    return state?.revision === revision && age >= 0 && age <= RISK_AGE_MS ? state : undefined;
  }

  #assess(config, account) {
    const manualScopes = this.#adapter.recovery?.withHolds?.(this.#manualScopes, account) ?? this.#manualScopes;
    return assessPositionRisk({ config, account, agentId: this.#agentId, nowMs: this.#wallNow(), manualScopes });
  }

  superviseRisk() {
    const revision = this.#control?.revision;
    if (this.#riskTask || !this.#adapter.enforceRisk || !revision || !this.#canTrade(revision) || this.#operationTask) return this.#riskTask;
    this.#riskTask = this.#superviseRisk(revision).catch(() => {
      this.#riskState = undefined;
      this.#log('Cozy position risk check failed');
    }).finally(() => { this.#riskTask = undefined; });
    return this.#riskTask;
  }

  async #readRuntimeConfig(revision) {
    if (this.#riskConfig?.revision === revision) return this.#riskConfig.config;
    const current = await this.#request('/runtime-config');
    if (this.#closed || this.#stopped() || this.#control?.revision !== revision || current?.agentId !== this.#agentId ||
        current.revision !== revision || current.config?.mode !== 'trade') return;
    this.#riskConfig = { revision, config: current.config };
    return current.config;
  }

  #snapshot(revision, config, scope) {
    return this.#adapter.broker.snapshot({ config, ...(scope && { scope }), report: (event) =>
      this.#recordTrade(event.revision ?? revision, event.decisionId, event.symbol, event, reconciliationEventId(event)) });
  }

  #withdrawalReason(revision, order) {
    if (order.withdrawIncrease) return 'Не подтверждена исходная позиция для добора.';
    if (!this.#control.command.enabled || this.#control.globalPause.paused) return 'Новые входы на паузе.';
    if (!this.#entryWindowOpen()) return 'Окно новых входов истекло.';
    if (Number.isSafeInteger(order.revision) && order.revision !== revision) return 'Опубликована новая ревизия стратегии.';
  }

  async #withdrawRestingEntry(revision, config, account, closingScope) {
    if (!this.#canTrade(revision) || this.#operationTask || !hasVerifiedOrders(account) ||
        typeof this.#adapter.broker.cancelOrder !== 'function') return;
    const order = account.orders.find((row) => isOwnedResting(row, this.#agentId) && row.reduceOnly === false &&
      !sameScope(closingScope, row) && !this.#manualScopes.some((scope) => sameScope(scope, row)) && this.#withdrawalReason(revision, row));
    if (!order) return;
    await this.#cancelWorkingLimit(revision, config, {
      action: 'cancel', symbol: order.symbol, positionIdx: order.positionIdx, orderId: order.orderId,
      reason: this.#withdrawalReason(revision, order),
    }, { canCancel: () => Boolean(this.#withdrawalReason(revision, order)) });
  }

  async #superviseRisk(revision) {
    const config = await this.#readRuntimeConfig(revision);
    if (!config || !this.#canTrade(revision)) return;
    const broker = this.#adapter.broker;
    if (!readPositionRiskLimits(config) || broker?.environment !== config.environment || typeof broker.snapshot !== 'function') {
      this.#riskState = undefined;
      return;
    }
    const recovery = this.#adapter.recovery;
    const commandVersion = this.#control.command.version;
    const authority = this.#controlAuthority;
    const valid = () => this.#canTrade(revision) && !this.#operationTask && this.#control.command.version === commandVersion &&
      this.#controlAuthority === authority;
    if (recovery) {
      await this.#retryRecoveryClearances(config, valid);
      if (!valid() || !await recovery.reconcile({ control: { runId: this.#store.runId, revision, commandVersion }, config,
        manualScopes: this.#manualScopes, valid, publish: (data) => this.#request('/recovery', data) })) return;
    }
    const observedAt = this.#now();
    const accountAsOfMs = this.#wallNow();
    const account = await this.#snapshot(revision, config);
    if (!this.#canTrade(revision)) return;
    const assessment = this.#assess(config, account);
    this.#riskState = { revision, observedAt, accountAsOfMs, account, ...assessment };
    if (recovery) return this.#runRecoveredStrategy(revision, config, account, assessment, valid);
    if (!assessment.exits.length) return this.#withdrawRestingEntry(revision, config, account);
    this.#decisionTask?.controller?.abort();
    // Let operator interventions take precedence for the same scope. The next
    // poll may attest a still-open remainder after a partial IOC.
    const queue = assessment.exits.filter((candidate) => !this.#operations.some(({ scope }) => sameScope(scope, candidate)));
    const last = queue.findIndex((candidate) => sameScope(candidate, this.#lastRiskExitScope));
    const exit = queue[(last + 1) % queue.length];
    if (!exit) return this.#withdrawRestingEntry(revision, config, account);
    if (this.#operationTask || this.#now() - observedAt > RISK_AGE_MS) return;
    const { symbol, positionIdx, reason } = exit;
    this.#lastRiskExitScope = { symbol, positionIdx };
    const id = randomUUID();
    const intent = { action: 'close', symbol, positionIdx, reduceOnly: true };
    const onTiming = this.#beginTradeTiming(revision, id, symbol, 'close');
    // The broker journals the intent durably. A slow Cozy journal must not
    // postpone dispatching an authorized protective exit.
    const explanation = reason === 'riskLossLimit' ? `Защитный выход — достигнут лимит убытка ${config.limits.maxLossUsdt} USDT.`
      : `Защитный выход — достигнуто максимальное время удержания ${config.limits.maxHoldSeconds} с.`;
    const recorded = this.#journal(revision, { id, kind: 'decision', status: 'close', symbol, reason, explanation }).catch(() => {});
    try {
      this.#assertLiveWrite(revision, intent);
      const prepared = await this.#snapshot(revision, config, { symbol, positionIdx });
      const authorize = (current = prepared) => {
        this.#assertLiveWrite(revision, intent);
        authorizeAccount(current, config, intent, this.#agentId);
        if (!this.#assess(config, current).exits.some((row) => sameScope(row, intent))) throw new TradeBlocked('riskDataUnavailable');
      };
      authorize();
      await broker.submit({ intent, config, revision, decisionId: id, authorize, ...(onTiming && { onTiming }),
        report: async (result) => { await recorded; await this.#recordTrade(revision, id, symbol, result); } });
    } catch (error) { await recorded; await this.#recordTradeFailure(revision, id, symbol, error); }
    finally { await recorded; }
    await this.#withdrawRestingEntry(revision, config, account, intent);
  }

  async #retryRecoveryClearances(config, valid) {
    const recovery = this.#adapter.recovery;
    for (const { scope, ...payload } of recovery.pendingClearances?.() ?? []) {
      if (!valid()) return;
      if (payload.revision !== this.#control.revision || payload.commandVersion !== this.#control.command.version) continue;
      try {
        const proof = await recovery.proveClear(config, scope);
        if (!valid() || !proof.complete || proof.unresolved || !proof.flat || proof.workingOrders) continue;
        const result = await this.#request(`/operations/${payload.operationId}/result`, {
          runId: this.#store.runId, status: 'completed', result: { orders: [], positions: [] },
        });
        if (valid() && result?.operation?.id === payload.operationId && result.operation.status === 'completed' &&
            await recovery.clear(scope, payload, config, valid)) this.#refreshRecoveryControls();
      } catch { /* An unresolved acknowledgement remains durable for the next recovery. */ }
    }
  }

  #refreshRecoveryControls() {
    // A completed handback can remove a remote manual scope. Wait for a new
    // control snapshot before classifying it from the previously polled list.
    this.#pollDeadline = 0;
    this.#nextPoll = 0;
    this.#nextHeartbeat = 0;
  }

  async #runRecoveredStrategy(revision, config, account, assessment, valid) {
    if (!valid()) return;
    const recovery = this.#adapter.recovery;
    const broker = this.#adapter.broker;
    const entriesAllowed = () => this.#entryWindowOpen() && this.#control.command.enabled && !this.#control.globalPause.paused &&
      this.#now() < this.#leaseDeadline && assessment.canOpen && !assessment.exits.length;
    const signal = AbortSignal.timeout(12_000);
    let context = { config, revision }, sourceAllowed = () => false;
    const checkedAt = this.#now();
    if (checkedAt >= this.#nextDecision && this.#now() >= this.#marketRetryUntil) {
      this.#nextDecision = checkedAt + this.#decisionInterval;
      try {
        const fresh = await this.#request('/context');
        if (fresh.agentId === this.#agentId && fresh.revision === revision) {
          const [source] = marketScopes(fresh);
          context = fresh;
          sourceAllowed = () => freshRows(source.market, this.#now() - checkedAt)
            .some((row) => row.symbol === 'ETHUSDT' && row.metrics.current_price > 0);
        }
      } catch { /* Account supervision still runs when the screener is down. */ }
    }
    const plan = await recovery.decide({ config, revision, context, entriesAllowed: entriesAllowed(), sourceAllowed: sourceAllowed(),
      now: this.#wallNow, valid, signal, riskExit: assessment.exits[0],
      symbolOccupied: [...(account.positions ?? []), ...(account.orders ?? [])].some(({ symbol }) => symbol === 'ETHUSDT'),
      withdrawEntries: !this.#entryWindowOpen() || !this.#control.command.enabled || this.#control.globalPause.paused });
    if (!plan || !valid() || signal.aborted) return;
    const { scope, proposal, verifyPine } = plan;
    const { request } = proposal;
    const action = { enter: 'open', take_profit: 'close', exit: 'close', cancel: 'cancel' }[proposal.action];
    const usesLimit = proposal.action === 'enter' || proposal.action === 'take_profit';
    if (!action || !hasScope(scope) || !recovery.canWrite(scope)) return;
    const strategyCheck = recovery.checkFor(scope);
    if (!strategyCheck || (usesLimit && !allowsRestingLimits(config))) return;
    const verify = () => {
      if (!valid() || signal.aborted || (action === 'open' && (!entriesAllowed() || !sourceAllowed() || verifyPine?.() !== true)))
        throw new TradeBlocked('tradeNotAuthorized', 'Данные или допуск для решения Блока 58 больше не действуют.');
      this.#assertLiveWrite(revision, { ...scope, action });
    };
    try { verify(); } catch { return; }
    let limitOrder;
    if (usesLimit) {
      limitOrder = await broker.strategyLimitTerms?.({ config, symbol: scope.symbol, side: request.side,
        price: request.price, quantity: request.quantity });
      if (!limitOrder || !valid()) return;
    }
    const stored = recovery.stage(scope, proposal);
    if (stored?.staged !== true) return;
    const id = stored?.decisionId;
    if (!uuid.test(id ?? '')) throw new Error('Invalid durable strategy decision');
    const { symbol, positionIdx } = scope;
    let note;
    try {
      verify();
      note = this.#journal(revision, { id, kind: 'decision', status: action === 'cancel' ? 'hold' : action,
        symbol, reason: 'strategy', explanation: `Блок 58 · ${proposal.cause ?? proposal.action}` });
      if (action === 'cancel') {
        const orders = account?.orders?.filter((row) => sameScope(row, scope) && row.orderId === request.orderId &&
          row.orderLinkId === request.orderLinkId && isOwnedResting(row, this.#agentId));
        if (orders?.length !== 1) throw new TradeBlocked('accountUncertain');
        const outcome = await broker.cancelOrder({ order: orders[0], operationId: id, config, revision, authorize: verify, strategyCheck });
        await note;
        return await this.#reportImmediateTrade(revision, id, symbol, { ...outcome, orderId: request.orderId, orderLinkId: request.orderLinkId });
      }
      const intent = { action, symbol, positionIdx, ...(limitOrder && { limitOrder }), ...(action === 'open' ?
        { side: request.side, notionalUsdt: config.limits.entryNotionalUsdt } : { reduceOnly: true }) };
      authorizeAccount(account, config, intent, this.#agentId, undefined, true);
      await broker.submit({ intent, decisionId: id, revision, config, strategyCheck,
        authorize: (current, planned) => {
          verify();
          authorizeAccount(current, config, intent, this.#agentId, planned);
          const updated = this.#assess(config, current);
          if (action === 'open' && !updated.canOpen) throw new TradeBlocked('riskDataUnavailable');
          if (action === 'close' && proposal.cause === 'risk' && !updated.exits.some((row) => sameScope(row, scope)))
            throw new TradeBlocked('riskDataUnavailable');
        },
        report: async (result) => { await note; await this.#reportImmediateTrade(revision, id, symbol, result); } });
    } catch (error) { await note; await this.#recordTradeFailure(revision, id, symbol, error); }
  }

  async #exactMarket(revision, source, symbol) {
    const query = new URLSearchParams({ symbol });
    if (source.name !== undefined) query.set('screener', source.name);
    const result = await this.#request(`/context?${query}`);
    if (result.agentId !== this.#agentId || result.revision !== revision || this.#control?.revision !== revision) return;
    const [{ market }] = marketScopes(result, source.name);
    const rows = market.rows.filter((row) => row.symbol === symbol);
    if (rows.length === 1) return { market, row: rows[0] };
  }

  #sampleMarket(revision) {
    if (this.#sampleTask?.revision === revision) return this.#sampleTask.task;
    const task = this.#loadMarketSample(revision).finally(() => {
      if (this.#sampleTask?.task === task) this.#sampleTask = undefined;
    });
    this.#sampleTask = { task, revision };
    return task;
  }

  async #loadMarketSample(revision) {
    const requestedAt = this.#now();
    let context;
    if (this.#adapter.fullScreener === true) {
      const config = await this.#readRuntimeConfig(revision);
      if (!config) return;
      const collect = this.#adapter.strategyScreeners === true ? collectStrategyMarkets : collectDynamicsMarket;
      context = await collect({ agentId: this.#agentId, revision, config, readPage: ({ screener, offset, limit }) => {
        const query = new URLSearchParams({ offset, limit });
        if (screener !== undefined) query.set('screener', screener);
        return this.#request(`/context?${query}`);
      } });
    } else context = await this.#request('/context');
    if (this.#closed || context.agentId !== this.#agentId || context.revision !== revision || this.#control.revision !== revision ||
        context.config?.mode !== 'trade' || this.#stopped()) return;
    const scopes = marketScopes(context);
    const originalCandidates = new Set(scopes.flatMap((source) => source.market.rows.map(({ symbol }) => symbolSourceKey(source, symbol))));
    const interval = context.config.checkIntervalSeconds;
    if (Number.isSafeInteger(interval) && interval >= 1 && interval <= 3_600) this.#decisionInterval = interval * 1_000;
    const account = this.#currentRisk(revision)?.account;
    if (this.#adapter.fullScreener !== true && account?.ready && Array.isArray(account.positions)) {
      const source = scopes[0];
      const missing = [...new Set(account.positions.filter((row) => row.ownerAgentId === this.#agentId && hasScope(row) &&
        !originalCandidates.has(symbolSourceKey(source, row.symbol))).map(({ symbol }) => symbol))].slice(0, 4);
      const extra = await Promise.allSettled(missing.map((symbol) => this.#exactMarket(revision, source, symbol)));
      for (const result of extra) {
        if (result.status !== 'fulfilled' || !result.value) continue;
        const { row, market } = result.value;
        // Keep per-row sources. Do not mix in a row from an older/stale market-wide snapshot.
        if (market.snapshotStatus === 'fresh' && market.asOfMs >= source.market.asOfMs) source.market.rows.push(row);
      }
    }
    if (this.#closed || this.#control.revision !== revision || this.#stopped()) return;
    this.#adapter.sample?.({ context, account, nowMs: this.#wallNow() });
    const sample = { context, scopes, account, originalCandidates, requestedAt, revision };
    this.#sample = sample;
    return sample;
  }

  async #liveCycle(revision, signal, cancellation) {
    if (this.#stopped()) return;
    const recent = this.#sample;
    const accountRuleExits = this.#adapter.accountRuleExits === true;
    const canCheckAccount = this.#canCheckAccount();
    let sample;
    try { sample = this.#now() < this.#marketRetryUntil ? undefined :
      recent?.revision === revision && this.#now() - recent.requestedAt < 1_000 ? recent : await this.#sampleMarket(revision); }
    catch (error) { if (!canCheckAccount) throw error; }
    if (signal.aborted || !this.#entryWindowOpen()) return;
    const config = sample?.context.config ?? (canCheckAccount && this.#riskConfig?.revision === revision ? this.#riskConfig.config : undefined);
    if (!config) return;
    const context = sample?.context ?? { agentId: this.#agentId, revision, config };
    const risk = this.#currentRisk(revision);
    const account = risk?.account ?? (accountRuleExits ? undefined : sample?.account);
    const entryAuthorized = Boolean(sample) && !account?.entriesBlocked && this.#adapter.enforceRisk === true && readPositionRiskLimits(config) !== undefined &&
      risk?.canOpen === true && this.#canTrade(revision) &&
      this.#now() < this.#leaseDeadline && this.#control.command.enabled && !this.#control.globalPause.paused;
    const slotLimit = entryAuthorized && ((accountRuleExits && this.#adapter.fullScreener === true) || readScaleIn(config)) ?
      entrySlotReason(account, config, this.#agentId) : undefined;
    const openingsAllowed = entryAuthorized && slotLimit === undefined;
    const entriesAllowed = openingsAllowed || (entryAuthorized && Boolean(account?.positions?.some((position) =>
      position.ownerAgentId === this.#agentId && canIncrease(position, config, revision, this.#wallNow()) &&
      !this.#manualScopes.some((row) => sameScope(row, position)) && !account.orders.some((row) => sameScope(row, position)))));
    const exposure = readScaleIn(config) ? accountExposure(account, config, this.#agentId) : undefined;
    let proposal, modelStartedAt, modelTotalTokens;
    try { proposal = await this.#adapter.decide({ purpose: 'live', context, account, accountAsOfMs: risk?.accountAsOfMs,
      manualScopes: this.#manualScopes, signal, entriesAllowed, openingsAllowed, ...(exposure && { exposure }),
      onModelStart: () => { modelStartedAt ??= this.#now(); },
      onModelUsage: (count) => {
        if (Number.isSafeInteger(count) && count >= (modelTotalTokens ?? 0) && count <= 10_000_000) modelTotalTokens = count;
      },
    }); }
    catch (error) { if (!signal.aborted) throw error; }
    const elapsed = Math.round(this.#now() - modelStartedAt);
    const modelTelemetry = {
      ...(Number.isSafeInteger(elapsed) && elapsed >= 0 && elapsed <= 3_600_000 && { modelDurationMs: elapsed }),
      ...(modelTotalTokens !== undefined && { modelTotalTokens }),
    };
    if (this.#closed || !this.#entryWindowOpen() || this.#control.revision !== revision || this.#stopped()) return;
    if (signal.aborted) {
      // The combined signal keeps the first abort reason even if a control change later cancels this turn.
      if (signal.reason?.name === 'TimeoutError' && !cancellation.aborted) {
        await this.#journal(revision, {
          kind: 'decision', status: 'wait', reason: 'strategy', explanation: 'Модель не ответила за отведённое время.',
          ...modelTelemetry,
        });
      }
      return;
    }
    if (!ACTIONS.includes(proposal?.action)) return;
    const { action, symbol, direction, screener, setup } = proposal;
    if (proposal.limitOrder !== undefined || action === 'cancel' || action === 'reduce') {
      if (!allowsRestingLimits(config)) return;
    }
    if (action === 'cancel') {
      if (hasScope(proposal) && validId(proposal.orderId, 64) && proposal.limitOrder === undefined)
        await this.#cancelWorkingLimit(revision, config, proposal, { signal });
      return;
    }
    const limitOrder = proposal.limitOrder === undefined ? undefined : readLimitOrder(proposal.limitOrder);
    if ((proposal.limitOrder !== undefined && (!limitOrder || !SUBMIT_ACTIONS.includes(action))) ||
        (action === 'reduce' && !limitOrder?.quantity)) return;
    const reason = journalExplanation(proposal.reason);
    const explanation = slotLimit && (action === 'wait' || action === 'hold') ?
      [reason?.slice(0, 499 - slotLimit.length).trimEnd(), slotLimit].filter(Boolean).join(' ') : reason;
    const id = randomUUID();
    const onTiming = SUBMIT_ACTIONS.includes(action) && SYMBOL.test(symbol ?? '') ?
      this.#beginTradeTiming(revision, id, symbol, action) : undefined;
    await this.#journal(revision, {
      id, kind: 'decision', status: action, symbol: SYMBOL.test(symbol ?? '') ? symbol : undefined, reason: 'strategy',
      explanation: journalExplanation(explanation),
      ...modelTelemetry,
    });
    if (!SUBMIT_ACTIONS.includes(action) || !SYMBOL.test(symbol ?? '') || !['long', 'short'].includes(direction)) return;
    const broker = this.#adapter.broker;
    const desiredSide = direction === 'long' ? 'Buy' : 'Sell';
    const accountExit = accountRuleExits && action === 'close' && Array.isArray(proposal.requiredMetrics) &&
      proposal.requiredMetrics.length === 0;
    try {
      if (!this.#adapter.enforceRisk || !readPositionRiskLimits(config) || broker?.environment !== config.environment)
        throw new TradeBlocked('riskDataUnavailable', 'Не подтверждены настройки риск-контроля или среда брокера.');
      if (action === 'open' && slotLimit) throw new TradeBlocked('limitReached', slotLimit);
      if (isEntry(action) && !entriesAllowed)
        throw new TradeBlocked('riskDataUnavailable', 'На момент решения рантайм не подтвердил разрешение на новые входы.');
      if (signal.aborted || !this.#canTrade(revision))
        throw new TradeBlocked('tradeNotAuthorized', 'Торговый допуск для этого решения больше не действует.');
      const entryPriceDeltaPct = action === 'open' ? proposal.entryPriceDeltaPct : undefined;
      if (entryPriceDeltaPct !== undefined &&
          (!Number.isFinite(entryPriceDeltaPct) || entryPriceDeltaPct === 0 || Math.abs(entryPriceDeltaPct) > 1e6)) {
        throw new TradeBlocked('dataStale', 'Не подтверждена исходная амплитуда изменения цены для входа.');
      }
      const refreshEntry = isEntry(action) && this.#adapter.refreshF7Entry ?
        () => this.#adapter.refreshF7Entry(proposal) : undefined;
      const verifyDecision = (atDispatch = false, current, accountAsOfMs) => {
        let rejection;
        if (this.#adapter.revalidateDecision?.(proposal, { ...(atDispatch && { atDispatch }),
          ...(action === 'increase' && current && { account: current, accountAsOfMs }),
          onRejection: (detail) => { rejection ??= detail; } }) !== true)
          throw new TradeBlocked('dataStale', rejection ?? 'Cozy не подтвердил данные, на которых основано решение.');
      };
      if (accountExit) {
        if (!hasScope(proposal) || proposal.exposedSide !== desiredSide)
          throw new TradeBlocked('accountUncertain', 'В решении о закрытии не подтверждены сторона и слот позиции.');
      } else {
        const scopes = sample?.scopes ?? [];
        const source = config.screenerConfigs === undefined && screener === 'Скринер' ? scopes[0] : findScope(scopes, screener);
        if (!source) throw new TradeBlocked('dataStale', 'Не найдена выборка скринера, на которой основано решение.');
        if (isEntry(action) && !sample.originalCandidates.has(symbolSourceKey(source, symbol)))
          throw new TradeBlocked('dataStale', 'Тикер отсутствовал в исходной выборке скринера.');
        verifyDecision();
      }
      const verifyPineBeforeSending = isEntry(action) && Array.isArray(config.customIndicators) && config.customIndicators.length > 0;
      const matches = action !== 'open' ? account?.positions?.filter((row) => row.ownerAgentId === this.#agentId &&
        row.symbol === symbol && row.side === desiredSide && ((!accountExit && action !== 'increase') || sameScope(row, proposal))) : undefined;
      let scopeRejection;
      const scope = action === 'open' ?
        await broker.resolveScope?.({ config, symbol, direction, onRejection: (detail) => { scopeRejection ??= detail; } }) :
        matches?.length === 1 ? matches[0] : undefined;
      if (!hasScope(scope) || scope.symbol !== symbol)
        throw new TradeBlocked('accountUncertain', scopeRejection ?? (action === 'open'
          ? 'Не удалось подтвердить режим и нужную сторону позиции по этому тикеру.'
          : 'Не найдена однозначно подтверждённая позиция агента для этой операции.'));
      const intent = { action, symbol, positionIdx: scope.positionIdx,
        ...(limitOrder && { limitOrder }),
      ...(isEntry(action) ? { side: desiredSide,
        notionalUsdt: action === 'increase' ? readScaleIn(config)?.notionalUsdt : config.limits.entryNotionalUsdt,
        ...(entryPriceDeltaPct !== undefined && { entryPriceDeltaPct }),
        ...(action === 'open' && ['continuation', 'reversal'].includes(setup) && { entrySetup: setup }) } : {
        reduceOnly: true, ...(accountExit && proposal.profitExit !== undefined && { profitExit: proposal.profitExit }),
      }) };
      this.#assertLiveWrite(revision, intent);
      const preparedAtMs = this.#wallNow();
      const prepared = await this.#snapshot(revision, config, { symbol, positionIdx: scope.positionIdx });
      let submissionAtMs;
      // F7 entries additionally require a strict receipt from the broker's final preflight.
      const checkAuthorization = (current, planned, preparing) => {
        if (signal.aborted || !this.#entryWindowOpen())
          throw new TradeBlocked('tradeNotAuthorized', 'Решение отменено или истекло торговое окно.');
        this.#assertLiveWrite(revision, intent);
        if (verifyPineBeforeSending || refreshEntry || action === 'increase')
          verifyDecision(Boolean(!preparing && (refreshEntry || action === 'increase')), current, preparing ? preparedAtMs : submissionAtMs);
        authorizeAccount(current, config, intent, this.#agentId, planned, preparing);
        if (action === 'increase') checkIncrease(scope, current, intent, config, revision, this.#wallNow());
        if (isEntry(action) && (!this.#assess(config, current).canOpen || this.#currentRisk(revision)?.exits.length))
          throw new TradeBlocked('riskDataUnavailable', 'Риск-контроль не разрешил новый вход при текущем состоянии счёта.');
        if (!isEntry(action) && !current.positions.some((row) =>
          limitOrder ? samePosition(scope, row) : sameScope(row, intent) && row.ownerAgentId === this.#agentId && row.side === desiredSide))
          throw new TradeBlocked('accountUncertain', 'Позиция агента для закрытия больше не подтверждается в снимке счёта.');
        if (accountExit) {
          let rejection;
          // Bybit prepares a new account snapshot for dispatch. Charge its entire queue and request time to freshness.
          const accountAsOfMs = current === prepared ? preparedAtMs : submissionAtMs;
          if (this.#adapter.revalidateAccountExit?.(proposal, { account: current, accountAsOfMs, nowMs: this.#wallNow(),
            manualScopes: this.#manualScopes, onRejection: (detail) => { rejection ??= detail; } }) !== true)
            throw new TradeBlocked('riskDataUnavailable', rejection ?? 'Cozy не подтвердил условие выхода по актуальным данным позиции.');
        }
      };
      checkAuthorization(prepared, undefined, true);
      const authorize = (current = prepared, planned) => checkAuthorization(current, planned);
      submissionAtMs = this.#wallNow();
      await broker.submit({ intent, config, revision, decisionId: id, authorize, ...(refreshEntry && { refreshEntry }), ...(onTiming && { onTiming }),
        report: (result) => this.#reportImmediateTrade(revision, id, symbol, result) });
    } catch (error) { await this.#recordTradeFailure(revision, id, symbol, error); }
  }

  #beginTradeTiming(revision, decisionId, symbol, action) {
    if (!this.#logTradeTiming) return;
    const format = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ?
      new Date(value).toISOString() : undefined;
    const emit = ({ stage, atMs, lastAtMs, orderId, orderLinkId }) => {
      const bybitClock = stage === 'orderbook' || stage === 'execution';
      const time = stage === 'execution' && atMs === null ? null : format(atMs);
      if ((!bybitClock && stage !== 'decision' && stage !== 'submission') || time === undefined) return;
      const lastTime = stage === 'execution' && atMs !== null && lastAtMs >= atMs ? format(lastAtMs) : undefined;
      try {
        this.#log(JSON.stringify({ event: 'trade-timing', agentId: this.#agentId, revision, decisionId, symbol, action,
          stage, clock: bybitClock ? 'bybit' : 'local', time, lastTime,
          orderId: validId(orderId, 64), orderLinkId: validId(orderLinkId, 36) }));
      } catch { /* Diagnostics do not gate trading. */ }
    };
    emit({ stage: 'decision', atMs: this.#wallNow() });
    return emit;
  }

  #reportImmediateTrade(revision, decisionId, symbol, result) {
    const eventId = result.filledQuantity !== undefined && validId(result.orderId, 64) ?
      reconciliationEventId({ ...result, decisionId }) : undefined;
    return this.#recordTrade(revision, decisionId, symbol, result, eventId);
  }

  async #recordTrade(revision, decisionId, symbol, { status, orderId, orderLinkId, explanation }, eventId) {
    if (!TRADE_STATUSES.includes(status)) throw new Error('Invalid exchange report');
    const detail = journalExplanation(explanation);
    const failure = ['rejected', 'uncertain'].includes(status);
    if (detail && !failure) this.#log(`Bybit ${symbol} ${status}. ${detail}`);
    const delivered = await this.#journal(revision, { ...(eventId && { id: eventId }), kind: 'trade', status, symbol, decisionId,
      orderId: validId(orderId, 64), orderLinkId: validId(orderLinkId, 36),
      ...(failure && { explanation: detail }) });
    if (eventId && !delivered) throw new Error('Bybit reconciliation event was not delivered');
  }

  async #recordTradeFailure(revision, decisionId, symbol, error) {
    if (error instanceof TradeBlocked) await this.#journal(revision, {
      kind: 'block', status: 'blocked', symbol, reason: error.message, decisionId, explanation: journalExplanation(error.explanation),
    });
    else await this.#recordTrade(revision, decisionId, symbol, { status: 'uncertain',
      explanation: 'Cozy не получил подтверждённый итог от брокера. Это не подтверждённый отказ Bybit.' });
  }

  async #cycle(revision) {
    if (this.#stopped()) return;
    const requestedAt = this.#now();
    const context = await this.#request('/context');
    if (context.agentId !== this.#agentId || context.revision !== revision || this.#control.revision !== revision) return;
    const { config } = context;
    const scopes = marketScopes(context);
    if (Number.isInteger(config.checkIntervalSeconds) && config.checkIntervalSeconds >= 1 && config.checkIntervalSeconds <= 3_600) {
      this.#decisionInterval = config.checkIntervalSeconds * 1_000;
      this.#nextDecision = requestedAt + this.#decisionInterval;
    }
    const broker = this.#adapter.broker;
    const account = broker?.environment === config.environment && typeof broker.snapshot === 'function' ?
      await this.#snapshot(revision, config) : undefined;
    const bySymbol = new Map();
    const marketForSymbol = async (symbol, screener) => {
      if (!SYMBOL.test(symbol)) throw new Error('Invalid Cozy market symbol');
      const source = findScope(scopes, screener === undefined ? undefined : screenerName.parse(screener));
      if (!source) throw new Error('Unknown Cozy screener');
      const query = new URLSearchParams({ symbol });
      if (source.name !== undefined) query.set('screener', source.name);
      const startedAt = this.#now();
      const response = await this.#request(`/context?${query}`);
      if (response.agentId !== this.#agentId || response.revision !== revision) return undefined;
      const [{ market }] = marketScopes(response, source.name);
      bySymbol.set(symbolSourceKey(source, symbol), { market, startedAt });
      return freshRows(market, this.#now() - startedAt).find((row) => row.symbol === symbol);
    };
    const decision = readDecision(await this.#adapter.decide({
      purpose: 'live', context: structuredClone(context), account: structuredClone(account), marketForSymbol,
      ...freshInput(scopes, this.#now() - requestedAt),
      entriesAllowed: this.#control.command.enabled && !this.#control.globalPause.paused &&
        this.#now() < Math.min(this.#leaseDeadline, this.#tradeAuthorizationDeadline),
    }));
    const id = randomUUID();
    const { action, symbol, positionIdx, screener } = decision;
    if (action === 'cancel') {
      await this.#cancelWorkingLimit(revision, config, decision);
      return;
    }
    const source = (screener !== undefined || scopes.length === 1) ? findScope(scopes, screener) : undefined;
    const candidate = source?.market.rows.find((row) => row.symbol === symbol);
    const additional = source && bySymbol.get(symbolSourceKey(source, symbol));
    const observations = candidate ? { market: source.market, row: candidate, time: requestedAt } : additional && {
      market: additional.market,
      row: additional.market.rows.find((row) => row.symbol === symbol),
      time: additional.startedAt,
    };
    const metrics = new Set(decision.requiredMetrics ?? []);
    if (isEntry(action) && source) {
      metrics.add('current_price');
      for (const { metric } of source.config.filters) metrics.add(metric);
      const sortMetric = source.config.sort?.metric;
      if (sortMetric && sortMetric !== 'symbol') metrics.add(sortMetric);
    }
    const observedAt = observations?.market.asOfMs;
    await this.#journal(revision, {
      id, kind: 'decision', status: action, symbol, reason: 'strategy',
      explanation: journalExplanation(decision.reason),
      ...(Number.isFinite(observedAt) && observedAt <= this.#wallNow() ? { observedAt: new Date(observedAt).toISOString() } : {}),
    });
    if (!SUBMIT_ACTIONS.includes(action) || config.mode !== 'trade') return;
    const fixedExit = !isEntry(action) && decision.limitOrder !== undefined;
    const intendedPosition = (fixedExit || action === 'increase') && account?.ready === true && Array.isArray(account.positions) && account.positions.find((row) =>
      row.ownerAgentId === this.#agentId && sameScope(row, decision));
    let preparedAccount;
    const checkAuthorization = (currentAccount, planned, preparing) => {
      const now = this.#now();
      if (this.#closed || this.#control.revision !== revision || this.#stopped() ||
          this.#manualScopes.some((scope) => sameScope(scope, decision)) ||
          this.#operations.some(({ type, scope }) => (type !== 'preview' && isEntry(action)) || sameScope(scope, decision)) ||
          (isEntry(action) && (!this.#entryWindowOpen() || !this.#control.command.enabled || this.#control.globalPause.paused)))
        throw new TradeBlocked('entryPaused');
      if (now >= this.#tradeAuthorizationDeadline) throw new TradeBlocked('tradeNotAuthorized');
      if (now >= this.#pollDeadline) throw new TradeBlocked('entryPaused');
      if (isEntry(action) && now >= this.#leaseDeadline) throw new TradeBlocked('entryPaused');
      authorizeAccount(currentAccount, config, decision, this.#agentId, planned, preparing);
      if (action === 'increase') {
        if (!this.#adapter.enforceRisk || !intendedPosition)
          throw new TradeBlocked('riskDataUnavailable');
        checkIncrease(intendedPosition, currentAccount, decision, config, revision, this.#wallNow());
      }
      if (fixedExit && (!intendedPosition || !currentAccount.positions.some((row) => samePosition(intendedPosition, row)))) {
        throw new TradeBlocked('accountUncertain', 'Позиция агента для лимитного выхода изменилась во время подготовки заявки.');
      }
      if (isEntry(action) && this.#adapter.enforceRisk && !this.#assess(config, currentAccount).canOpen)
        throw new TradeBlocked('riskDataUnavailable');
      if (!source || (isEntry(action) && !candidate) || [...metrics].some((metric) => !observations?.row ||
          freshObservation(observations.market, observations.row, metric, this.#now() - observations.time) === undefined))
        throw new TradeBlocked('dataStale');
    };
    const authorize = (currentAccount = preparedAccount, planned) => checkAuthorization(currentAccount, planned);
    const report = (result) => this.#reportImmediateTrade(revision, id, symbol, result);
    try {
      if (broker?.environment !== config.environment || typeof broker.submit !== 'function' || typeof broker.snapshot !== 'function')
        throw new TradeBlocked('accountUncertain');
      preparedAccount = await this.#snapshot(revision, config, { symbol, positionIdx });
      checkAuthorization(preparedAccount, undefined, true);
      await broker.submit({ intent: {
        action, symbol, positionIdx,
        ...(decision.limitOrder && { limitOrder: decision.limitOrder }),
        ...(isEntry(action) ? { side: decision.side, notionalUsdt: action === 'increase' ? readScaleIn(config)?.notionalUsdt : config.limits.entryNotionalUsdt } : { reduceOnly: true }),
      }, config, revision, decisionId: id, authorize, report });
    } catch (error) {
      await this.#recordTradeFailure(revision, id, symbol, error);
    }
  }

  async #cancelWorkingLimit(revision, config, decision, { signal, canCancel = () => true } = {}) {
    if (config.mode !== 'trade') return;
    const { symbol, positionIdx, orderId } = decision;
    const broker = this.#adapter.broker;
    const id = randomUUID();
    const explanation = journalExplanation(decision.reason);
    await this.#journal(revision, { id, kind: 'decision', status: 'hold', symbol, reason: 'strategy',
      explanation: journalExplanation([`Отмена активной лимитной заявки ${orderId}.`, explanation].filter(Boolean).join(' ')) });
    try {
      if (broker?.environment !== config.environment || typeof broker.snapshot !== 'function' || typeof broker.cancelOrder !== 'function')
        throw new TradeBlocked('accountUncertain');
      const authorize = () => {
        if (signal?.aborted || !canCancel()) throw new TradeBlocked('tradeNotAuthorized');
        this.#assertLiveWrite(revision, decision);
      };
      authorize();
      const account = await this.#snapshot(revision, config, { symbol, positionIdx });
      const orders = hasVerifiedOrders(account) && account.orders.filter((order) => order.orderId === orderId &&
        sameScope(order, decision) && isOwnedResting(order, this.#agentId));
      if (account?.environment !== config.environment || orders?.length !== 1)
        throw new TradeBlocked('accountUncertain', 'Не подтверждена активная лимитная заявка, которой управляет агент.');
      authorize();
      const outcome = await broker.cancelOrder({ order: orders[0], operationId: id, config, revision, authorize });
      if (!['cancelled', 'filled', 'uncertain', 'rejected'].includes(outcome?.status)) throw new Error('Invalid cancellation outcome');
      await this.#reportImmediateTrade(revision, id, symbol, { ...outcome, orderId, orderLinkId: orders[0].orderLinkId });
    } catch (error) {
      await this.#recordTradeFailure(revision, id, symbol, error);
    }
  }

  #stopped() {
    return this.#control.command.stopped === true || this.#operations.some(({ type }) => type === 'stop') ||
      (this.#stop && (!this.#control.command.enabled || this.#control.command.version <= this.#stop.version));
  }

  processOperations() {
    if (this.#closed || this.#operationTask || (this.#decisionTask && !this.#adapter.liveDecisions) || !this.#operationQueue.length) return this.#operationTask;
    const operations = this.#operationQueue;
    this.#operationQueue = [];
    this.#operationTask = this.#processOperations(operations, this.#controlAuthority)
      .catch(() => this.#log('Cozy operation processing failed'))
      .finally(() => { this.#operationTask = undefined; });
    return this.#operationTask;
  }

  async #processOperations(operations, authority) {
    for (const operation of operations) {
      if (this.#closed || authority !== this.#controlAuthority || this.#now() >= this.#pollDeadline) return;
      try {
        await this.#processOperation(operation, authority);
      } catch {
        this.#log('Cozy operation result could not be recorded');
        return;
      }
    }
  }

  async #processOperation(operation, authority) {
    const { id, status, type } = operation;
    if (type === 'resolveRecovery' || (type === 'handback' && operation.findingId))
      return this.#processRecoveryOperation(operation, authority);
    const preview = type === 'preview';
    const path = `/operations/${id}/result`;
    let record = await this.#store.load(id);
    if (preview && record?.status === 'uncertain') record = undefined;
    if (!preview && status === 'uncertain' && !['completed', 'failed'].includes(record?.status)) {
      const broker = this.#adapter.broker;
      if (!broker?.reconcileOperation || !Number.isInteger(operation.revision)) return;
      const config = await this.#interventionConfig(operation);
      if (broker.environment !== config.environment) return;
      const outcome = await broker.reconcileOperation({
        operation: structuredClone(operation), config, previousResult: record?.result ?? operation.result,
      });
      if (!['completed', 'failed'].includes(outcome?.status)) return;
      const { status: outcomeStatus, reason, orders, positions } = outcome;
      record = operationState(outcomeStatus, shortText(reason), { orders, positions });
      await this.#store.save(id, record);
    }
    if (!preview && (record?.phase === 'started' || (!record && status !== 'pending'))) {
      record = operationState('uncertain', 'An earlier attempt needs exchange reconciliation');
      await this.#store.save(id, record);
    }
    if (record?.phase !== 'final') {
      if (!record) await this.#store.save(id, { phase: 'accepting' });
      if (status === 'pending') {
        const { operation: accepted } = await this.#request(path, { runId: this.#store.runId, status: 'acknowledged' });
        if (accepted?.id !== id || !(accepted.status === 'acknowledged' || (preview && accepted.status === 'uncertain'))) return;
      }
      await this.#store.save(id, { phase: 'started' });
      try {
        record = await this.#perform(operation, authority);
      } catch (error) {
        record = error instanceof TradeBlocked || preview
          ? operationState('failed', error instanceof TradeBlocked ? error.message : 'Preview could not be produced')
          : operationState('uncertain', 'Broker intervention requires reconciliation');
      }
      await this.#store.save(id, record);
    }
    await this.#request(path, { runId: this.#store.runId, status: record.status, result: record.result });
  }

  async #processRecoveryOperation(operation, authority) {
    const { id, scope, status, findingId, findingVersion } = operation;
    const recovery = this.#adapter.recovery;
    const path = `/operations/${id}/result`;
    const send = (payload) => this.#request(path, { runId: this.#store.runId, ...payload });
    if (status === 'pending') {
      const { operation: accepted } = await send({ status: 'acknowledged' });
      if (accepted?.id !== id || accepted.status !== 'acknowledged') return;
    }
    const slot = recovery?.getSlot(scope);
    if (!slot || !uuid.test(findingId ?? '') || !Number.isSafeInteger(findingVersion)) {
      await send({ status: 'failed', result: { reason: 'No matching manual recovery finding' } });
      return;
    }
    const commandVersion = this.#control.command.version;
    const valid = () => authority === this.#controlAuthority && !this.#closed && this.#now() < this.#pollDeadline &&
      this.#control.command.version === commandVersion && this.#control.revision === operation.revision;
    const payload = { operationId: id, findingId, version: findingVersion, revision: operation.revision, commandVersion };
    const config = await this.#interventionConfig(operation);
    let proof;
    try { proof = await recovery.proveClear(config, slot); } catch { return; }
    if (!proof.complete || proof.unresolved) return;
    if (!proof.flat || proof.workingOrders) {
      await send({ status: 'failed', result: { reason: 'Recovery requires a flat scope without working orders' } });
      return;
    }
    if (!valid()) return;
    try { recovery.stageClear(slot, payload); } catch {
      await send({ status: 'failed', result: { reason: 'The recovery finding has changed' } });
      return;
    }
    const result = await send({ status: 'completed', result: { orders: [], positions: [] } });
    if (valid() && result?.operation?.id === id && result.operation.status === 'completed' &&
        await recovery.clear(slot, payload, config, valid)) this.#refreshRecoveryControls();
  }

  async #perform(operation, authority) {
    const { id, type, scope } = operation;
    if (type === 'preview') {
      const startedAt = this.#now();
      const response = await this.#request(`/operations/${id}/context?runId=${this.#store.runId}`);
      if (response.agentId !== this.#agentId || response.revision !== operation.revision) throw new Error('Invalid preview context');
      const context = { ...response, config: { ...response.config, mode: 'observe' } };
      const proposal = await this.#adapter.decide({
        purpose: 'preview', context, entriesAllowed: false,
        ...freshInput(marketScopes(context), this.#now() - startedAt),
      });
      const { action, symbol, reason } = readDecision(this.#adapter.liveDecisions && ['wait', 'hold'].includes(proposal?.action)
        ? { action: proposal.action, symbol: proposal.symbol ?? undefined, reason: proposal.reason } : proposal);
      if (action === 'cancel') throw new TradeBlocked('Отмена заявки доступна в торговом цикле.');
      return operationState('completed', undefined, { decision: { action, symbol, reason: shortText(reason) } });
    }
    const broker = this.#adapter.broker;
    const authorize = () => {
      if (this.#closed || authority !== this.#controlAuthority || this.#now() >= this.#pollDeadline ||
          !this.#operations.some((current) => current.id === id))
        throw new TradeBlocked('Operator permission is no longer current');
    };
    authorize();
    if (type === 'stop') {
      const version = this.#control.command.version;
      await this.#store.saveStop(version);
      this.#stop = { version };
      if (!broker?.stop || operation.revision == null) return operationState('completed', 'Decision scheduling stopped');
    }
    if (type === 'cancelEntries') {
      const config = await this.#interventionConfig(operation);
      if (config.mode !== 'trade' || broker?.environment !== config.environment || typeof broker.cancelEntry !== 'function')
        throw new TradeBlocked('Trading broker is unavailable for this environment');
      const account = await broker.snapshot({ config });
      if (!hasVerifiedOrders(account) || account.environment !== config.environment)
        throw new TradeBlocked('Account state needs reconciliation');
      const entries = account.orders.filter((order) => order.ownerAgentId === this.#agentId && order.intent === 'entry' &&
        order.reduceOnly === false && order.open === true && SYMBOL.test(order.symbol) &&
        (validId(order.orderId, 64) || validId(order.orderLinkId, 36)));
      if (!account.ready && !entries.length) throw new TradeBlocked('Account state needs reconciliation');
      if (entries.length > 100) throw new TradeBlocked('Too many working entries for one operation');
      const orders = [];
      let uncertain = false;
      for (const order of entries) {
        let outcome;
        try {
          authorize();
          const request = { order: structuredClone(order), operationId: id, config, authorize };
          if (account.ready) outcome = await broker.cancelEntry(request);
          else if (isOwnedResting(order, this.#agentId)) outcome = await broker.cancelOrder?.(request);
          if (!outcome || !/^[A-Za-z0-9_-]{1,40}$/.test(outcome.status)) throw new Error('Invalid cancellation outcome');
          uncertain ||= !['cancelled', 'filled'].includes(outcome.status);
        } catch {
          uncertain = true;
          outcome = { status: 'uncertain' };
        }
        orders.push({
          symbol: order.symbol, orderId: validId(order.orderId, 64), orderLinkId: validId(order.orderLinkId, 36),
          status: outcome.status, filledQuantity: outcome.filledQuantity,
        });
      }
      return operationState(uncertain ? 'uncertain' : 'completed', undefined, { orders });
    }
    if (typeof broker?.[type] !== 'function') throw new TradeBlocked('Broker does not support this operation');
    const config = await this.#interventionConfig(operation);
    if (broker.environment !== config.environment) throw new TradeBlocked('Broker environment differs from agent configuration');
    authorize();
    let outcome;
    try {
      outcome = await broker[type]({ operationId: id, config, scope, authorize });
    } catch {
      return operationState('uncertain', 'Broker intervention requires reconciliation');
    }
    const { status, reason, orders, positions } = outcome ?? {};
    if (!['completed', 'failed', 'uncertain'].includes(status)) throw new Error('Invalid intervention outcome');
    return operationState(status, shortText(reason), { orders, positions });
  }

  async #interventionConfig(operation) {
    if (!Number.isInteger(operation.revision)) throw new TradeBlocked('This operation has no published configuration');
    const context = await this.#request(`/operations/${operation.id}/context?runId=${this.#store.runId}`);
    if (context.agentId !== this.#agentId || context.revision !== operation.revision)
      throw new TradeBlocked('The operation configuration did not match its published revision');
    return context.config;
  }

  async #journal(revision, event) {
    try {
      await this.#request('/journal', { runId: this.#store.runId, events: [{
        id: randomUUID(), occurredAt: new Date(this.#wallNow()).toISOString(), revision, ...event,
      }] });
      return true;
    } catch {
      this.#log('Cozy journal event was not delivered');
      return false;
    }
  }
}

function validId(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength && ORDER_ID.test(value) ? value : undefined;
}
