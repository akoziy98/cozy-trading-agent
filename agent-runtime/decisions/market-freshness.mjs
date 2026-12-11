export const SOURCE_AGE_MS = Object.freeze({
  prices: 30_000, price_window: 30_000, frequency_feature: 30_000, liquidations: 60_000, balance: 30_000,
});

const metricLabels = new Map([
  ['current_price', 'Цена'], ['delta_mp', 'Изменение цены'], ['market_din', 'Динамика'],
  ['mean_din', 'Средняя динамика'], ['dev_din', 'Отклонение динамики'], ['quote_volume', 'Оборот USDT'],
  ['price_delta_abs', 'Абсолютное изменение цены'], ['price_delta_per', 'Изменение цены в процентах'],
  ['base_volume', 'Объём'], ['Q_buy', 'Объём покупок'], ['Q_sell', 'Объём продаж'],
  ['count_green', 'Число растущих свечей'], ['count_red', 'Число падающих свечей'], ['count_total', 'Число свечей'],
  ['balance_long_pct', 'Баланс лонгов'], ['balance_short_pct', 'Баланс шортов'],
  ['liquidations_usdt', 'Объём ликвидаций'], ['liquidations_long_pct', 'Ликвидации лонгов'],
  ['liquidations_short_pct', 'Ликвидации шортов'],
]);

export const metricLabel = (metric) => metricLabels.get(metric) ?? 'метрика скринера';
const timestamp = (value) => Number.isSafeInteger(value) && value > 0;
const rowScoped = (market, metric) => Object.hasOwn(market?.rowMetricSources ?? {}, metric);

export function metricSourceName(market, metric) {
  return rowScoped(market, metric) ? market.rowMetricSources[metric] : market?.metricSources?.[metric];
}

// The envelope age is a separate pipeline-health check. Individual metrics use their own clocks.
export function hasFreshMarketSnapshot(market, nowMs) {
  return market?.snapshotStatus === 'fresh' && timestamp(market.asOfMs) && timestamp(nowMs) &&
    nowMs >= market.asOfMs && nowMs - market.asOfMs <= 15_000;
}

export function readMetricFreshness(market, row, metric, nowMs) {
  if (!hasFreshMarketSnapshot(market, nowMs)) return { status: 'unavailable', missing: 'snapshot' };
  const value = row?.metrics?.[metric];
  if (!Number.isFinite(value) || (metric === 'current_price' && value <= 0))
    return { status: 'unavailable', missing: 'value' };
  const name = metricSourceName(market, metric);
  if (typeof name !== 'string' || !Object.hasOwn(SOURCE_AGE_MS, name)) return { status: 'unavailable', missing: 'source' };
  const source = rowScoped(market, metric) ? row.sources?.[name] : market.sources?.[name];
  // Screener's `stale` source annotation is age-only and has its own UI/observation thresholds.
  // Never recover missing timestamps or substitute market-wide timings for row-scoped evidence.
  if (!['fresh', 'stale'].includes(source?.status) || !timestamp(source.asOfMs) || source.asOfMs > nowMs ||
      !Number.isFinite(source.ageMs) || source.ageMs < 0) return { status: 'unavailable', missing: 'source' };
  const ageMs = Math.max(source.ageMs, nowMs - source.asOfMs);
  const limitMs = SOURCE_AGE_MS[name];
  return { status: ageMs <= limitMs ? 'fresh' : 'stale', ageMs, limitMs, value, asOfMs: source.asOfMs };
}

const seconds = (ms) => String(Math.round(ms) / 1_000).replace('.', ',');

export function metricFreshnessExplanation(metric, freshness, phase) {
  const label = metricLabels.has(metric) ? `«${metricLabel(metric)}»` : 'скринера';
  if (freshness.missing === 'snapshot') return 'Повторный снимок скринера отсутствует или устарел.';
  const context = phase === 'decision' ? 'К моменту решения модели' : 'В повторном снимке скринера';
  if (freshness.status === 'stale') {
    return `${context} метрика ${label} устарела. Возраст ${seconds(freshness.ageMs)} с, лимит ${seconds(freshness.limitMs)} с.`;
  }
  return `${context} нет ${freshness.missing === 'value' ? 'значения' : 'подтверждённого времени'} метрики ${label}.`;
}
