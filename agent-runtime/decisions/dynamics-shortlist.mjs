const symbolPattern = /^[A-Z0-9]{1,32}USDT$/;
const candidateIdPattern = /^[A-Z0-9]{1,32}USDT:(long|short)$/;
const maximumShortlist = 5;
const maximumContextChecks = 8;
const contextConcurrency = 4;
const maximumJournalCharacters = 500;
const displayNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 });
const displayEvidence = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 8 });
const show = (value) => Number.isFinite(value) ? displayNumber.format(value) : 'неизвестно';
const positionScope = ({ symbol, positionIdx }) => `${symbol}:${positionIdx}`;

export const dynamicsChoiceSchema = {
  type: 'object', additionalProperties: false, required: ['candidateId'],
  properties: { candidateId: { anyOf: [{ type: 'string', pattern: candidateIdPattern.source }, { type: 'null' }] } },
};

function freezeResult(result) {
  return Object.freeze(result);
}

function wait(result, code, reason, source = 'rules') {
  return freezeResult({ ...result, action: 'wait', source, code, reason: withDynamicsContextReason(reason, result) });
}

function compareIds(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function openProposal(result, candidate, source) {
  const { symbol, direction, priceStepsPct, activity, deviation, impulse, setup, marketContext } = candidate;
  const side = direction === 'long' ? 'лонг' : 'шорт';
  const accountNote = result.simulationOnly ? ' Это сигнал в режиме наблюдения, счёт не проверялся.' : '';
  const scenario = marketContext ? (setup === 'reversal' ?
    ` Разворот, отскок от уровня ${show(marketContext.bouncePct)}%.` : ' Продолжение движения.') +
    ` Изменение за 15 и 60 минут ${show(marketContext.trend15Pct)}% и ${show(marketContext.trend60Pct)}%.` : '';
  const turnover = Number.isFinite(marketContext?.turnoverRatio5m) ?
    ` Средний оборот последних 5 минут ×${show(marketContext.turnoverRatio5m)} к предыдущим 10.` : '';
  const reason = `${symbol} проходит правила на ${side}.${scenario} Два шага цены ${priceStepsPct.map(show).join('% и ')}%. ` +
    `Число смен стороны тейкера ${show(activity)}, отклонение ${show(deviation)}, импульс ${show(impulse)} п.п.${turnover}${accountNote}`;
  return freezeResult({ ...result, action: 'open', source,
    code: source === 'model' ? 'shortlistChoice' : 'singleCandidate', reason: withDynamicsContextReason(reason, result),
    symbol, direction, ...(setup && { setup }), candidate });
}

const positionReasons = {
  netTarget: 'Достигнута чистая цель прибыли.',
  feeCovered: 'После целевого срока прибыль покрывает комиссию.',
  beforeRelaxation: 'Целевое время удержания ещё не прошло.',
  belowFee: 'Прибыль ниже оценочной комиссии.',
  missingOpenTime: 'Время открытия позиции не подтверждено.',
  invalidPosition: 'Недостаточно данных позиции для решения.',
  stalePosition: 'Снимок позиции устарел.',
};

function positionProposal(base, { position, result }, contextNote) {
  const { symbol, positionIdx, direction } = position;
  const { action, code, ageSeconds, grossPct, netPct } = result;
  const estimate = [
    Number.isFinite(ageSeconds) && `Возраст позиции ${show(ageSeconds)} с.`,
    Number.isFinite(grossPct) && `Валовый PnL ${show(grossPct)}%.`,
    Number.isFinite(netPct) && `Оценка после комиссии ${show(netPct)}%.`,
  ].filter(Boolean).join(' ');
  const note = positionReasons[code] ?? 'Проверены условия сопровождения позиции.';
  const reason = withDynamicsContextReason([symbol + '.', estimate, note, contextNote].filter(Boolean).join(' '), base);
  return freezeResult({ ...base, action, source: 'rules', code,
    reason, symbol, positionIdx, direction });
}

function showEvidence(value) {
  if (!Number.isFinite(value)) return 'неизвестно';
  if (value !== 0 && (Math.abs(value) < 1e-6 || Math.abs(value) >= 1e7)) return value.toExponential(3).replace('.', ',');
  return displayEvidence.format(value);
}

const rejectionReasons = {
  entryEvidenceInvalid: () => 'не подтверждён быстрый импульс',
  historyUnavailable: () => 'нет свечей',
  incompleteHistory: () => 'нет 60 последовательных закрытых свечей',
  staleHistory: ({ candleEndMs, lastCandleEndMs }) => `окно свечей отстаёт на ${showEvidence((candleEndMs - lastCandleEndMs) / 60_000)} мин`,
  trendUnavailable: () => 'не подтверждены тренд и ATR',
  trendDisagreement: ({ trend15Pct, trend60Pct }) => `тренды 15 и 60 мин расходятся (${showEvidence(trend15Pct)}% / ${showEvidence(trend60Pct)}%)`,
  weakTrend: ({ trend15Pct, trend60Pct, atrPct }) =>
    `слабый тренд за 15 и 60 мин (${showEvidence(trend15Pct)}% / ${showEvidence(trend60Pct)}%, ATR ${showEvidence(atrPct)}%)`,
  priceAwayFromClose: ({ distanceAtr }) => `цена ушла от закрытия на ${showEvidence(distanceAtr)} ATR при пределе 3`,
  level15m: ({ level, levelDistanceAtr }) =>
    `цена вне допуска относительно 15-минутного уровня ${showEvidence(level)} (${showEvidence(levelDistanceAtr)} ATR)`,
  pivot5m: ({ level, levelDistanceAtr, previousDistanceAtr }) =>
    `пробой 5-минутного уровня ${showEvidence(level)} не подтверждён (${showEvidence(previousDistanceAtr)} / ${showEvidence(levelDistanceAtr)} ATR)`,
  pivotOvershoot: ({ level, levelDistanceAtr }) =>
    `цена ушла от 5-минутного уровня ${showEvidence(level)} на ${showEvidence(levelDistanceAtr)} ATR при пределе 1`,
  bounceTooSmall: ({ bouncePct, minBouncePct }) => `отскок ${showEvidence(bouncePct)}% меньше ${showEvidence(minBouncePct)}%`,
  signalExpired: ({ expiredByMs }) => `сигнал устарел на ${showEvidence(expiredByMs / 1000)} с`,
  contextUnclassified: () => 'свечной сценарий не подтверждён',
};

const rejectionEvidenceFields = ['candleEndMs', 'lastCandleEndMs', 'trend15Pct', 'trend60Pct', 'atrPct', 'distanceAtr',
  'level', 'levelDistanceAtr', 'previousDistanceAtr', 'bouncePct', 'minBouncePct', 'expiredByMs'];

function contextRejection({ symbol, direction }, detail) {
  const code = typeof detail?.code === 'string' && Object.hasOwn(rejectionReasons, detail.code) ? detail.code : 'contextUnclassified';
  const evidence = Object.fromEntries(rejectionEvidenceFields.flatMap((field) => {
    const value = detail?.evidence?.[field];
    return Number.isFinite(value) ? [[field, value]] : [];
  }));
  return Object.freeze({ symbol, direction, code, ...(Object.keys(evidence).length && { evidence: Object.freeze(evidence) }) });
}

export function withDynamicsContextReason(reason, { contextRejections } = {}) {
  if (!contextRejections?.length) return reason;
  const details = contextRejections.map(({ symbol, direction, code, evidence }) =>
    `${symbol} ${direction === 'long' ? 'лонг' : 'шорт'} — ${rejectionReasons[code](evidence ?? {})}.`);
  const remaining = (count) => count ? ` Ещё ${count}.` : '';
  const prefix = ' Отклонены после проверки свечей. ';
  // Keep the first rejection complete even if the primary decision is long.
  const reasonLimit = maximumJournalCharacters - prefix.length - details[0].length - remaining(details.length - 1).length;
  let explanation = reason.length <= reasonLimit ? reason : `${reason.slice(0, reasonLimit - 1).trimEnd()}…`;
  explanation += prefix + details[0];
  let shown = 1;
  while (shown < details.length && explanation.length + 1 + details[shown].length +
      remaining(details.length - shown - 1).length <= maximumJournalCharacters) {
    explanation += ` ${details[shown++]}`;
  }
  return explanation + remaining(details.length - shown);
}

function validPositionScope(position) {
  return typeof position?.symbol === 'string' && symbolPattern.test(position.symbol) &&
    (position.direction === 'long' ? [0, 1].includes(position.positionIdx) :
      position.direction === 'short' && [0, 2].includes(position.positionIdx));
}

function safeCandidate(symbol, entry, nowMs) {
  if (!entry || !['long', 'short'].includes(entry.direction) || !Array.isArray(entry.priceStepsPct) ||
      entry.priceStepsPct.length !== 2 || !entry.priceStepsPct.every(Number.isFinite) ||
      ![entry.lastMovePct, entry.activity, entry.deviation, entry.impulse].every(Number.isFinite) ||
      ![entry.priceAtMs, entry.activityAtMs].every((stamp) => Number.isSafeInteger(stamp) && stamp > 0 && stamp <= nowMs) ||
      !Number.isSafeInteger(entry.expiresAtMs) || entry.expiresAtMs < nowMs) return undefined;
  const { direction, lastMovePct, priceStepsPct, activity, deviation, impulse, priceAtMs, activityAtMs, expiresAtMs } = entry;
  return Object.freeze({ id: `${symbol}:${direction}`, symbol, direction, lastMovePct,
    priceStepsPct: Object.freeze([...priceStepsPct]), activity, deviation, impulse, priceAtMs, activityAtMs, expiresAtMs });
}

function finishShortlist(base, candidates) {
  const shortlist = Object.freeze(candidates.slice(0, maximumShortlist));
  const result = { ...base, counts: Object.freeze({ ...base.counts, eligible: candidates.length, shortlisted: shortlist.length }) };
  if (shortlist.length === 1) return openProposal(result, shortlist[0], 'rules');
  return freezeResult({ ...result, action: 'choose', source: 'rules', code: 'rankCandidates',
    reason: withDynamicsContextReason(`Правила подтвердили ${candidates.length} кандидатов.`, result), shortlist });
}

export function prepareDynamicsDecision(compiled, { nowMs, screener, coverage, rows, positions, entriesAllowed, accountStatus } = {}) {
  const examined = Number.isSafeInteger(coverage?.examined) && coverage.examined >= 0 ? coverage.examined : null;
  const total = Number.isSafeInteger(coverage?.total) && coverage.total >= 0 ? coverage.total : null;
  const validScreener = typeof screener === 'string' && screener.trim() && screener.length <= 100 && !screener.includes('\0');
  const validRows = Array.isArray(rows) && rows.every((row) => typeof row?.symbol === 'string' &&
    symbolPattern.test(row.symbol) && Array.isArray(row.points));
  const complete = Boolean(coverage?.complete === true && validScreener && validRows && examined === total &&
    rows.length === examined && new Set(rows.map(({ symbol }) => symbol)).size === rows.length);
  const sampleCounts = {};
  for (const key of ['warmingUp', 'repeated', 'unassessed']) {
    const count = coverage?.[key];
    if (Number.isSafeInteger(count) && count >= 0 && count <= examined) sampleCounts[key] = count;
  }
  const simulationOnly = accountStatus === 'market-only';
  const base = {
    ...(validScreener && { screener }), observedAtMs: nowMs,
    accountStatus: simulationOnly || accountStatus === 'ready' ? accountStatus : 'unknown', simulationOnly,
    coverage: Object.freeze({ complete, examined, total, ...sampleCounts }),
    counts: Object.freeze({ examined, total, eligible: 0, shortlisted: 0 }),
  };
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) return wait(base, 'invalidClock', 'Метка времени проверки недоступна.');
  if (base.accountStatus === 'unknown') return wait(base, 'accountUnavailable', 'Не подтверждён снимок счёта.');

  const positionsForReview = simulationOnly ? [] : positions;
  if (!Array.isArray(positionsForReview) || !positionsForReview.every(validPositionScope) ||
      new Set(positionsForReview.map(positionScope)).size !== positionsForReview.length) {
    return wait(base, 'invalidPositions', 'Не подтверждён список открытых позиций.');
  }
  const positionResults = positionsForReview.map((position) => ({ position, result: compiled.exit(position, nowMs) }));
  const closed = positionResults.filter(({ result }) => result?.action === 'close' && Number.isFinite(result.netPct))
    .sort((a, b) => b.result.netPct - a.result.netPct || compareIds(positionScope(a.position), positionScope(b.position)));
  if (closed.length) return positionProposal(base, closed[0]);
  const uncertain = positionResults.find(({ result }) => result?.action !== 'hold');
  if (uncertain) {
    if (uncertain.result?.action === 'wait') return positionProposal(base, uncertain);
    return wait(base, 'invalidPositions', 'Не подтверждены условия сопровождения позиции.');
  }
  const held = positionResults.sort((a, b) => compareIds(positionScope(a.position), positionScope(b.position)))[0];
  if (entriesAllowed !== true) return held ? positionProposal(base, held) : wait(base, 'entriesPaused', 'Новые входы приостановлены.');
  if (!complete) return held ? positionProposal(base, held) : wait(base, 'incompleteCoverage', 'Проверка скринера неполная.');

  const occupied = new Set(positionsForReview.map(({ symbol }) => symbol));
  const signals = [];
  for (const { symbol, points } of rows) {
    if (occupied.has(symbol)) continue;
    const entry = compiled.entry(points, nowMs);
    const candidate = safeCandidate(symbol, entry, nowMs);
    if (candidate) signals.push({ entry, candidate });
  }
  if (!signals.length) {
    if (held) return positionProposal(base, held);
    const { warmingUp, repeated, unassessed } = sampleCounts;
    const reason = [`Среди ${examined} проверенных тикеров нет подтверждённых кандидатов.`,
      warmingUp && `История собирается по ${warmingUp} тикерам.`, repeated && `Повтор замера по ${repeated} тикерам.`,
      unassessed && `Свежих метрик не хватает по ${unassessed} тикерам.`].filter(Boolean).join(' ');
    return wait(base, 'noCandidates', reason);
  }

  signals.sort(({ candidate: a }, { candidate: b }) => b.activity - a.activity || compareIds(a.id, b.id));
  if (compiled.program?.version === 2) return { ...base, action: 'confirmContext', held, fastCandidates: signals.length,
    signals: signals.slice(0, maximumContextChecks) };
  return finishShortlist(base, signals.map(({ candidate }) => candidate));
}

function contextCandidate(candidate, evidence, asOfMs) {
  if (evidence?.direction !== candidate.direction || !['continuation', 'reversal'].includes(evidence.setup)) return;
  const { candleEndMs, trend15Pct, trend60Pct, atrPct, level, levelDistanceAtr, bouncePct, turnoverRatio5m } = evidence.marketContext ?? {};
  if (!Number.isSafeInteger(candleEndMs) || candleEndMs <= 0 || candleEndMs > asOfMs ||
      ![trend15Pct, trend60Pct, atrPct, level, levelDistanceAtr].every(Number.isFinite) || atrPct <= 0 || level <= 0 ||
      (evidence.setup === 'reversal' ? !Number.isFinite(bouncePct) || bouncePct <= 0 : bouncePct !== null)) return;
  return Object.freeze({ ...candidate, setup: evidence.setup, marketContext: Object.freeze({ candleEndMs,
    trend15Pct, trend60Pct, atrPct, level, levelDistanceAtr, bouncePct,
    turnoverRatio5m: Number.isFinite(turnoverRatio5m) && turnoverRatio5m >= 0 ? turnoverRatio5m : null }) });
}

async function checkContext(compiled, { entry, candidate }, readCandles, signal) {
  const { symbol, priceAtMs, activityAtMs } = candidate;
  const asOfMs = Math.max(priceAtMs, activityAtMs);
  let candles;
  let detail;
  try { candles = await readCandles?.({ symbol, asOfMs, signal }); }
  catch (error) {
    signal.throwIfAborted();
    if (error?.code === 'incompleteHistory') detail = { code: 'incompleteHistory' };
  }
  signal.throwIfAborted();
  if (!Array.isArray(candles) || !candles.length) {
    return { candidate, status: 'contextUnavailable', detail: detail ?? { code: 'historyUnavailable' } };
  }
  const classified = compiled.classifyEntry(entry, candles, (rejection) => { detail = rejection; });
  const confirmed = contextCandidate(candidate, classified, asOfMs);
  return confirmed ? { candidate: confirmed, status: 'confirmed' } : { candidate, status: 'contextUnconfirmed', detail };
}

export async function confirmDynamicsContext(compiled, prepared, { readCandles, signal, now }) {
  const { action, signals, fastCandidates, held, ...base } = prepared;
  const checked = [];
  for (let offset = 0; offset < signals.length; offset += contextConcurrency) {
    signal.throwIfAborted();
    const batch = signals.slice(offset, offset + contextConcurrency);
    checked.push(...await Promise.all(batch.map((entry) => checkContext(compiled, entry, readCandles, signal))));
  }
  signal.throwIfAborted();
  const checkedAt = now();
  if (!Number.isSafeInteger(checkedAt) || checkedAt < base.observedAtMs) {
    return wait(base, 'invalidClock', 'Метка времени проверки недоступна.');
  }
  const counts = { ...base.counts, fastCandidates, contextChecked: checked.length, contextUnavailable: 0,
    contextUnconfirmed: 0, contextExpired: 0 };
  const confirmed = [];
  const contextRejections = [];
  for (const { candidate, status, detail } of checked) {
    if (checkedAt > candidate.expiresAtMs) {
      counts.contextExpired++;
      contextRejections.push(contextRejection(candidate, { code: 'signalExpired', evidence: { expiredByMs: checkedAt - candidate.expiresAtMs } }));
    } else if (status === 'confirmed') confirmed.push(candidate);
    else {
      counts[status]++;
      contextRejections.push(contextRejection(candidate, detail));
    }
  }
  const result = { ...base, observedAtMs: checkedAt, counts: Object.freeze(counts), contextRejections: Object.freeze(contextRejections) };
  if (confirmed.length) return finishShortlist(result, confirmed);
  const { contextUnavailable, contextUnconfirmed, contextExpired } = counts;
  const note = [`Свечная проверка не подтвердила вход (${checked.length} из ${fastCandidates} сигналов).`,
    contextUnavailable && `Нет свечей по ${contextUnavailable}.`, contextUnconfirmed && `Сценарий не подтверждён по ${contextUnconfirmed}.`,
    contextExpired && `Устарели данные по ${contextExpired}.`].filter(Boolean).join(' ');
  return held ? positionProposal(result, held, note) : wait(result, 'contextUnconfirmed', note);
}

export function resolveDynamicsChoice(prepared, raw, nowMs) {
  const { shortlist, action, source, code, reason, ...result } = prepared ?? {};
  if (action !== 'choose' || !Array.isArray(shortlist) || !Number.isSafeInteger(result.observedAtMs) ||
      !Number.isSafeInteger(nowMs) || nowMs < result.observedAtMs ||
      !raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1 || !Object.hasOwn(raw, 'candidateId')) {
    return wait(result, 'invalidChoice', 'Ответ не подтверждает выбор из списка.', 'model');
  }
  if (raw.candidateId === null) return wait(result, 'modelVeto', 'Модель пропустила вход из списка кандидатов.', 'model');
  const candidate = shortlist.find(({ id }) => id === raw.candidateId);
  if (!candidate) return wait(result, 'invalidChoice', 'Модель выбрала тикер вне списка.', 'model');
  if (nowMs > candidate.expiresAtMs) return wait(result, 'staleCandidate', `Данные по ${candidate.symbol} устарели к моменту ответа.`, 'model');
  return openProposal(result, candidate, 'model');
}
