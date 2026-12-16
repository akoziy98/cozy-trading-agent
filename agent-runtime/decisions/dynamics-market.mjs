import { isDeepStrictEqual } from 'node:util';
import { marketScopes, maxScreeners, screenerName, uniqueNames } from '../agent-market-context.mjs';
import { hasFreshMarketSnapshot, readMetricFreshness } from './market-freshness.mjs';

const pageSize = 100;
const maxSymbols = 1_000;
const symbolPattern = /^[A-Z0-9]{1,32}USDT$/;
const metrics = {
  price: ['current_price', 'prices'],
  activity: ['market_din', 'frequency_feature'],
  deviation: ['dev_din', 'frequency_feature'],
  impulse: ['delta_mp', 'frequency_feature'],
};

export class DynamicsMarketError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function configuredScreener(config) {
  if (config?.screenerConfigs === undefined && config?.screenerConfig) return undefined;
  if (config?.screenerConfigs?.length === 1 && screenerName.safeParse(config.screenerConfigs[0]?.name).success) {
    return config.screenerConfigs[0].name;
  }
  throw new DynamicsMarketError('unsupportedScreener', 'Для эксперимента нужна одна настроенная выборка.');
}

function contextScope(context, screener) {
  try { return marketScopes(context, screener)[0]; }
  catch { throw new DynamicsMarketError('incomplete', 'Cozy вернул неполный снимок выборки.'); }
}

function isComplete(market) {
  return market.page?.offset === 0 && market.page.nextOffset === null &&
    market.rows.length === market.page.total && market.rows.length <= maxSymbols && validSymbols(market.rows);
}

function validSymbols(rows) {
  const seen = new Set();
  for (const row of rows) {
    const symbol = row?.symbol;
    if (typeof symbol !== 'string' || !symbolPattern.test(symbol) || seen.has(symbol)) return false;
    seen.add(symbol);
  }
  return seen.size === rows.length;
}

export async function collectDynamicsMarket(options) {
  return collectScope(options, configuredScreener(options.config));
}

export async function collectStrategyMarkets(options) {
  const selections = options.config?.screenerConfigs;
  if (selections === undefined) return collectDynamicsMarket(options);
  if (!Array.isArray(selections) || !selections.length || selections.length > maxScreeners ||
      !selections.every((item) => screenerName.safeParse(item?.name).success) || !uniqueNames(selections)) {
    throw new DynamicsMarketError('unsupportedScreener', 'Не удалось определить сохранённые выборки стратегии.');
  }
  // Snapshot IDs may include window-specific generations. Compare the shared processor clock across scopes.
  for (let attempt = 0; attempt < 2; attempt++) {
    const contexts = await Promise.all(selections.map(({ name }) => collectScope(options, name)));
    if (contexts.every(({ market }) => market.asOfMs === contexts[0].market.asOfMs)) {
      return { ...contexts[0], markets: contexts.flatMap(({ markets }) => markets) };
    }
  }
  throw new DynamicsMarketError('snapshotChanged', 'Выборки получены в разное время. Проверка повторится на следующем цикле.');
}

async function collectScope({ readPage, agentId, revision, config, signal }, screener) {
  const fetchPage = async (offset) => {
    signal?.throwIfAborted();
    const context = await readPage({ screener, offset, limit: pageSize, signal });
    signal?.throwIfAborted();
    if (context?.agentId !== agentId || context?.revision !== revision || !isDeepStrictEqual(context.config, config)) {
      throw new DynamicsMarketError('revisionChanged', 'Ревизия или настройки алгоритма изменились во время проверки.');
    }
    const { market } = contextScope(context, screener);
    if (market.schemaVersion !== 1 || market.snapshotStatus !== 'fresh' ||
        typeof market.snapshotId !== 'string' || !market.snapshotId ||
        !Number.isSafeInteger(market.asOfMs) || market.asOfMs <= 0) {
      throw new DynamicsMarketError('unavailable', 'Свежий снимок выборки пока недоступен.');
    }
    return { context, market, offset };
  };

  const checkPage = ({ market, offset }) => {
    const { page, rows } = market;
    if (page?.offset !== offset || page.limit !== pageSize || !Number.isSafeInteger(page.total) ||
        page.total < offset || page.total > maxSymbols || rows.length !== Math.min(pageSize, page.total - offset) ||
        page.nextOffset !== (offset + pageSize < page.total ? offset + pageSize : null)) {
      throw new DynamicsMarketError('incomplete', 'Cozy вернул некорректные границы страницы выборки.');
    }
  };

  // The endpoint serves current snapshots under a generation ID. If the market
  // changes between requests, discard all pages and try another full pass once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await fetchPage(0);
    checkPage(head);
    const { total } = head.market.page;
    const offsets = Array.from({ length: Math.max(0, Math.ceil(total / pageSize) - 1) }, (_, index) => (index + 1) * pageSize);
    const rest = await Promise.all(offsets.map(fetchPage));
    const changed = rest.some(({ market }) => market.snapshotId !== head.market.snapshotId || market.asOfMs !== head.market.asOfMs);
    if (changed) continue;

    for (const page of rest) checkPage(page);
    const market = { ...head.market, rows: [head, ...rest].flatMap((page) => page.market.rows),
      page: { offset: 0, limit: total, total, nextOffset: null } };
    if (rest.some(({ market }) => market.page.total !== total || !isDeepStrictEqual(market.rowMetricSources, head.market.rowMetricSources)) ||
        !isComplete(market)) {
      throw new DynamicsMarketError('incomplete', 'Не удалось сверить все строки выборки без повторов.');
    }
    return { ...head.context, market, ...(screener === undefined ? {} : { markets: [{ name: screener, market }] }) };
  }

  throw new DynamicsMarketError('snapshotChanged', 'Снимок обновился во время чтения страниц. Проверка повторится на следующем цикле.');
}

function readPoint(market, row, nowMs) {
  const samples = {};
  for (const [field, [metric, source]] of Object.entries(metrics)) {
    if (market.rowMetricSources?.[metric] !== source) return undefined;
    const freshness = readMetricFreshness(market, row, metric, nowMs);
    if (freshness.status !== 'fresh') return undefined;
    samples[field] = freshness;
  }
  const { price, activity, deviation, impulse } = samples;
  if (!Number.isSafeInteger(activity.value) || activity.value < 0 ||
      activity.asOfMs !== deviation.asOfMs || activity.asOfMs !== impulse.asOfMs) return undefined;
  return Object.freeze({ price: price.value, activity: activity.value, deviation: deviation.value, impulse: impulse.value,
    priceAtMs: price.asOfMs, activityAtMs: activity.asOfMs });
}

function matchesFilters(market, row, filters, nowMs) {
  return Array.isArray(filters) && filters.every((filter) => {
    if (typeof filter?.metric !== 'string') return false;
    const { metric, min, max } = filter;
    const { status, value } = readMetricFreshness(market, row, metric, nowMs);
    return status === 'fresh' && (min === undefined || (Number.isFinite(min) && value >= min)) &&
      (max === undefined || (Number.isFinite(max) && value <= max));
  });
}

export function createDynamicsHistory() {
  let identity;
  let pointsBySymbol = new Map();

  return {
    push(context, nowMs) {
      const { agentId, revision, config } = context;
      const name = configuredScreener(config);
      const { market, config: selection } = contextScope(context, name);
      const rows = [];
      const coverage = { examined: market.rows.length, total: Number.isSafeInteger(market.page?.total) ? market.page.total : null,
        complete: market.schemaVersion === 1 && hasFreshMarketSnapshot(market, nowMs) && isComplete(market),
        fresh: 0, unassessed: 0, repeated: 0, warmingUp: 0 };
      const result = { screener: name ?? 'Скринер', coverage, rows };
      if (!coverage.complete) return result;

      const current = { agentId, revision, config };
      if (!isDeepStrictEqual(identity, current)) {
        identity = structuredClone(current);
        pointsBySymbol.clear();
      }

      const currentPoints = new Map();
      for (const row of market.rows) {
        const evidence = { symbol: row.symbol, points: [] };
        rows.push(evidence);
        const point = readPoint(market, row, nowMs);
        if (!point || !matchesFilters(market, row, selection?.filters ?? [], nowMs)) {
          coverage.unassessed++;
          continue;
        }
        coverage.fresh++;
        const previous = pointsBySymbol.get(row.symbol) ?? [];
        const latest = previous.at(-1);
        if (latest && (point.priceAtMs <= latest.priceAtMs || point.activityAtMs <= latest.activityAtMs)) {
          coverage.repeated++;
          currentPoints.set(row.symbol, previous);
          continue;
        }
        const points = Object.freeze([...previous, point].slice(-3));
        currentPoints.set(row.symbol, points);
        if (points.length < 3) coverage.warmingUp++;
        evidence.points = points;
      }
      pointsBySymbol = currentPoints;
      return result;
    },
  };
}
