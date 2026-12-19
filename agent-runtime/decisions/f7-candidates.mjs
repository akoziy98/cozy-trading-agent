import { cellFor, collectStrategyPine } from '../local-pine-observation.mjs';
import { selectCountertrendRows } from './decision-core.mjs';

const key = (name, symbol) => `${name}\0${symbol}`;
const scanBudgetMs = 8_000;

function pairMatches(columns, pair) {
  if (!Array.isArray(columns) || columns.length !== 2 || new Set(columns.map((col) => col?.id)).size !== 2) return false;
  return pair.every(({ workspaceId, indicatorId, timeframe }) => columns.some((col) =>
    typeof col?.id === 'string' && col.timeframe === timeframe && col.reference?.plotId === 'F7' &&
    col.reference.workspaceId === workspaceId && col.reference.indicatorId === indicatorId));
}

// Match source references, never labels, list order or a signal from a different screener.
export function readF7Signals({ screeners, response }, { pair, nowMs, maxAgeMs, isColumnCurrent }) {
  const signals = new Map();
  if (!Array.isArray(response?.screeners)) return signals;
  for (const { name, symbols } of screeners) {
    const [scope, ...others] = response.screeners.filter((item) => item?.name === name);
    if (others.length || scope?.selectionComplete !== true || !Array.isArray(scope.rows) ||
        !pairMatches(scope.columns, pair) || !scope.columns.every((column) => isColumnCurrent(response, column))) continue;
    const requested = new Set(symbols);
    const seen = new Set();
    for (const row of scope.rows) {
      if (!requested.has(row?.symbol)) continue;
      const id = key(name, row.symbol);
      if (seen.has(id)) { signals.delete(id); continue; }
      seen.add(id);
      const values = scope.columns.map((column) => cellFor(column, row.indicators?.[column.id], nowMs, maxAgeMs));
      if (values.every(({ status }) => status === 'ready')) {
        const [first, second] = values.map(({ value }) => value);
        signals.set(id, first === second && (first === 1 || first === -1) ? first : 0);
      }
    }
  }
  return signals;
}

export async function scanF7Candidates({ context, eligible, minEntryDeviationPct, now, agentId, signal,
  readPine, pair, maxAgeMs, isColumnCurrent, offset }) {
  const screeners = selectCountertrendRows(context, now(), minEntryDeviationPct, eligible);
  const { batches, nextOffset } = await collectStrategyPine({ screeners, watchlist: [] }, {
    agentId, readPine, signal, offset, timeoutMs: scanBudgetMs,
  });
  const nowMs = now();
  const signals = new Map();
  for (const batch of batches) {
    for (const [id, value] of readF7Signals(batch, { pair, nowMs, maxAgeMs, isColumnCurrent })) signals.set(id, value);
  }
  const candidates = new Map();
  const coverage = new Map();
  for (const { name, rows } of screeners) {
    let checked = 0, matched = 0;
    for (const { symbol, delta } of rows) {
      const id = key(name, symbol);
      if (!signals.has(id)) continue;
      checked++;
      if (signals.get(id) !== -Math.sign(delta)) continue;
      candidates.set(id, signals.get(id));
      matched++;
    }
    coverage.set(name, { candidates: rows.length, checked, matched, complete: checked === rows.length });
  }
  return { candidates, coverage, nextOffset };
}

// Keep failed rechecks out of the model's candidate list and the corresponding market tool scopes.
export function retainConfirmedF7(input, fullInput, confirmed) {
  const owned = new Set(input.config.limits.scaleIn ? [] : input.positions.map(({ symbol }) => symbol));
  for (const [index, screener] of input.screeners.entries()) {
    const retain = ({ symbol }) => owned.has(symbol) || confirmed.has(key(screener.name, symbol));
    const retained = screener.rows.filter(retain);
    if (retained.length === screener.rows.length) continue;
    screener.rows = retained;
    screener.coverage = { ...screener.coverage, selected: retained.length, candidatesComplete: false };
    const source = fullInput.screeners[index];
    source.rows = source.rows.filter(retain);
    const pine = input.pine?.screeners?.find(({ name }) => name === screener.name);
    if (pine) {
      pine.rows = pine.rows.filter(retain);
      pine.coverage.returned = pine.rows.length;
      pine.coverage.complete = false;
    }
  }
}
