export const block58BarMs = 300_000;

const defaultZoneBars = 120;
const maxZoneBars = 240;
const quantityScale = 40;
const notionalScale = quantityScale * 2;
const amounts = /^\d{1,40}(?:\.\d{1,40})?$/u;
const sides = ['Buy', 'Sell'];
const positive = (value) => Number.isFinite(value) && value > 0;
const timestamp = (value) => Number.isSafeInteger(value) && value > 0;
const barTime = (value) => timestamp(value) && value % block58BarMs === 0;

function decimalInteger(value, scale) {
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
}

function quantityInteger(value) {
  if (!amounts.test(String(value))) throw new Error('Invalid Block 58 quantity');
  return decimalInteger(value, quantityScale);
}

function decimalText(units, scale = quantityScale) {
  const text = units.toString().padStart(scale + 1, '0');
  return `${text.slice(0, -scale)}.${text.slice(-scale)}`.replace(/\.?0+$/u, '') || '0';
}

export const addBlock58Quantity = (left, right) => decimalText(quantityInteger(left) + quantityInteger(right));
export const block58RemainingQuantity = (trade) => decimalText(quantityInteger(trade.entryQty) - quantityInteger(trade.exitQty));
export const compareBlock58Quantity = (left, right) => {
  const diff = quantityInteger(left) - quantityInteger(right);
  return diff === 0n ? 0 : diff > 0n ? 1 : -1;
};

function normalizeObservation({ at, zoneState, signal, zoneBornAt, top, bottom, atr, outside } = {}) {
  if (!barTime(at) || ![-1, 0, 1].includes(zoneState) || ![-1, 0, 1].includes(signal)) return null;
  if (zoneState !== 1) return signal === 0 ? { at, zoneState, signal } : null;
  if (!barTime(zoneBornAt) || zoneBornAt > at || !positive(bottom) || !positive(top) || top <= bottom || !positive(atr) ||
      typeof outside !== 'boolean') return null;
  return { at, zoneState, signal, zoneBornAt, top, bottom, atr, outside };
}

export function block58Observation(metrics) {
  const { B58_BAR_CLOSE_MS: at, B58_STATE: zoneState, B58_SIGNAL: signal, B58_ZONE_BORN_MS: zoneBornAt,
    B58_TOP_5M: top, B58_BOTTOM_5M: bottom, B58_ATR_5M: atr, B58_OUTSIDE: outside } = metrics ?? {};
  return normalizeObservation({ at, zoneState, signal, zoneBornAt, top, bottom, atr,
    outside: outside === 1 ? true : outside === 0 ? false : undefined });
}

export function createBlock58State() {
  return { schemaVersion: 1, definition: null, zone: null, entryAfter: null, baselineAfter: null, observation: null,
    lastCandleClose: null, candleGap: false, trade: null, lastTrade: null };
}

function newSide() {
  return { accepted: 0, acceptedDecisionIds: [], spentSignalAt: 0, tpReentry: false };
}

function applyObservation(state, event) {
  const observation = normalizeObservation(event.observation);
  if (!observation || typeof event.definition !== 'string' || !event.definition) return state;
  const previous = state.observation;
  const repaired = previous?.zoneState === -1 && observation.zoneState !== -1 && observation.at === previous.at &&
    state.definition === event.definition;
  if (observation.at <= previous?.at && !repaired) return state;
  const changed = state.definition !== null && state.definition !== event.definition;
  const baselineAfter = changed ? Math.max(state.baselineAfter ?? 0, observation.at) : state.baselineAfter;
  let zone = changed ? null : state.zone;
  if (observation.zoneState === 0) zone = null;
  if (observation.zoneState === 1 && zone?.bornAt !== observation.zoneBornAt) {
    zone = { bornAt: observation.zoneBornAt, sides: { Buy: newSide(), Sell: newSide() } };
  }
  return { ...state, definition: event.definition, observation, zone, baselineAfter };
}

function candleIsValid(candle) {
  return candle && barTime(candle.closeAt) && positive(candle.low) && positive(candle.high) && candle.high >= candle.low;
}

function applyCandles(state, event) {
  let lastCandleClose = state.lastCandleClose;
  let continuous = true;
  let { trade } = state;
  for (const candle of [...event.candles].sort((a, b) => a?.closeAt - b?.closeAt)) {
    if (!candleIsValid(candle)) { continuous = false; continue; }
    if (candle.closeAt <= lastCandleClose) continue;
    if (lastCandleClose && candle.closeAt - lastCandleClose !== block58BarMs) continuous = false;
    if (trade && !trade.stopAt && candle.closeAt - block58BarMs >= trade.firstFillAt) {
      const stopped = trade.frozen.side === 'Buy' ? candle.low <= trade.stopPrice : candle.high >= trade.stopPrice;
      if (stopped) trade = { ...trade, stopAt: candle.closeAt };
    }
    // Leave the watermark before a hole so a later complete page can recover it.
    if (continuous) lastCandleClose = candle.closeAt;
  }
  return { ...state, trade, lastCandleClose, candleGap: !continuous || event.complete !== true };
}

function changeZoneSide(state, reference, update) {
  if (!state.zone || reference?.definition !== state.definition || reference.zoneBornAt !== state.zone.bornAt ||
      !sides.includes(reference.side)) return state;
  const side = reference.side;
  return { ...state, zone: { ...state.zone, sides: { ...state.zone.sides, [side]: update(state.zone.sides[side]) } } };
}

function spendSignal(state, intent, accepted = false) {
  return changeZoneSide(state, intent.frozen, (record) => {
    const spentSignalAt = Math.max(record.spentSignalAt, intent.frozen.signalAt);
    if (!accepted || record.acceptedDecisionIds.includes(intent.decisionId)) return { ...record, spentSignalAt };
    return { ...record, spentSignalAt, accepted: record.accepted + 1, tpReentry: false,
      acceptedDecisionIds: [...record.acceptedDecisionIds, intent.decisionId] };
  });
}

function finishTrade(state, cause) {
  if (!state.trade) return state;
  const next = { ...state, lastTrade: { entryDecisionId: state.trade.entryDecisionId, cause, frozen: state.trade.frozen }, trade: null };
  return changeZoneSide(next, state.trade.frozen, (record) => ({ ...record, tpReentry: cause === 'take_profit' }));
}

function applyOrderEvidence(state, { intent, accepted, executions = [], flat }) {
  let next = intent.action === 'enter' ? spendSignal(state, intent, accepted) : state;
  let { trade } = next;
  for (const execution of executions) {
    if (intent.action === 'enter') {
      if (trade && trade.entryDecisionId !== intent.decisionId) throw new Error('Entry execution conflicts with the active Block 58 trade');
      if (next.lastTrade?.entryDecisionId === intent.decisionId) throw new Error('Entry execution arrived after the Block 58 trade closed');
      trade ??= { entryDecisionId: intent.decisionId, frozen: intent.frozen, entryQty: '0', exitQty: '0', tpQty: '0',
        firstFillAt: execution.at, openedAtMs: execution.at, stopAt: null, exitCause: null };
      const firstFillAt = Math.min(trade.firstFillAt, execution.at);
      const fillQty = quantityInteger(execution.qty);
      const entryQty = quantityInteger(trade.entryQty) + fillQty;
      const notional = decimalInteger(trade.entryNotional ?? '0', notionalScale) + fillQty * quantityInteger(execution.price);
      const entryAveragePrice = decimalText((notional + entryQty / 2n) / entryQty);
      const { atr, side, takeProfitMultiplier, stopMultiplier } = trade.frozen;
      const direction = side === 'Buy' ? 1 : -1;
      const average = Number(entryAveragePrice);
      trade = { ...trade, firstFillAt, openedAtMs: firstFillAt, entryQty: decimalText(entryQty),
        entryNotional: decimalText(notional, notionalScale), entryAveragePrice,
        takeProfitPrice: average + direction * atr * takeProfitMultiplier,
        stopPrice: average - direction * atr * stopMultiplier };
      continue;
    }
    if (!['take_profit', 'exit'].includes(intent.action)) continue;
    if (!trade || (intent.tradeId && intent.tradeId !== trade.entryDecisionId)) throw new Error('Exit execution conflicts with the active Block 58 trade');
    const isTP = intent.action === 'take_profit' && intent.cause === 'take_profit';
    const exitQty = addBlock58Quantity(trade.exitQty, execution.qty);
    if (compareBlock58Quantity(exitQty, trade.entryQty) > 0) throw new Error('Exit executions exceed the Block 58 trade size');
    trade = { ...trade, exitQty, tpQty: isTP ? addBlock58Quantity(trade.tpQty, execution.qty) : trade.tpQty,
      exitCause: isTP ? trade.exitCause : trade.exitCause ?? intent.cause ?? 'risk' };
  }
  if (trade && trade.firstFillAt !== next.trade?.firstFillAt) {
    next = { ...next, lastCandleClose: Math.ceil(trade.firstFillAt / block58BarMs) * block58BarMs, candleGap: false };
  }
  next = { ...next, trade };
  if (flat === true && trade && compareBlock58Quantity(trade.entryQty, trade.exitQty) === 0) {
    return finishTrade(next, trade.exitCause ?? 'take_profit');
  }
  return next;
}

export function reduceBlock58(state, event) {
  switch (event.type) {
    case 'recovered':
      if (!timestamp(event.at)) throw new Error('Block 58 recovery requires a timestamp');
      return { ...state, entryAfter: Math.max(state.entryAfter ?? 0, event.at),
        baselineAfter: event.newBaseline ? Math.max(state.baselineAfter ?? 0, event.at) : state.baselineAfter };
    case 'observation': return applyObservation(state, event);
    case 'candles': return applyCandles(state, event);
    case 'intentStaged': return event.intent.action === 'enter' ? spendSignal(state, event.intent) : state;
    case 'orderEvidence': return applyOrderEvidence(state, event);
    case 'closed':
      if (event.positionFlat !== true || !['manual', 'risk', 'deadline', 'zone_exit', 'atr_stop'].includes(event.cause)) return state;
      return finishTrade(state, event.cause);
    default: throw new Error(`Unknown Block 58 event ${event.type}`);
  }
}

function frozenEntry(state, observation, policy, revision) {
  const side = observation.signal === 1 ? 'Buy' : 'Sell';
  const sign = side === 'Buy' ? 1 : -1;
  const entryPrice = side === 'Buy' ? observation.top : observation.bottom;
  const regime = observation.outside ? 'outside' : 'inside';
  const takeProfitMultiplier = observation.outside ? (policy.takeOutsideAtr ?? 2) : (policy.takeInsideAtr ?? 0.5);
  const stopMultiplier = policy.stopAtr ?? 2;
  const zoneBars = policy.zoneLifeBars ?? defaultZoneBars;
  if (!positive(takeProfitMultiplier) || !positive(stopMultiplier) || !Number.isInteger(zoneBars) || zoneBars < 1 || zoneBars > maxZoneBars) return null;
  const takeProfitPrice = entryPrice + sign * observation.atr * takeProfitMultiplier;
  const stopPrice = entryPrice - sign * observation.atr * stopMultiplier;
  if (!positive(takeProfitPrice) || !positive(stopPrice)) return null;
  return { side, atr: observation.atr, regime, entryPrice, takeProfitPrice, stopPrice, takeProfitMultiplier, stopMultiplier,
    definition: state.definition, revision, signalAt: observation.at, zoneBornAt: state.zone.bornAt,
    deadline: state.zone.bornAt + block58BarMs * zoneBars };
}

function cancelIntent(target, cause, intents) {
  if (!target.orderId && !target.orderLinkId && target.status !== 'working' && target.status !== 'partial') return null;
  const attempt = intents.filter((intent) => intent.action === 'cancel' && intent.request.targetDecisionId === target.decisionId).length;
  return { action: 'cancel', decisionKey: `cancel:${target.decisionId}:${attempt}`, cause,
    request: { targetDecisionId: target.decisionId, ...(target.orderId && { orderId: target.orderId }),
      ...(target.orderLinkId && { orderLinkId: target.orderLinkId }) } };
}

function zoneExit(state, frozen, definition, now) {
  const observation = state.observation;
  return frozen.definition === definition && frozen.definition === state.definition && observation?.at <= now &&
    observation.at >= frozen.signalAt && (observation.zoneState === 0 ||
      (observation.zoneState === 1 && observation.zoneBornAt !== frozen.zoneBornAt));
}

function forcedExit(state, frozen, definition, now) {
  if (state.trade?.stopAt && state.trade.stopAt <= now && state.trade.stopAt <= frozen.deadline) return 'atr_stop';
  if (now >= frozen.deadline) return 'deadline';
  if (zoneExit(state, frozen, definition, now)) return 'zone_exit';
  return null;
}

function placeExit(trade, position, intents, cause) {
  const action = cause === 'take_profit' ? 'take_profit' : 'exit';
  const attempt = intents.filter((intent) => intent.action === action && intent.tradeId === trade.entryDecisionId).length;
  return { action, cause, decisionKey: `${action}:${trade.entryDecisionId}:${attempt}`,
    request: { side: trade.frozen.side === 'Buy' ? 'Sell' : 'Buy', quantity: position.size,
      ...(action === 'take_profit' && { price: trade.takeProfitPrice }) } };
}

function verifiedPositionSize(trade, position) {
  if (!position || position.side !== trade.frozen.side || !amounts.test(String(position.size))) return false;
  const remaining = quantityInteger(trade.entryQty) - quantityInteger(trade.exitQty);
  return remaining > 0n && quantityInteger(position.size) === remaining;
}

const working = (intent) => intent.status === 'working' || intent.status === 'partial';
const unsettled = (intent) => intent.needsReconciliation || ['unknown', 'staged'].includes(intent.status);

export function decideBlock58(state, { now, revision, definition, position, intents = [], policy = {}, otherSlotBusy = false }) {
  if (!timestamp(now) || position === undefined || intents.some(unsettled)) return null;
  const entry = intents.find((intent) => working(intent) && intent.action === 'enter');
  const takeProfit = intents.find((intent) => working(intent) && intent.action === 'take_profit');
  if (intents.some((intent) => working(intent) && ['cancel', 'exit'].includes(intent.action))) return null;
  const frozen = state.trade?.frozen ?? entry?.frozen;
  const force = frozen ? forcedExit(state, frozen, definition, now) : null;
  if (entry) {
    const cancelCause = force ?? (entry.frozen.revision !== revision ? 'revision' : state.trade ? 'partial_entry' : null);
    return cancelCause ? cancelIntent(entry, cancelCause, intents) : null;
  }
  if (state.trade) {
    if (!verifiedPositionSize(state.trade, position)) return null;
    if (force && takeProfit) return cancelIntent(takeProfit, force, intents);
    if (force) return placeExit(state.trade, position, intents, force);
    if (takeProfit || state.candleGap || !positive(state.trade.takeProfitPrice)) return null;
    return placeExit(state.trade, position, intents, 'take_profit');
  }
  const observation = state.observation;
  if (position !== null || otherSlotBusy || takeProfit || state.candleGap || state.entryAfter === null || state.definition !== definition ||
      observation?.zoneState !== 1 || !observation.signal || observation.at > now || now - observation.at >= block58BarMs ||
      observation.at <= state.entryAfter || observation.zoneBornAt <= state.baselineAfter || !state.zone) return null;
  const levels = frozenEntry(state, observation, policy, revision);
  if (!levels || now >= levels.deadline) return null;
  const side = state.zone.sides[levels.side];
  const maxEntries = policy.maxEntriesPerSide ?? 2;
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 10 || observation.at <= side.spentSignalAt ||
      side.accepted >= maxEntries || (side.accepted > 0 && !side.tpReentry)) return null;
  return { action: 'enter', decisionKey: `entry:${levels.side}:${observation.at}:${definition}`, cause: 'signal',
    signal: { at: observation.at, side: levels.side, definition, zoneBornAt: levels.zoneBornAt }, frozen: levels,
    request: { side: levels.side, price: levels.entryPrice, ...(policy.quantity !== undefined && { quantity: policy.quantity }) } };
}
