import { createCodexDecisionTransport } from '../codex-session-observer.mjs';
import { allowsRestingLimits, limitDecimalPattern, readLimitOrder } from '../limit-order.mjs';
import { attachLocalPine, collectLocalPine, isCurrentPineCandle } from '../local-pine-observation.mjs';
import { canIncrease, readScaleIn } from '../scale-in.mjs';
import { uuid } from '../state.mjs';
import { canIncreaseCountertrend, countertrendExit, insideCountertrendStop } from './countertrend-exit.mjs';
import { cozyMarketTools, createCozyMarketTools } from './cozy-market-tools.mjs';
import { countertrendDecisionInstructions, createDecisionCore, decisionInstructions, isEntryAction, liveDecisionSchema, marketDecisionInstructions, readEntryPriceDeviation, recheckDecisionFreshness, rejectEntryRecheck, validateDecision } from './decision-core.mjs';
import { readF7Signals, retainConfirmedF7, scanF7Candidates } from './f7-candidates.mjs';
import { compactPreparedDecision, matchesStrategyPreparation, maxPreparedInputBytes, readCountertrendEntry, readCountertrendPolicy, readReversalEntryCriteria } from './strategy-preparation.mjs';

const liveInstructions = [
  'entriesAllowed is a verified boolean from the runtime. Never recommend open when entriesAllowed is false.',
  'An entry pause is not permission to close a position you do not own. Use only a position and side present in the supplied positions.',
  'When pine is supplied, use only its ready values for the same screener and symbol. An entry requires complete selected indicator settings and ready values for every selected output for that symbol.',
  'Use each Pine screener’s columns, or pine.columns when the screener shares the strategy-wide column catalog.',
  'Apply the strategy criteria to those values. Keep requiredMetrics limited to the screener market metrics. Use only the current turn’s Pine values.',
].join(' ');

const scaleInInstructions = [
  'Check existing positions for exits first. Recommend increase only when entriesAllowed is true, the position has scaleIn, and a fresh signal meets all entry criteria for its symbol and current direction. Cite the same requiredMetrics as for open.',
  'Use open only when openingsAllowed is true and the target side is unoccupied. Never use open to increase an existing position.',
  'config.limits.scaleIn specifies the allowed number, size and timing of increases. exposure shows the reserved and remaining notional in USDT. Keep the original entry time, setup and stop. Never specify a quantity for an increase.',
].join(' ');

const restingInstructions = [
  'Use limitOrder only if the active strategy calls for an explicit limit. Set it to null for an ordinary open or close.',
  'Use decimal strings for price and quantity. Use only a price and quantity supported by the active strategy and supplied evidence.',
  'Choose PostOnly when the strategy requires maker execution. GTC can execute immediately and its remainder remains active.',
  'Set quantity to null for configured entry sizing or for a full close. For a partial exit use reduce, an explicit quantity, and the same fresh evidence and direction required for close.',
  'Use cancel only when the strategy calls for cancelling an exact order from workingOrders. Copy its symbol and orderId, use null for screener, direction, setup and limitOrder, and use an empty requiredMetrics array. Set orderId to null for all other actions.',
].join(' ');

const maxModelInputBytes = 512 * 1024;
const maxPineValueAgeMs = 90_000;
const maxExitAccountAgeMs = 5_000;
const symbolPattern = /^[A-Z0-9]{1,32}USDT$/u;
const orderIdPattern = /^[A-Za-z0-9_-]{1,64}$/u;
const maxWorkingOrders = 100;
const indicatorRefs = (config) => Array.isArray(config?.customIndicators) ? config.customIndicators : [];
const sameScope = (left, right) => left?.symbol === right?.symbol && left?.positionIdx === right?.positionIdx;
const decisionScope = (screener, symbol) => `${screener}\0${symbol}`;
const isDecimal = (value) => typeof value === 'string' && limitDecimalPattern.test(value);

function defaultModel(options) {
  const { COZY_CODEX_COMMAND: codexCommand, COZY_CODEX_MODEL: model, COZY_CODEX_EFFORT: effort } = process.env;
  return createCodexDecisionTransport({ ...options, codexCommand, model, effort });
}

const freeze = (decision) => Object.freeze({ ...decision, requiredMetrics: Object.freeze([...decision.requiredMetrics]),
  ...(decision.limitOrder && { limitOrder: Object.freeze(decision.limitOrder) }),
});
const wait = (reason) => freeze({ action: 'wait', symbol: null, screener: null, direction: null, setup: null, requiredMetrics: [], reason });
const noEvidence = wait('Недостаточно подтверждённых данных');
const skipped = wait('Торговое предложение сейчас не запрашивается');
const invalid = wait('Ответ модели получен, но не прошёл проверку формата или рыночных условий.');
const noResponse = wait('Не удалось получить ответ от модели.');
const modelDisconnected = wait('Связь с Codex прервалась. Рантайм попробует подключиться в следующем цикле.');
const modelRecovered = 'Связь с Codex восстановлена. ';
const entryBlocked = wait('Риск-контроль не разрешил предложенный вход.');
const reversalDisabled = wait('Вход на разворот не включён в подготовленных правилах стратегии.');
const scanIncomplete = wait('Не удалось проверить все группы инструментов F7. Новые входы отложены до следующего цикла.');
const pineUnavailable = wait('Для входа нужны свежие значения всех выбранных кастомных индикаторов.');
const preparationChanged = wait('Активная ревизия изменилась. Подготовьте новый план стратегии.');
const preparationTooLarge = wait('Данные для модели превышают лимит 32 КиБ. Уточните метрики и историю в плане.');
const preparationEvidenceMissing = wait('Модель сослалась на метрику, которую не получила для этого тикера в текущем цикле.');
const entryDeviationUnavailable = wait('Скринер не подтвердил отклонение цены, необходимое для выбранной стороны входа.');
const countertrendNoExit = wait('Условия выхода по позиции сейчас не подтверждены.');

function freshAccount(account, environment, accountAsOfMs, nowMs) {
  return account?.environment === environment &&
    Number.isSafeInteger(accountAsOfMs) && accountAsOfMs > 0 && Number.isSafeInteger(nowMs) &&
    nowMs >= accountAsOfMs && nowMs - accountAsOfMs <= maxExitAccountAgeMs;
}

function readyExitAccount(account, environment, accountAsOfMs, nowMs) {
  return account?.ready === true && Array.isArray(account.positions) && freshAccount(account, environment, accountAsOfMs, nowMs);
}

function eligibleIncreases({ account, accountAsOfMs, nowMs, agentId, config, revision, manualScopes, countertrend }) {
  if (!readyExitAccount(account, config.environment, accountAsOfMs, nowMs) ||
      !Array.isArray(manualScopes) || !Array.isArray(account.orders)) return [];
  return account.positions.filter((row) => row?.ownerAgentId === agentId && canIncrease(row, config, revision, nowMs) &&
    !manualScopes.some((scope) => sameScope(scope, row)) &&
    account.positions.filter((other) => sameScope(other, row)).length === 1 &&
    !account.orders.some((order) => order?.open !== false && sameScope(order, row)) &&
    (!countertrend || canIncreaseCountertrend(row, nowMs, countertrend)));
}

function projectScaleIn(sample, candidates, policy, exposure) {
  sample.input.config.limits.scaleIn = policy;
  if (isDecimal(exposure?.reservedNotionalUsdt) && isDecimal(exposure?.remainingNotionalUsdt)) {
    const { reservedNotionalUsdt, remainingNotionalUsdt } = exposure;
    sample.input.exposure = { reservedNotionalUsdt, remainingNotionalUsdt };
  }
  for (const [index, position] of sample.evidence.positions.entries()) {
    const candidate = candidates.find((row) => sameScope(row, position));
    if (!candidate) continue;
    const { adds, revision, lastFillAtMs, firstEntryPrice } = candidate.scaleIn;
    position.scaleIn = { adds, revision, lastFillAtMs, firstEntryPrice };
    sample.input.positions[index].scaleIn = { ...position.scaleIn };
  }
}

function projectWorkingOrders({ account, environment, accountAsOfMs, nowMs, agentId, manualScopes }) {
  if ((account?.ready !== true && account?.ordersReady !== true) || !freshAccount(account, environment, accountAsOfMs, nowMs) ||
      !Array.isArray(account.orders) || !Array.isArray(manualScopes)) return [];
  const duplicates = new Set();
  const seen = new Set();
  for (const order of account.orders) {
    if (seen.has(order?.orderId)) duplicates.add(order?.orderId);
    seen.add(order?.orderId);
  }
  const orders = [];
  for (const order of account.orders) {
    if (orders.length >= maxWorkingOrders) break;
    if (order?.ownerAgentId !== agentId || order.open !== true || !symbolPattern.test(order.symbol ?? '') ||
        ![0, 1, 2].includes(order.positionIdx) || !['Buy', 'Sell'].includes(order.side) || typeof order.reduceOnly !== 'boolean' ||
        typeof order.orderId !== 'string' || !orderIdPattern.test(order.orderId) || duplicates.has(order.orderId) ||
        manualScopes.some((scope) => sameScope(scope, order))) continue;
    const { orderId, symbol, positionIdx, side, reduceOnly, price, quantity, timeInForce, filledQuantity, remainingQuantity } = order;
    const terms = readLimitOrder({ price, quantity, timeInForce });
    if (!terms?.quantity || !isDecimal(filledQuantity) || !isDecimal(remainingQuantity)) continue;
    orders.push({ orderId, symbol, positionIdx, side, reduceOnly, ...terms, filledQuantity, remainingQuantity });
  }
  return orders;
}

const pct = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 });
function exitExplanation(result, policy) {
  if (result.kind === 'adverseMove') {
    return `Стоп стратегии. После ${policy.stopAfterSeconds} с движение против позиции достигло ${pct.format(-result.movePct)}% при отклонении на входе ${pct.format(result.entryDeviationPct)}%.`;
  }
  if (result.kind === 'recovery') {
    return `Тейк-профит стратегии. Цена прошла ${pct.format(result.movePct)}% в сторону позиции при цели восстановления ${pct.format(result.targetMovePct)}%.`;
  }
  return `Выход стратегии по времени. Позиция удерживается не менее ${policy.profitableAfterSeconds} с и показывает положительный PnL.`;
}

function readyPineRow(pine, screener, symbol) {
  const scope = pine?.screeners?.find(({ name }) => name === screener);
  if (!scope?.selectionComplete) return undefined;
  const columns = scope.columns ?? pine.columns;
  const row = scope.rows.find((row) => row.symbol === symbol);
  if (!columns?.length || !row || row.indicators.length !== columns.length || row.indicators.some(({ status }) => status !== 'ready')) return undefined;
  return { columns, row };
}

const modelFailures = new Map([
  ['CODEX_SESSION_CLOSED', modelDisconnected],
  ['CODEX_TIMEOUT', wait('Модель не ответила за отведённое время.')],
  ['CODEX_INVALID_OUTPUT', wait('Не удалось прочитать ответ модели в ожидаемом формате.')],
  ['CODEX_TURN_FAILED', wait('Модель не завершила ответ.')],
  ['CODEX_BUSY', wait('Модель ещё обрабатывает предыдущую проверку.')],
  ['CODEX_AUTH_REQUIRED', wait('Сессия Codex не авторизована.')],
]);

async function untilAbort(task, signal) {
  if (signal.aborted) return undefined;
  let notify;
  const aborted = new Promise((resolve) => { notify = () => resolve(undefined); });
  signal.addEventListener('abort', notify, { once: true });
  try { return await Promise.race([task, aborted]); }
  finally { signal.removeEventListener('abort', notify); }
}

/** Semantic proposals only. The caller, not the model or adapter, owns every trade gate and exchange operation. */
export function createAdapter({ agentId } = {}, {
  createModel = defaultModel, core = createDecisionCore(), now = Date.now, onUsage, onModelAttempt, readStrategyPine,
  strategyPreparation, apiOrigin, marketFetch,
} = {}) {
  if (typeof agentId !== 'string' || !uuid.test(agentId) || typeof createModel !== 'function' || typeof core?.build !== 'function' ||
      typeof now !== 'function' || (onUsage !== undefined && typeof onUsage !== 'function') ||
      (onModelAttempt !== undefined && typeof onModelAttempt !== 'function') ||
      (readStrategyPine !== undefined && typeof readStrategyPine !== 'function')) throw new TypeError('Invalid live decision adapter configuration');
  const withMarketTools = apiOrigin !== undefined;
  const countertrendPrepared = Boolean(strategyPreparation?.countertrendExit);
  const baseInstructions = withMarketTools ? marketDecisionInstructions(countertrendPrepared)
    : countertrendPrepared ? countertrendDecisionInstructions : decisionInstructions;
  const shutdown = new AbortController();
  const prepared = new WeakMap();
  let latestRevision, pending, model, modelWithPine, modelWithRestingLimits, modelWithScaleIn, modelChange, closing, lastCountertrendExit;
  let scanOffset = 0;
  let modelConnectionLost = false;
  let reportModelRecovery = false;

  function build({ context, account, nowMs, workingOrders, countertrendCandidates }) {
    if (shutdown.signal.aborted || context?.agentId !== agentId || !Number.isSafeInteger(context?.revision) || context.revision < 1 ||
        context.config?.mode !== 'trade' || (latestRevision !== undefined && context.revision < latestRevision)) return undefined;
    if (context.revision !== latestRevision) {
      latestRevision = context.revision;
      scanOffset = 0;
      pending?.abort.abort();
      if (!indicatorRefs(context.config).length) readStrategyPine?.clear?.();
    }
    try { return core.build({ context, account, agentId, nowMs, workingOrders, countertrendCandidates }); }
    catch { return undefined; }
  }

  async function getModel(withPine, withRestingLimits, withScaleIn, signal) {
    const disconnected = modelConnectionLost || model?.disconnected === true;
    if (model && modelWithPine === withPine && modelWithRestingLimits === withRestingLimits &&
        modelWithScaleIn === withScaleIn && !disconnected) return model;
    if (disconnected) reportModelRecovery = true;
    const previous = model;
    model = undefined;
    modelConnectionLost = false;
    modelChange = (async () => {
      await previous?.close();
      if (signal.aborted) return undefined;
      const instructions = [baseInstructions, liveInstructions, ...(withScaleIn ? [scaleInInstructions] : []),
        ...(withRestingLimits ? [restingInstructions] : [])].join(' ');
      const created = await createModel({ instructions,
        outputSchema: liveDecisionSchema(withRestingLimits, withScaleIn),
        ...(withMarketTools && { tools: cozyMarketTools }),
        ...(onUsage && { onUsage }) });
      if (!created || typeof created.decide !== 'function' || typeof created.close !== 'function') return undefined;
      if (signal.aborted) {
        await created.close();
        return undefined;
      }
      model = created;
      modelWithPine = withPine;
      modelWithRestingLimits = withRestingLimits;
      modelWithScaleIn = withScaleIn;
      return created;
    })();
    try { return await modelChange; }
    finally { modelChange = undefined; }
  }

  function pineStillCurrent({ columns, row, receipt }, at) {
    const timeIsCurrent = row.indicators.every(({ asOfMs, candleOpenTimeMs }, index) =>
      at >= asOfMs && at - asOfMs <= maxPineValueAgeMs && isCurrentPineCandle(columns[index].timeframe, candleOpenTimeMs, at));
    if (!timeIsCurrent) return false;
    if (typeof readStrategyPine?.isCurrent !== 'function') return true;
    try { return readStrategyPine.isCurrent(receipt) === true; } catch { return false; }
  }

  function verifyProposal(decision, onRejection) {
    const original = prepared.get(decision);
    if (shutdown.signal.aborted) return rejectEntryRecheck(onRejection, 'cancelled');
    if (!original) return rejectEntryRecheck(onRejection, 'unknownProposal');
    if (original.revision !== latestRevision) return rejectEntryRecheck(onRejection, 'revisionChanged');
    if (original.signal.aborted) return rejectEntryRecheck(onRejection, 'cancelled');
    return original;
  }

  async function refreshF7Entry(decision) {
    const original = verifyProposal(decision);
    if (!original?.f7 || !isEntryAction(decision.action)) return false;
    const { f7, signal } = original;
    f7.receipt = undefined;
    const { screener: name, symbol, direction } = decision;
    const input = { screeners: [{ name, rows: [{ symbol }] }], watchlist: [] };
    const collected = await collectLocalPine(input, { agentId, signal,
      readPine: (request, options) => f7.readPine(request, { ...options, waitForCompletion: true, retainSnapshots: true }),
    });
    const nowMs = now();
    if (!collected.response || verifyProposal(decision) !== original || !pineStillCurrent(original.pine, nowMs) ||
        readStrategyPine.isCurrent(collected.response) !== true) return false;
    const signals = readF7Signals(collected, { pair: f7.pair, nowMs, maxAgeMs: maxPineValueAgeMs,
      isColumnCurrent: f7.isColumnCurrent });
    if (signals.get(decisionScope(name, symbol)) !== (direction === 'long' ? 1 : -1)) return false;
    f7.receipt = collected.response;
    return true;
  }

  function countertrendExits(account, accountAsOfMs, manualScopes, policy) {
    const candidates = [];
    for (const row of account.positions) {
      if (row?.ownerAgentId !== agentId || !symbolPattern.test(row.symbol) || ![0, 1, 2].includes(row.positionIdx) ||
          manualScopes.some((scope) => sameScope(scope, row)) || account.positions.filter((item) => sameScope(item, row)).length !== 1) continue;
      const result = countertrendExit(row, accountAsOfMs, policy);
      if (result) candidates.push({ row, result });
    }
    return candidates;
  }

  function planAccountExit({ context, account, accountAsOfMs, manualScopes, policy, signal, at }) {
    if (!Array.isArray(manualScopes) || !readyExitAccount(account, context.config.environment, accountAsOfMs, at)) return;
    const candidates = countertrendExits(account, accountAsOfMs, manualScopes, policy);
    const adverse = candidates.filter(({ result }) => result.kind === 'adverseMove');
    const eligible = adverse.length ? adverse : candidates;
    if (!eligible.length) return;
    const previous = eligible.findIndex(({ row }) => sameScope(row, lastCountertrendExit));
    const { row, result } = eligible[(previous + 1) % eligible.length];
    const { symbol, positionIdx, side: exposedSide } = row;
    const proposal = freeze({ action: 'close', symbol, positionIdx, exposedSide,
      direction: exposedSide === 'Buy' ? 'long' : 'short', setup: null, screener: null,
      requiredMetrics: [], reason: exitExplanation(result, policy),
      ...(result.kind !== 'adverseMove' && { profitExit: Object.freeze({ targetNetPct: result.targetMovePct ?? 0, roundTripFeePct: 0 }) }),
    });
    lastCountertrendExit = { symbol, positionIdx };
    prepared.set(proposal, { revision: context.revision, signal: signal ?? shutdown.signal,
      exit: { position: { ...row }, accountAsOfMs, environment: context.config.environment, policy, kind: result.kind } });
    return proposal;
  }

  return {
    liveDecisions: true,
    ...(strategyPreparation?.countertrendExit && { accountRuleExits: true }),
    ...(strategyPreparation?.countertrendEntry && { refreshF7Entry }),
    sample({ context, account, nowMs = now() } = {}) { return Boolean(build({ context, account, nowMs })?.input); },
    async decide({ purpose = 'live', context, account, accountAsOfMs, manualScopes = [], entriesAllowed,
      openingsAllowed = entriesAllowed, exposure, signal, onModelStart, onModelUsage } = {}) {
      if (shutdown.signal.aborted || signal?.aborted || purpose !== 'live') return skipped;
      const at = now();
      const withRestingLimits = allowsRestingLimits(context?.config);
      const workingOrders = withRestingLimits ? projectWorkingOrders({
        account, environment: context.config.environment, accountAsOfMs, nowMs: at, agentId, manualScopes,
      }) : undefined;
      let sample = build({ context, account, nowMs: at, workingOrders });
      if (pending) return skipped;
      if (!sample && latestRevision !== context?.revision) return noEvidence;
      if (!context?.config || context.agentId !== agentId || context.config.mode !== 'trade') return noEvidence;
      const revision = context.revision;
      if (strategyPreparation && !matchesStrategyPreparation(strategyPreparation, { agentId, revision, config: context.config })) {
        return preparationChanged;
      }
      const countertrend = readCountertrendPolicy(strategyPreparation, context.config);
      if (countertrend) {
        const exit = planAccountExit({ context, account, accountAsOfMs, manualScopes, policy: countertrend, signal, at });
        if (exit) return exit;
      }
      const scaleIn = strategyPreparation?.strategyState ? undefined : readScaleIn(context.config);
      const scaleContext = { agentId, config: context.config, revision, manualScopes, countertrend };
      const candidates = scaleIn && entriesAllowed === true
        ? eligibleIncreases({ ...scaleContext, account, accountAsOfMs, nowMs: at }) : [];
      const pair = readCountertrendEntry(strategyPreparation, context.config);
      if (!sample?.input && !pair) return noEvidence;
      if (pair && !entriesAllowed && !workingOrders?.length) return entryBlocked;
      const plannedReversal = readReversalEntryCriteria(strategyPreparation, context.config);
      const reversalEntryCriteria = plannedReversal && sample.input.config.entryCriteria?.includes(plannedReversal)
        ? plannedReversal : undefined;
      let evidence, allowEntry;
      const references = indicatorRefs(context.config);
      const withPine = references.length > 0;
      const readPine = (request, options) => readStrategyPine?.({ ...request, revision, references }, options);
      const isColumnCurrent = (response, column) => readStrategyPine?.isColumnCurrent?.(response, column) === true;
      const turn = { abort: new AbortController() };
      let turnSignal;
      try { turnSignal = AbortSignal.any([shutdown.signal, turn.abort.signal, ...(signal ? [signal] : [])]); }
      catch { return skipped; }
      pending = turn;
      let transport;
      const task = (async () => {
        if (turnSignal.aborted) return undefined;
        let scan;
        if (pair) {
          const occupied = new Set((account?.positions ?? [])
            .filter(({ size }) => size !== 0 && !/^0+(?:\.0+)?$/u.test(size)).map(({ symbol }) => symbol));
          const eligible = (symbol, side, price) => occupied.has(symbol)
            ? candidates.some((row) => row.symbol === symbol && row.side === side && insideCountertrendStop(row, price))
            : openingsAllowed === true;
          scan = entriesAllowed === true ? await scanF7Candidates({ context, eligible, now, agentId, signal: turnSignal,
            minEntryDeviationPct: countertrend.minEntryDeviationPct, readPine, pair, maxAgeMs: maxPineValueAgeMs,
            isColumnCurrent, offset: scanOffset }) : { candidates: new Map(), coverage: new Map(), nextOffset: 0 };
          if (turnSignal.aborted) return undefined;
          scanOffset = scan.nextOffset;
          if (scanOffset && !workingOrders?.length) return { failure: scanIncomplete };
          if (scanOffset) scan.candidates.clear();
          sample = build({ context, account, nowMs: now(), workingOrders, countertrendCandidates: scan.candidates });
          if (!sample?.input) return { failure: noEvidence };
          for (const screener of sample.input.screeners) {
            screener.pineScan = scan.coverage.get(screener.name);
            if (!screener.pineScan?.complete) screener.coverage.candidatesComplete = false;
          }
        }
        if (scaleIn) projectScaleIn(sample, candidates, scaleIn, exposure);
        evidence = { ...sample.evidence, allowReversal: Boolean(reversalEntryCriteria) };
        allowEntry = entriesAllowed === true && sample.evidence.samples.size > 0;
        // The projection carries verified scope and order references without account credentials or arbitrary state.
        const fullInput = { ...sample.input, entriesAllowed: allowEntry,
          ...(scaleIn && { openingsAllowed: allowEntry && openingsAllowed === true }), ...(reversalEntryCriteria && { reversalEntryCriteria }) };
        const modelInput = strategyPreparation ? compactPreparedDecision(fullInput, strategyPreparation) : fullInput;
        if (!modelInput) return { failure: preparationTooLarge };
        let receipt, confirmed;
        if (withPine && sample.evidence.samples.size) {
          const pineInput = { ...modelInput, watchlist: pair && scaleIn ? [] : modelInput.positions };
          const collected = await collectLocalPine(pineInput, { agentId, signal: turnSignal,
            readPine: pair ? (request, options) => readPine(request, { ...options, waitForCompletion: true }) : readPine,
          });
          receipt = collected.response;
          attachLocalPine(pineInput, collected, strategyPreparation ? maxPreparedInputBytes : maxModelInputBytes, {
            nowMs: now(), maxValueAgeMs: maxPineValueAgeMs, strategySelection: true,
          });
          modelInput.pine = pineInput.pine ?? { status: 'unavailable' };
          if (pair) {
            // A broad observation can tolerate forming-bar updates. Only a separate strict receipt authorizes entry.
            const strict = readStrategyPine?.isCurrent?.(receipt) === true ?
              readF7Signals(collected, { pair, nowMs: now(), maxAgeMs: maxPineValueAgeMs, isColumnCurrent }) : new Map();
            confirmed = new Set();
            for (const { name, rows } of modelInput.screeners) for (const { symbol } of rows) {
              const id = decisionScope(name, symbol);
              if (scan.candidates.has(id) && strict.get(id) === scan.candidates.get(id) &&
                  readyPineRow(modelInput.pine, name, symbol)) confirmed.add(id);
            }
            retainConfirmedF7(modelInput, fullInput, confirmed);
          }
          const hasPineCandidate = confirmed ? confirmed.size > 0 : modelInput.screeners.some(({ name, rows }) =>
            rows.some(({ symbol }) => readyPineRow(modelInput.pine, name, symbol)));
          modelInput.entriesAllowed = allowEntry && hasPineCandidate;
          if (scaleIn && !modelInput.entriesAllowed) modelInput.openingsAllowed = false;
        }
        if (strategyPreparation) {
          if (!modelInput.entriesAllowed && !modelInput.positions.length && !modelInput.workingOrders?.length) {
            return { failure: allowEntry ? pineUnavailable : entryBlocked };
          }
          if (Buffer.byteLength(JSON.stringify(modelInput)) > maxPreparedInputBytes) return { failure: preparationTooLarge };
        }
        if (turnSignal.aborted) return undefined;
        transport = await getModel(withPine, withRestingLimits, Boolean(scaleIn), turnSignal);
        if (!transport || turnSignal.aborted) return undefined;
        if (onModelAttempt) {
          try { void Promise.resolve(onModelAttempt()).catch(() => undefined); }
          catch { /* Telemetry must not gate a decision or expose an error. */ }
        }
        const disclosedMetrics = new Map();
        let onToolCall;
        if (withMarketTools) {
          const positions = fullInput.positions.map(({ symbol }) => symbol);
          const readMarket = createCozyMarketTools({
            origin: apiOrigin, frameAsOfMs: evidence.nowMs, fetchImpl: marketFetch,
            scopes: fullInput.screeners.map(({ name, rows }) => ({ name, rows, positions })),
            onReadMetrics(screener, symbol, metrics) {
              const key = decisionScope(screener, symbol);
              const disclosed = disclosedMetrics.get(key) ?? new Set();
              for (const metric of metrics) disclosed.add(metric);
              disclosedMetrics.set(key, disclosed);
            },
          });
          onToolCall = (name, args, { signal: toolSignal } = {}) =>
            readMarket(name, args, { signal: toolSignal ? AbortSignal.any([toolSignal, turnSignal]) : turnSignal });
        }
        const raw = await transport.decide(modelInput, turnSignal, { onModelStart, onModelUsage, ...(onToolCall && { onToolCall }) });
        return { raw, decisionAtMs: now(), pine: modelInput.pine, receipt, confirmed, disclosedMetrics };
      })().catch((error) => {
        if (transport && error?.code === 'CODEX_SESSION_CLOSED') modelConnectionLost = true;
        return { failure: modelFailures.get(error?.code) ?? noResponse };
      })
        .finally(() => { if (pending === turn) pending = undefined; });
      const outcome = await untilAbort(task, turnSignal);
      if (turnSignal.aborted || latestRevision !== revision) return skipped;
      if (outcome?.failure) return outcome.failure;
      if (outcome?.raw === undefined) return noResponse;
      if (isEntryAction(outcome.raw?.action) && outcome.raw.setup === 'reversal' && !evidence.allowReversal) return reversalDisabled;
      const checked = validateDecision(outcome.raw, evidence);
      if (!checked) return invalid;
      if (countertrend && ['close', 'reduce'].includes(checked.action)) return countertrendNoExit;
      const disclosed = outcome.disclosedMetrics.get(decisionScope(checked.screener, checked.symbol));
      if (strategyPreparation && checked.requiredMetrics.some((metric) => !strategyPreparation.metrics.includes(metric) && !disclosed?.has(metric))) {
        return preparationEvidenceMissing;
      }
      const entry = isEntryAction(checked.action);
      if ((entry && !allowEntry) || (checked.action === 'open' && openingsAllowed !== true)) return entryBlocked;
      let increase;
      if (checked.action === 'increase') {
        const position = evidence.positions.find((p) => p.symbol === checked.symbol && p.direction === checked.direction);
        const row = candidates.find((item) => sameScope(item, position));
        if (!row) return entryBlocked;
        if (countertrend) {
          const price = evidence.samples.get(decisionScope(checked.screener, checked.symbol)).sample.metrics.current_price;
          if (!canIncreaseCountertrend(row, outcome.decisionAtMs, countertrend) || !insideCountertrendStop(row, price) ||
              (checked.limitOrder && !insideCountertrendStop(row, checked.limitOrder.price))) return entryBlocked;
        }
        checked.positionIdx = row.positionIdx;
        increase = { ...scaleContext, accountAsOfMs, position: { ...row, scaleIn: { ...row.scaleIn } } };
      }
      if (countertrend && entry) {
        const deviation = readEntryPriceDeviation(checked, evidence);
        const signedMagnitude = checked.direction === 'long' ? -deviation : deviation;
        if (!Number.isFinite(deviation) || Math.abs(deviation) > 1_000_000 || signedMagnitude < countertrend.minEntryDeviationPct) {
          return entryDeviationUnavailable;
        }
        if (checked.action === 'open') checked.entryPriceDeltaPct = deviation;
        if (!checked.requiredMetrics.includes('price_delta_per')) checked.requiredMetrics.push('price_delta_per');
      }
      let pine;
      if (pair && entry && !outcome.confirmed?.has(decisionScope(checked.screener, checked.symbol))) {
        return pineUnavailable;
      }
      if (entry && withPine) {
        const row = readyPineRow(outcome.pine, checked.screener, checked.symbol);
        if (!row) return pineUnavailable;
        pine = { ...row, receipt: outcome.receipt };
        if (!pineStillCurrent(pine, outcome.decisionAtMs)) return pineUnavailable;
      }
      if (withPine && checked.action !== 'cancel') checked.reason = ['ready', 'partial'].includes(outcome.pine?.status)
        ? 'Модель оценила стратегию с локальными значениями кастомных индикаторов.'
        : 'Модель оценила стратегию. Свежие значения кастомных индикаторов недоступны.';
      if (reportModelRecovery) {
        checked.reason = `${modelRecovered}${checked.reason}`.slice(0, 500).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
        reportModelRecovery = false;
      }
      const result = freeze(checked);
      if (entry || ['reduce', 'close'].includes(result.action)) prepared.set(result, {
        revision, evidence, signal: turnSignal, decisionAtMs: outcome.decisionAtMs, pine, increase,
        ...(pair && entry && { f7: { pair, readPine, isColumnCurrent } }),
      });
      return result;
    },
    revalidateDecision(decision, { onRejection, atDispatch = false, account, accountAsOfMs } = {}) {
      const original = verifyProposal(decision, onRejection);
      if (!original || original.exit) return false;
      const checkAtMs = original.f7 || (original.increase && atDispatch) ? now() : original.decisionAtMs;
      if (checkAtMs < original.decisionAtMs) return rejectEntryRecheck(onRejection, 'invalidTime');
      if (original.increase && (account !== undefined || atDispatch)) {
        const { position, ...settings } = original.increase;
        const row = eligibleIncreases({ ...settings, account, accountAsOfMs, nowMs: now() })
          .find((item) => sameScope(item, decision));
        if (!row || accountAsOfMs < settings.accountAsOfMs || row.side !== position.side || row.size !== position.size ||
            row.entryPrice !== position.entryPrice || row.openedAtMs !== position.openedAtMs ||
            row.entryPriceDeltaPct !== position.entryPriceDeltaPct || row.scaleIn.adds !== position.scaleIn.adds ||
            row.scaleIn.tradeId !== position.scaleIn.tradeId || row.scaleIn.lastFillAtMs !== position.scaleIn.lastFillAtMs ||
            row.scaleIn.firstEntryPrice !== position.scaleIn.firstEntryPrice)
          return rejectEntryRecheck(onRejection, 'unverified', 'Состояние позиции или условия добора изменились.');
        if (settings.countertrend && countertrendExits(account, accountAsOfMs, settings.manualScopes, settings.countertrend).length)
          return rejectEntryRecheck(onRejection, 'unverified', 'До добора нужно закрыть другую позицию по условиям стратегии.');
      }
      const { entryPriceDeltaPct: _entryPriceDeltaPct, positionIdx: _positionIdx, ...validatedDecision } = decision;
      if (!recheckDecisionFreshness(validatedDecision, {
        initialEvidence: original.evidence, decisionAtMs: checkAtMs, onRejection,
      })) return false;
      if (atDispatch && original.f7 && (!original.f7.receipt || readStrategyPine.isCurrent(original.f7.receipt) !== true)) {
        return rejectEntryRecheck(onRejection, 'unverified', pineUnavailable.reason);
      }
      return !original.pine || pineStillCurrent(original.pine, now()) || rejectEntryRecheck(onRejection, 'unverified', pineUnavailable.reason);
    },
    revalidateAccountExit(decision, { account, accountAsOfMs, nowMs = now(), manualScopes = [], onRejection } = {}) {
      const original = verifyProposal(decision, onRejection);
      if (!original) return false;
      const exit = original.exit;
      if (!exit || !Array.isArray(manualScopes) || manualScopes.some((scope) => sameScope(scope, decision)) ||
          accountAsOfMs < exit.accountAsOfMs || !readyExitAccount(account, exit.environment, accountAsOfMs, nowMs)) {
        return rejectEntryRecheck(onRejection, 'unverified', 'Не подтверждён свежий снимок для выхода по стратегии.');
      }
      const matches = account.positions.filter((row) => sameScope(row, decision));
      const [row] = matches;
      if (matches.length !== 1 || row.ownerAgentId !== agentId || row.side !== decision.exposedSide ||
          row.openedAtMs !== exit.position.openedAtMs || row.entryPrice !== exit.position.entryPrice ||
          row.entryPriceDeltaPct !== exit.position.entryPriceDeltaPct || row.size !== exit.position.size ||
          row.scaleIn?.firstEntryPrice !== exit.position.scaleIn?.firstEntryPrice) {
        return rejectEntryRecheck(onRejection, 'unverified', 'Состояние позиции изменилось до отправки заявки.');
      }
      const current = countertrendExit(row, accountAsOfMs, exit.policy);
      return current?.kind === exit.kind || rejectEntryRecheck(onRejection, 'unverified', 'Условие выхода по стратегии больше не подтверждается.');
    },
    close() {
      if (!closing) {
        shutdown.abort();
        closing = Promise.allSettled([
          Promise.resolve().then(async () => {
            await modelChange?.catch(() => undefined);
            await model?.close();
          }),
          Promise.resolve().then(() => readStrategyPine?.close?.()),
        ]).then(() => undefined);
      }
      return closing;
    },
  };
}
