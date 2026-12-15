import { candleDurations } from '../pine-local/candles.mjs';

const maxSymbols = 1_000;
const maxPineBytes = 32 * 1024;
const maxStrategyPineBytes = 128 * 1024;
const pineTimeoutMs = 2_000;
const symbolPattern = /^[A-Z0-9]{1,32}USDT$/;
const indicatorId = /^[a-z0-9][a-z0-9_.:-]{0,95}$/i;
const missingStatuses = new Set([
  'waiting-data', 'calculating', 'insufficient-history', 'stale', 'error', 'disabled', 'unavailable',
]);
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const named = (name) => name === undefined ? {} : { name };
const ticker = (symbol) => typeof symbol === 'string' && symbolPattern.test(symbol);
const scopes = (input) => input.screeners.map(({ name, rows }) => ({
  ...named(name),
  symbols: [...new Set([...input.watchlist, ...rows].map(({ symbol }) => symbol).filter(ticker))],
}));

export async function collectLocalPine(input, { agentId, readPine, signal, timeoutMs = pineTimeoutMs }) {
  const expected = scopes(input);
  const screeners = expected.map(({ name }) => ({ ...named(name), symbols: [] }));
  // Watchlist comes first per scope. Round-robin prevents the first large
  // screener from using the entire request budget before subsequent scopes.
  let remaining = maxSymbols;
  for (let i = 0; remaining && expected.some(({ symbols }) => i < symbols.length); i++) {
    for (let n = 0; remaining && n < expected.length; n++) {
      const symbol = expected[n].symbols[i];
      if (symbol) {
        screeners[n].symbols.push(symbol);
        remaining -= 1;
      }
    }
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  if (deadline.aborted) return { screeners };
  let aborted;
  const timeout = new Promise((resolve) => {
    aborted = () => resolve(undefined);
    deadline.addEventListener('abort', aborted, { once: true });
  });
  try {
    const response = await Promise.race([readPine({ agentId, screeners }, { signal: deadline }), timeout]);
    return { screeners, response };
  } catch {
    // Transport failures and endpoint details are not part of model input or logs.
    return { screeners };
  } finally {
    deadline.removeEventListener('abort', aborted);
  }
}

const label = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit &&
  !/[\x00-\x1f\x7f]/u.test(value);

function columnsFor(source, limit, isColumnCurrent) {
  if (!Array.isArray(source?.columns)) return undefined;
  const seen = new Set();
  return source.columns.slice(0, limit).flatMap((column) => {
    if (isColumnCurrent?.(column) === false) return [];
    const { id, name, timeframe } = column ?? {};
    if (typeof id !== 'string' || !indicatorId.test(id) || seen.has(id) || !label(name, 200) ||
        typeof timeframe !== 'string' || !Object.hasOwn(candleDurations, timeframe)) return [];
    seen.add(id);
    const legend = Array.isArray(column.legend) ? column.legend.slice(0, 8).flatMap((item) =>
      Number.isFinite(item?.value) && label(item?.label, 32) ? [{ value: item.value, label: item.label }] : []) : [];
    return [{ id, name, timeframe, ...(legend.length && { legend }) }];
  });
}

export function isCurrentPineCandle(timeframe, candleOpenTimeMs, now) {
  if (typeof timeframe !== 'string' || !Object.hasOwn(candleDurations, timeframe)) return false;
  const width = candleDurations[timeframe];
  return candleOpenTimeMs === Math.floor(now / width) * width;
}

function cellFor({ id, timeframe }, entry, now, maxValueAgeMs) {
  const at = (value) => Number.isSafeInteger(value) && value >= 0 && value <= now;
  const asOfMs = at(entry?.asOfMs) ? entry.asOfMs : undefined;
  const candleOpenTimeMs = at(entry?.candleOpenTimeMs) ? entry.candleOpenTimeMs : undefined;
  const valid = entry?.status === 'ready' && Number.isFinite(entry.value) &&
    asOfMs !== undefined && candleOpenTimeMs !== undefined && candleOpenTimeMs <= asOfMs;
  const ready = valid && now - asOfMs <= maxValueAgeMs && isCurrentPineCandle(timeframe, candleOpenTimeMs, now);
  const status = ready ? 'ready' : valid ? 'stale' : missingStatuses.has(entry?.status) ? entry.status : 'unavailable';
  return { id, status, ...(ready && { value: entry.value }),
    ...(asOfMs !== undefined && { asOfMs }), ...(candleOpenTimeMs !== undefined && { candleOpenTimeMs }) };
}

export function hasObservationPineSelection(selection) {
  return Boolean(selection?.pineFilters?.length || selection?.pineSort);
}

function referenceKey(reference) {
  const { workspaceId, indicatorId, plotId } = reference ?? {};
  if ([workspaceId, indicatorId, plotId].every((part) => typeof part === 'string' && part.length > 0))
    return JSON.stringify([workspaceId.toLowerCase(), indicatorId, plotId]);
}

function applyPineSelection(screener, candidates, columns, rawColumns) {
  const { pineFilters = [], pineSort } = screener.selection;
  const references = new Map();
  for (const { id } of columns ?? []) {
    const matching = rawColumns.filter((column) => column?.id === id);
    const key = matching.length === 1 ? referenceKey(matching[0].reference) : undefined;
    if (key) references.set(key, references.has(key) ? undefined : id);
  }
  const filterColumns = pineFilters.map((rule) => references.get(referenceKey(rule)));
  const sortColumn = pineSort && references.get(referenceKey(pineSort));
  const readings = new Map(candidates.map(({ symbol, indicators }) => [symbol,
    new Map(indicators.filter(({ status }) => status === 'ready').map(({ id, value }) => [id, value]))]));
  const { rows, total, complete: marketComplete } = screener;
  const marketTotal = total ?? rows.length;
  const matched = [];
  let evaluated = 0;
  let ranked = 0;
  for (const row of rows) {
    const values = readings.get(row.symbol);
    const checks = filterColumns.map((column) => values?.get(column));
    if (checks.some((value) => value === undefined)) continue;
    evaluated += 1;
    if (!pineFilters.every(({ min, max }, index) => (min === undefined || checks[index] >= min) &&
      (max === undefined || checks[index] <= max))) continue;
    const rank = values?.get(sortColumn);
    if (rank !== undefined) ranked += 1;
    matched.push({ row, rank });
  }
  if (pineSort) {
    const direction = pineSort.direction === 'desc' ? -1 : 1;
    matched.sort((left, right) => left.rank === undefined ? Number(right.rank !== undefined) :
      right.rank === undefined ? -1 : direction * (left.rank - right.rank));
  }
  const complete = marketComplete === true && evaluated === marketTotal && (!pineSort || ranked === matched.length);
  screener.rows = matched.map(({ row }) => row);
  screener.complete = complete;
  screener.pineSelection = { marketTotal, candidates: rows.length, evaluated, matched: matched.length,
    ...(pineSort && { ranked }), complete };
}

export function attachLocalPine(input, collected, maxInputBytes, {
  nowMs = Date.now(), maxValueAgeMs = Infinity, strategySelection = false, applySelection = false, isColumnCurrent,
} = {}) {
  const remote = Array.isArray(collected.response?.screeners) ? collected.response.screeners : [];
  const eligible = scopes(input);
  const items = eligible.map(({ name, symbols }, index) => {
    const requested = collected.screeners.find((scope) => scope.name === name)?.symbols ?? [];
    const allowed = new Set(symbols);
    const matched = remote.filter((scope) => scope?.name === name);
    const source = matched.length === 1 ? matched[0] : undefined;
    const columns = columnsFor(source, strategySelection ? 64 : 32, isColumnCurrent);
    const scope = {
      ...named(name), status: 'unavailable', columns: columns ?? [], rows: [],
      coverage: { eligible: symbols.length, requested: requested.length, returned: requested.length, complete: false },
      ...(strategySelection && { selectionComplete: source?.selectionComplete === true &&
        !!columns?.length && columns.length === source.columns.length }),
    };
    const bySymbol = new Map(Array.isArray(source?.rows) ? source.rows.flatMap((row) =>
      ticker(row?.symbol) ? [[row.symbol, row.indicators]] : []) : []);
    let candidates = columns?.length ? requested.flatMap((symbol) => {
      if (!allowed.has(symbol) || !bySymbol.has(symbol)) return [];
      const indicators = bySymbol.get(symbol);
      return [{ symbol, indicators: columns.map((column) =>
        cellFor(column, indicators && typeof indicators === 'object' && Object.hasOwn(indicators, column.id)
          ? indicators[column.id] : undefined, nowMs, maxValueAgeMs)) }];
    }) : [];
    const screener = input.screeners[index];
    if (applySelection && hasObservationPineSelection(screener.selection)) {
      applyPineSelection(screener, candidates, columns, source?.columns ?? []);
      const byCandidate = new Map(candidates.map((row) => [row.symbol, row]));
      const retained = new Set([...input.watchlist, ...screener.rows].map(({ symbol }) => symbol));
      candidates = [...retained].flatMap((symbol) => byCandidate.has(symbol) ? [byCandidate.get(symbol)] : []);
      scope.coverage.eligible = retained.size;
      scope.coverage.requested = requested.filter((symbol) => retained.has(symbol)).length;
    }
    return { scope, candidates, configured: columns?.length > 0,
      sourceComplete: source?.complete !== false && columns?.length === source?.columns?.length,
      notConfigured: source?.configured !== true && columns?.length === 0 && source?.columns?.length === 0 };
  });
  const budget = Math.min(strategySelection ? maxStrategyPineBytes : maxPineBytes,
    maxInputBytes - bytes(input) - Buffer.byteLength(',"pine":'));
  const pine = { status: 'unavailable', screeners: items.map(({ scope }) => scope) };
  if (strategySelection) {
    // The strategy selects the same indicators for every screener. Share identical catalogs in the prompt.
    const catalogColumns = pine.screeners.find(({ columns }) => columns.length)?.columns;
    if (catalogColumns) {
      const signature = JSON.stringify(catalogColumns);
      const shared = pine.screeners.filter(({ columns }) => JSON.stringify(columns) === signature);
      if (shared.length > 1) {
        pine.columns = catalogColumns;
        for (const scope of shared) delete scope.columns;
      }
    }
  }
  let used = bytes(pine);
  if (used > budget) {
    const unavailable = { status: 'unavailable', reason: 'input-budget' };
    if (bytes(unavailable) <= budget) input.pine = unavailable;
    return;
  }

  // Optional Pine must never evict existing screener rows. Add it within its
  // own byte budget, scanning the scopes in priority order, then report coverage.
  for (let i = 0; items.some(({ candidates }) => i < candidates.length); i++) {
    for (const { scope, candidates } of items) {
      const row = candidates[i];
      if (!row) continue;
      const size = bytes(row) + (scope.rows.length ? 1 : 0);
      if (used + size > budget) continue;
      scope.rows.push(row);
      used += size;
    }
  }
  for (const { scope, sourceComplete, configured, notConfigured } of items) {
    scope.coverage.returned = scope.rows.length;
    scope.coverage.complete = Boolean(configured && sourceComplete && scope.rows.length === scope.coverage.eligible);
    const anyReady = scope.rows.some(({ indicators }) => indicators.some(({ status }) => status === 'ready'));
    const allReady = scope.rows.every(({ indicators }) => indicators.every(({ status }) => status === 'ready'));
    scope.status = scope.coverage.complete && allReady ? 'ready' : anyReady ? 'partial' :
      notConfigured ? 'not-configured' : 'unavailable';
  }
  const configured = pine.screeners.filter(({ status }) => status !== 'not-configured');
  pine.status = configured.length === 0 ? 'not-configured' : configured.every(({ status }) => status === 'ready') ? 'ready' :
    configured.some(({ status }) => status === 'ready' || status === 'partial') ? 'partial' : 'unavailable';
  // not-configured is longer than unavailable, so verify final metadata too.
  if (bytes(pine) <= budget) input.pine = pine;
  else input.pine = { status: 'unavailable', reason: 'input-budget' };
}
