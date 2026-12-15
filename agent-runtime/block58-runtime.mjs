import { isDeepStrictEqual } from 'node:util';
import { collectLocalPine, attachLocalPine } from './local-pine-observation.mjs';
import { readCozyClosedCandles } from './decisions/cozy-market-tools.mjs';
import { matchesStrategyPreparation } from './decisions/strategy-preparation.mjs';

const symbol = 'ETHUSDT';
const fiveMinutes = 300_000;
const block58Plots = new Set(['B58_BAR_CLOSE_MS', 'B58_STATE', 'B58_SIGNAL', 'B58_ZONE_BORN_MS',
  'B58_TOP_5M', 'B58_BOTTOM_5M', 'B58_ATR_5M', 'B58_OUTSIDE']);
const orderOutcomes = new Set(['filled', 'cancelled', 'rejected', 'not_dispatched']);
const slotMatches = (a, b) => a?.symbol === b?.symbol && a?.positionIdx === b?.positionIdx;
const forSlot = (rows, slot) => rows.filter((row) => slotMatches(row, slot));
const attributable = (row, entries) => entries.some((entry) =>
  (row.orderId && row.orderId === entry.orderId) || (row.orderLinkId && row.orderLinkId === entry.orderLinkId));
const manual = (reason) => ({ status: 'manual_hold', reason });
const pending = (reason) => ({ status: 'reconciling', reason });
const flat = (evidence, slot) => !forSlot(evidence.positions, slot).length && !forSlot(evidence.orders, slot).length;

export function assessBlock58Recovery(slot, evidence, intents, state, remoteManual = false) {
  if (remoteManual) return manual('manual_position');
  if (evidence.complete !== true) return flat(evidence, slot) && !evidence.outcomes.some(({ status }) => status === 'unknown')
    ? manual('coverage_gap') : pending('coverage_gap');
  const amended = evidence.outcomes.find(({ amended }) => amended);
  if (amended) return { ...manual('amended_order'), finding: { expected: amended.expected, actual: amended.actual } };
  const known = [...intents, ...evidence.outcomes];
  const orders = forSlot(evidence.orders, slot);
  const position = forSlot(evidence.positions, slot)[0];
  if (orders.some((order) => !attributable(order, known))) return manual('manual_order');
  if (evidence.untracked?.some((item) => item.symbol === slot.symbol &&
      (item.positionIdx === undefined || item.positionIdx === slot.positionIdx))) return pending('unknown_submission');
  if (evidence.unmatchedCompleted?.some((item) => slotMatches(item, slot))) return manual('recovery_required');
  if (Object.values(position?.protection ?? {}).some((level) => !Number.isFinite(Number(level)) || Number(level) !== 0))
    return manual('manual_position');
  const continuityAfter = state?.trade?.firstFillAt ?? Math.min(...intents.filter(({ status }) => !orderOutcomes.has(status))
    .map(({ createdAt }) => createdAt ?? 0));
  const foreign = evidence.executions.filter((fill) => (fill.positionIdx === undefined || fill.positionIdx === slot.positionIdx) &&
    (!Number.isFinite(continuityAfter) || fill.at === undefined || fill.at >= continuityAfter) && !attributable(fill, known));
  if (foreign.length) {
    const side = state?.trade?.frozen?.side;
    if (!position && !orders.length && side && foreign.every((fill) => fill.side !== side))
      return { status: 'ready', manualClosed: true };
    if (position || orders.length || state?.trade) return manual('manual_execution');
  }
  if (position && !state?.trade && !known.some((entry) =>
    (entry.action === 'enter' || entry.action === 'open') && evidence.outcomes.some((outcome) =>
      outcome.decisionId === entry.decisionId && Number(outcome.filledQuantity) > 0))) return manual('manual_position');
  if (position && state?.trade?.frozen?.side && state.trade.frozen.side !== position.side) return manual('manual_position');
  const openingTime = state?.trade?.position?.openedAtMs;
  if (position?.openedAtMs && openingTime && position.openedAtMs !== openingTime) return manual('manual_position');
  if (position && intents.some((intent) => intent.action === 'take_profit' &&
    evidence.outcomes.some((outcome) => outcome.decisionId === intent.decisionId && outcome.status === 'cancelled') &&
    !intents.some(({ action, request }) => action === 'cancel' && request?.targetDecisionId === intent.decisionId)))
    return manual('amended_order');
  if (evidence.outcomes.some(({ status }) => status === 'unknown')) return pending('unknown_submission');
  return { status: 'ready' };
}

export function unchangedRecoveryEvidence(slot, before, after) {
  if (after?.complete !== true || (before.accountFingerprint !== undefined && before.accountFingerprint !== after.accountFingerprint) ||
      (before.positionMode !== undefined && before.positionMode !== after.positionMode)) return false;
  const project = (evidence) => ({
    positions: forSlot(evidence.positions, slot).map(({ side, size, entryPrice, openedAtMs, protection }) =>
      [side, size, entryPrice, openedAtMs, protection]),
    orders: forSlot(evidence.orders, slot).sort((a, b) => a.orderId.localeCompare(b.orderId)).map((row) =>
      [row.orderId, row.orderLinkId, row.side, row.price, row.quantity, row.timeInForce, row.filledQuantity, row.triggerPrice]),
    executions: evidence.executions.filter((row) => row.positionIdx === undefined || row.positionIdx === slot.positionIdx)
      .map(({ execId }) => execId).sort(),
    outcomes: evidence.outcomes.map(({ decisionId, status, filledQuantity, amended }) => [decisionId, status, filledQuantity, amended]),
  });
  return JSON.stringify(project(before)) === JSON.stringify(project(after));
}

export async function readClosedBlock58Candles({ start, end, readPage }) {
  const candles = [];
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start % fiveMinutes || end % fiveMinutes ||
      end - start > 240 * fiveMinutes) return { complete: false, candles };
  for (let cursor = start; cursor < end;) {
    const limit = Math.min(60, (end - cursor) / fiveMinutes);
    const before = cursor + limit * fiveMinutes;
    const page = await readPage(before, limit);
    if (!page?.complete || page.candles?.length !== limit) return { complete: false, candles };
    for (const [index, candle] of page.candles.entries()) {
      const time = candle.openTimeMs ?? candle.time;
      if (time !== cursor + index * fiveMinutes) return { complete: false, candles };
      candles.push({ closeAt: time + fiveMinutes, high: candle.high, low: candle.low });
    }
    cursor = before;
  }
  return { complete: true, candles };
}

export function readBlock58Policy(config) {
  const selection = config?.screenerConfigs?.length === 1 ? config.screenerConfigs[0] : undefined;
  if (config?.mode !== 'trade' || config.customIndicators?.length !== 1 || selection?.config?.exchange !== 'bybit' ||
      selection.config.market !== 'linear' || selection.config.timeframe !== 5 || selection.config.symbols?.length !== 1 ||
      selection.config.symbols[0] !== symbol) return undefined;
  const params = new Map((config.customParameters ?? []).map(({ name, value }) => [name, value]));
  const quantity = params.get('OrderQtyEth'), life = params.get('ZoneLifeBars'), inside = params.get('TakeInsideAtr');
  const outside = params.get('TakeOutsideAtr'), stop = params.get('StopAtr'), count = params.get('MaxEntriesPerSide');
  if (params.get('AllowRestingLimits') !== 1 || ![quantity, inside, outside, stop].every((value) => Number.isFinite(value) && value > 0) ||
      !Number.isSafeInteger(life) || life < 1 || life > 240 || !Number.isSafeInteger(count) || count < 1 || count > 10)
    return undefined;
  return { quantity, zoneLifeBars: life, takeInsideAtr: inside, takeOutsideAtr: outside, stopAtr: stop, maxEntriesPerSide: count };
}

export function createBlock58Runtime({ agentId, broker, store, plan, getPine, origin, fetchImpl, mode,
  block58Observation, decideBlock58 }) {
  const slots = (mode === 'oneWay' ? [0] : [1, 2]).map((positionIdx) => ({ strategyId: 'block58', market: 'linear', symbol, positionIdx }));
  let generation, controlKey, evidenceBySlot = new Map(), lastPublished, published = false;

  function getSlot(scope) { return slots.find((slot) => slotMatches(slot, scope)); }

  function synchronizeControl(control) {
    const key = `${control.runId}:${control.commandVersion}:${control.revision}`;
    if (controlKey === key) return;
    controlKey = key;
    generation = store.beginRecovery(control);
    evidenceBySlot = new Map();
    published = false;
  }

  function knownFor(scope) {
    const state = store.getScope(scope);
    const all = store.getIntents(scope);
    const active = all.filter((intent) => !orderOutcomes.has(intent.status) || intent.needsReconciliation ||
      intent.decisionId === state?.state?.trade?.entryDecisionId || intent.request?.targetDecisionId === state?.state?.trade?.entryDecisionId ||
      (intent.updatedAt ?? intent.createdAt ?? 0) >= (state?.exchangeAsOfMs ?? 0) - 120_000);
    return { state, all, active: active.slice(-100) };
  }

  async function publishRecovery(control, publish) {
    const scopes = slots.map((scope) => {
      const row = store.getScope(scope);
      const { symbol, positionIdx } = scope;
      return { symbol, positionIdx, status: row?.status ?? 'reconciling', version: row?.version ?? 0,
        ...(row?.findingId && { findingId: row.findingId }), ...(row?.reason && { reason: row.reason }) };
    });
    const phase = scopes.some(({ status }) => status === 'reconciling') ? 'reconciling' : 'ready';
    const data = { ...control, phase, scopes };
    const signature = JSON.stringify(data);
    if (signature !== lastPublished) {
      await publish(data);
      lastPublished = signature;
    }
    published = true;
  }

  async function reconcile({ control, config, manualScopes, valid, publish }) {
    synchronizeControl(control);
    const recoveryId = generation.id ?? generation.recoveryId;
    for (const scope of slots) {
      const { state: initial, active, all } = knownFor(scope);
      const sinceMs = initial?.exchangeAsOfMs == null ? undefined : Math.max(1, initial.exchangeAsOfMs - 120_000);
      const request = { symbol, sinceMs, checkpoint: initial?.exchangeAsOfMs,
        knownDecisionIds: all.slice(-512).map(({ decisionId }) => decisionId), intents: active };
      let evidence;
      try { evidence = await broker.strategyEvidence({ ...request, config }); }
      catch {
        if (valid() && initial?.status !== 'manual_hold') store.setScopeStatus(scope, pending('exchange_unavailable'), { recoveryId });
        continue;
      }
      if (!valid()) return false;
      const prior = store.getScope(scope);
      if (prior?.status === 'manual_hold') continue;
      const status = evidence.positionMode !== mode ? pending('position_mode_changed') :
        assessBlock58Recovery(scope, evidence, all, prior?.state, manualScopes.some((item) => slotMatches(item, scope)));
      if (status.status !== 'ready') {
        store.setScopeStatus(scope, { status: status.status, reason: status.reason, finding: status.finding }, { recoveryId });
        continue;
      }
      const position = forSlot(evidence.positions, scope)[0] ?? null;
      const events = [];
      if (status.manualClosed) events.push({ type: 'closed', cause: 'manual', positionFlat: true });
      const key = scope.positionIdx;
      if (!evidenceBySlot.has(key)) events.push({ type: 'recovered', at: evidence.asOfMs, newBaseline: !initial?.exchangeAsOfMs });
      const intendedFills = evidence.outcomes.filter(({ amended, external }) => !amended && !external);
      store.applyReconciliation(scope, { evidence: intendedFills, events, status: { status: 'ready' }, position,
        coverage: { complete: true, asOfMs: evidence.asOfMs } }, { recoveryId });
      evidenceBySlot.set(key, { evidence, request });
    }
    if (!valid()) return false;
    if (slots.some((slot) => store.getScope(slot)?.status === 'ready') ||
        slots.every((slot) => store.getScope(slot)?.status === 'manual_hold'))
      store.completeRecovery(recoveryId);
    try { store.exportStatus(); } catch { /* Retry the read-only export on the next verified cycle. */ }
    await publishRecovery(control, publish);
    return valid();
  }

  function canWrite(scope) {
    const slot = getSlot(scope);
    return Boolean(slot && published && evidenceBySlot.has(slot.positionIdx) && store.getScope(slot)?.status === 'ready');
  }

  function check(scope, refreshed) {
    const proof = evidenceBySlot.get(scope.positionIdx);
    return canWrite(scope) && Boolean(proof && unchangedRecoveryEvidence(scope, proof.evidence, refreshed));
  }

  async function readObservation({ context, signal, now }) {
    if (!context?.config?.customIndicators?.length) return {};
    const selection = context.config.screenerConfigs?.[0];
    if (!selection || context.config.customIndicators.length !== 1) return {};
    const set = { screeners: [{ name: selection.name, rows: [{ symbol }] }], watchlist: [] };
    const collected = await collectLocalPine(set, { agentId, signal, readPine: (request, options) => getPine({ ...request,
      revision: context.revision, references: context.config.customIndicators }, options) });
    attachLocalPine(set, collected, 16_384, { nowMs: now(), maxValueAgeMs: 90_000, strategySelection: true });
    const screener = set.pine?.screeners?.[0], row = screener?.rows?.[0];
    if (!screener?.selectionComplete || !row || row.indicators.some(({ status }) => status !== 'ready')) return {};
    const definition = getPine.fingerprint?.(collected.response);
    if (!definition) return {};
    const readings = new Map(row.indicators.map(({ id, value }) => [id, value]));
    const [selectedIndicator] = context.config.customIndicators;
    const source = collected.response?.screeners?.find(({ name }) => name === selection.name);
    const plots = new Map();
    for (const { id, reference } of source?.columns ?? []) {
      if (reference?.workspaceId?.toLowerCase() !== selectedIndicator.workspaceId.toLowerCase() ||
        reference.indicatorId !== selectedIndicator.indicatorId || !block58Plots.has(reference.plotId)) continue;
      if (plots.has(reference.plotId) || !readings.has(id)) return {};
      plots.set(reference.plotId, readings.get(id));
    }
    if (plots.size !== block58Plots.size) return {};
    const observation = block58Observation(Object.fromEntries(plots));
    return { observation, definition, verify: () => getPine.isCurrent?.(collected.response) === true &&
      observation?.at === Math.floor(now() / fiveMinutes) * fiveMinutes };
  }

  async function decide({ config, revision, context, entriesAllowed, sourceAllowed, signal, now, valid, riskExit, withdrawEntries,
    symbolOccupied }) {
    const policy = readBlock58Policy(config);
    const observation = await readObservation({ context, signal, now }).catch(() => ({}));
    if (!valid() || signal.aborted) return null;
    const managedPosition = slots.some((scope) => forSlot(evidenceBySlot.get(scope.positionIdx)?.evidence.positions ?? [], scope).length);
    for (const scope of slots) {
      if (!canWrite(scope)) continue;
      const { evidence } = evidenceBySlot.get(scope.positionIdx);
      const position = forSlot(evidence.positions, scope)[0] ?? null;
      const row = store.getScope(scope);
      const events = [];
      if (observation.observation) events.push({ type: 'observation', observation: observation.observation, definition: observation.definition });
      if (position && row.state.trade) {
        const end = Math.floor(now() / fiveMinutes) * fiveMinutes;
        const opened = row.state.trade.firstFillAt ?? position.openedAtMs;
        const start = Math.max(row.state.lastCandleClose ?? 0, Math.ceil(opened / fiveMinutes) * fiveMinutes);
        if (Number.isSafeInteger(start) && start < end) {
          const history = await readClosedBlock58Candles({ start, end, readPage: (beforeMs, limit) =>
            readCozyClosedCandles({ origin, fetchImpl, beforeMs, frameAsOfMs: now(), screener: config.screenerConfigs?.[0]?.name,
              symbol, timeframe: '5m', limit, signal }) });
          events.push({ type: 'candles', ...history });
        }
      }
      if (!valid() || signal.aborted) return null;
      if (events.length) store.applyEvents(scope, events);
      const intents = store.getIntents(scope);
      const proposal = enforceAccountRules({ scope, position, intents, evidence, riskExit, withdrawEntries, revision }) ??
        decideBlock58(store.getScope(scope).state, { now: now(), revision, ...observation, position, intents,
        policy: policy ?? {} });
      if (!proposal) continue;
      if (proposal.action !== 'enter') return { scope, proposal };
      const currentSignal = observation.observation;
      const verifyPine = () => currentSignal?.zoneState === 1 && currentSignal.signal !== 0 && observation.verify?.() === true &&
        isDeepStrictEqual(currentSignal, store.getScope(scope)?.state.observation);
      if (!entriesAllowed || !sourceAllowed || managedPosition || symbolOccupied || !policy || !verifyPine() ||
        !matchesStrategyPreparation(plan, { agentId, revision, config }) ||
        (scope.positionIdx !== 0 && scope.positionIdx !== (proposal.request.side === 'Buy' ? 1 : 2)) ||
        slots.some((item) => store.getIntents(item, { pendingOnly: true }).length)) continue;
      return { scope, proposal, verifyPine };
    }
    return null;
  }

  async function proveClear(config, scope, { retire = false } = {}) {
    const { state, active, all } = knownFor(scope);
    const request = { config, symbol, sinceMs: state?.exchangeAsOfMs ?? undefined, checkpoint: state?.exchangeAsOfMs,
      knownDecisionIds: all.slice(-512).map(({ decisionId }) => decisionId), intents: active };
    const evidence = retire ? await broker.retireStrategyOrders({ ...request, positionIdx: scope.positionIdx }) :
      await broker.strategyEvidence(request);
    const retiredOrders = evidence.outcomes.filter(({ externalTerminal }) => externalTerminal).map((outcome) => ({
      decisionId: outcome.decisionId, orderLinkId: outcome.orderLinkId, ...outcome.externalTerminal, actual: outcome.actual,
    }));
    return { confirmed: true, flat: flat(evidence, scope), workingOrders: forSlot(evidence.orders, scope).length,
      unresolved: evidence.untracked?.some((row) => row.positionIdx === undefined || slotMatches(row, scope)) ||
        evidence.outcomes.some(({ status, externalTerminal }) => !externalTerminal && ['unknown', 'working', 'partial'].includes(status)),
      complete: evidence.positionMode === mode, newBaseline: !evidence.complete ||
        evidence.unmatchedCompleted?.some((item) => slotMatches(item, scope)) === true,
      retiredOrders, evidence: evidence.outcomes.filter(({ externalTerminal }) => !externalTerminal),
      coverage: { complete: true, asOfMs: evidence.asOfMs } };
  }

  return {
    getSlot, synchronizeControl, reconcile, canWrite, decide, check,
    checkFor(scope) {
      const proof = evidenceBySlot.get(scope.positionIdx);
      return proof && { request: proof.request, verify: (refreshed) => check(scope, refreshed) };
    },
    withHolds(remote, account) {
      return [...remote, ...(account?.positions ?? []).filter((position) => !canWrite(position))];
    },
    stage(scope, proposal) { return store.stageIntent(scope, proposal); },
    stageClear(scope, payload) { return store.stageAcknowledgement(scope, payload); },
    pendingClearances() { return store.pendingAcknowledgements(); },
    proveClear,
    async verifyDisable(config) {
      for (const scope of slots) {
        const row = store.getScope(scope);
        if (row?.status === 'manual_hold' || row?.state.trade || store.getIntents(scope, { pendingOnly: true }).length) return false;
        const proof = await proveClear(config, scope);
        if (!proof.complete || proof.unresolved || !proof.flat || proof.newBaseline) return false;
      }
      return true;
    },
    async clear(scope, payload, config, valid = () => true) {
      const proof = await proveClear(config, scope, { retire: true });
      if (!valid()) return undefined;
      const result = store.completeAcknowledgement(scope, payload, proof);
      try { store.exportStatus(); } catch { /* Retry export during the next recovery. */ }
      evidenceBySlot.delete(scope.positionIdx);
      return result;
    },
    close() { store.close(); },
  };
}

function enforceAccountRules({ scope, position, intents, evidence, riskExit, withdrawEntries, revision }) {
  const risk = slotMatches(scope, riskExit);
  const working = forSlot(evidence.orders, scope);
  const original = intents.find((intent) => working.some((order) => attributable(order, [intent])) &&
    (risk || (withdrawEntries && intent.action === 'enter')) && ['enter', 'take_profit'].includes(intent.action));
  if (original) {
    const order = working.find((item) => attributable(item, [original]));
    const attempt = intents.filter((intent) => intent.action === 'cancel' && intent.request.targetDecisionId === original.decisionId).length;
    return { action: 'cancel', decisionKey: `cancel:${original.decisionId}:${attempt}`, cause: risk ? 'risk' : 'entry_paused',
      request: { targetDecisionId: original.decisionId, orderId: order.orderId, orderLinkId: order.orderLinkId } };
  }
  if (risk && position && !working.length && !intents.some(({ needsReconciliation, status }) =>
    needsReconciliation || !orderOutcomes.has(status))) {
    const previous = intents.filter((intent) => intent.action === 'exit').at(-1);
    return { action: 'exit', decisionKey: `risk:${revision}:${position.openedAtMs ?? ''}:${position.size}:${previous?.decisionId ?? ''}`,
      cause: 'risk', request: { side: position.side === 'Buy' ? 'Sell' : 'Buy', quantity: position.size } };
  }
}
