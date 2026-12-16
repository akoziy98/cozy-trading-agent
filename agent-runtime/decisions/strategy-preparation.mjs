import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const planFileBytes = 16 * 1024;
export const maxPreparedInputBytes = 32 * 1024;

const metric = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u);
const parameterName = z.string().min(1).max(64);
const duration = z.number().int().min(1).max(2_592_000);
const entryCriteriaExcerpt = z.string().trim().min(1).max(8_000).refine((value) => !value.includes('\0'));
const indicatorId = z.string().min(1).max(200);
const specSchema = z.strictObject({
  metrics: z.array(metric).min(1).max(32).refine((metrics) => new Set(metrics).size === metrics.length),
  historySamples: z.number().int().min(0).max(6),
  reversalEntryCriteria: entryCriteriaExcerpt.optional(),
  countertrendEntry: z.strictObject({
    kind: z.literal('f7'), fastIndicatorId: indicatorId, slowIndicatorId: indicatorId,
  }).optional(),
  countertrendExit: z.strictObject({
    stopAfterSeconds: duration, profitableAfterSeconds: duration,
    minEntryParameter: parameterName, recoveryParameter: parameterName,
  }).optional(),
  strategyState: z.strictObject({ kind: z.literal('block58'), version: z.literal(1) }).optional(),
});
const targetSchema = z.object({
  agentId: z.uuid(), revision: z.number().int().positive(),
  config: z.object({ mode: z.literal('trade') }).passthrough(),
});
const planSchema = specSchema.extend({
  schemaVersion: z.literal(1), agentId: z.uuid(), revision: z.number().int().positive(),
  configHash: z.string().regex(/^[a-f0-9]{64}$/u),
});

function configHash(config) {
  const json = JSON.stringify(config, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);
  return createHash('sha256').update(json).digest('hex');
}

async function readLocalJson(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Use an absolute local path for the strategy file.');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('The strategy path must be a regular file.');
    const bytes = Buffer.alloc(planFileBytes + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > planFileBytes) throw new Error('The strategy file is too large.');
    return JSON.parse(bytes.toString('utf8', 0, bytesRead));
  } finally { await file.close(); }
}

export async function readStrategySpec(path) {
  return specSchema.parse(await readLocalJson(path));
}

export function readReversalEntryCriteria(plan, config) {
  if (plan?.reversalEntryCriteria === undefined) return undefined;
  const excerpt = entryCriteriaExcerpt.safeParse(plan.reversalEntryCriteria);
  if (!excerpt.success || typeof config?.entryCriteria !== 'string' || !config.entryCriteria.includes(excerpt.data)) {
    throw new Error('Reversal entry criteria must be an exact excerpt from the active entry criteria.');
  }
  const params = Array.isArray(config.customParameters) ? config.customParameters : [];
  const matches = params.filter((item) => item?.name === 'AllowReversal');
  if (matches.length !== 1 || matches[0].value !== 1) {
    throw new Error('Reversal entry criteria require exactly one numeric AllowReversal parameter set to 1.');
  }
  return excerpt.data;
}

export function readCountertrendPolicy(plan, config) {
  if (!plan?.countertrendExit) return undefined;
  if (!['current_price', 'price_delta_per'].every((name) => plan.metrics.includes(name))) {
    throw new Error('Countertrend strategy requires current_price and price_delta_per in the plan.');
  }
  const { stopAfterSeconds, profitableAfterSeconds, minEntryParameter, recoveryParameter } = plan.countertrendExit;
  function parameter(name, limit) {
    const matches = (config.customParameters ?? []).filter((item) => item.name === name);
    const value = matches[0]?.value;
    if (matches.length !== 1 || !Number.isFinite(value) || value <= 0 || value > limit) {
      throw new Error(`Countertrend strategy requires the valid numeric parameter ${name}.`);
    }
    return value;
  }
  return { stopAfterSeconds, profitableAfterSeconds, minEntryDeviationPct: parameter(minEntryParameter, 1_000_000),
    takeProfitRecoveryPct: parameter(recoveryParameter, 100) };
}

export function readCountertrendEntry(plan, config) {
  if (!plan?.countertrendEntry) return undefined;
  if (!plan.countertrendExit || plan.strategyState || plan.reversalEntryCriteria) {
    throw new Error('F7 requires countertrendExit without a separate reversal or strategy state policy.');
  }
  const { fastIndicatorId, slowIndicatorId } = plan.countertrendEntry;
  const refs = config.customIndicators;
  if (!Array.isArray(refs) || refs.length !== 2 || fastIndicatorId === slowIndicatorId) {
    throw new Error('F7 requires two distinct selected indicators.');
  }
  return [fastIndicatorId, slowIndicatorId].map((indicatorId, index) => {
    const matches = refs.filter((item) => item?.indicatorId === indicatorId);
    if (matches.length !== 1 || !z.uuid().safeParse(matches[0].workspaceId).success) {
      throw new Error('F7 requires both indicator IDs in the active strategy.');
    }
    return { workspaceId: matches[0].workspaceId.toLowerCase(), indicatorId, timeframe: index ? '1h' : '5m' };
  });
}

export function buildStrategyPreparation(spec, target) {
  const { agentId, revision, config } = targetSchema.parse(target);
  const settings = specSchema.parse(spec);
  if (settings.strategyState && (settings.countertrendExit || settings.reversalEntryCriteria))
    throw new Error('Block 58 has its own entry and exit rules. Use its strategy state without other execution policies.');
  readCountertrendEntry(settings, config);
  readReversalEntryCriteria(settings, config);
  readCountertrendPolicy(settings, config);
  return { schemaVersion: 1, agentId, revision, configHash: configHash(config), ...settings };
}

export function matchesStrategyPreparation(plan, { agentId, revision, config }) {
  return plan.agentId === agentId && plan.revision === revision && plan.configHash === configHash(config);
}

export async function loadStrategyPreparation(path, target) {
  let plan;
  try { plan = planSchema.parse(await readLocalJson(path)); }
  catch { throw new Error('The strategy plan is missing or invalid. Run prepare-strategy.mjs first.'); }
  if (!matchesStrategyPreparation(plan, target)) {
    throw new Error('The strategy plan does not match the active revision. Review and prepare that revision first.');
  }
  readCountertrendEntry(plan, target.config);
  readReversalEntryCriteria(plan, target.config);
  readCountertrendPolicy(plan, target.config);
  if (plan.countertrendEntry) Object.freeze(plan.countertrendEntry);
  if (plan.countertrendExit) Object.freeze(plan.countertrendExit);
  if (plan.strategyState) Object.freeze(plan.strategyState);
  Object.freeze(plan.metrics);
  return Object.freeze(plan);
}

/** Limit model context without changing freshness evidence or the broker's position snapshot. */
export function compactPreparedDecision(input, plan) {
  const pick = (record, keys) => Object.fromEntries([...keys].flatMap((key) =>
    Object.hasOwn(record ?? {}, key) ? [[key, record[key]]] : []));
  const metrics = plan.metrics;
  const screeners = input.screeners.map((screener) => {
    const metricSources = pick(screener.metricSources, metrics);
    const sources = new Set(Object.values(metricSources));
    const sample = (value) => ({
      metrics: pick(value.metrics, metrics), metricTimes: pick(value.metricTimes, metrics),
      sourceTimes: pick(value.sourceTimes, sources),
    });
    return { ...screener, metricSources, units: pick(screener.units, metrics), rows: screener.rows.map((row) => ({
      symbol: row.symbol, ...sample(row),
      history: plan.historySamples > 0 ? row.history.slice(-plan.historySamples).map(sample) : [],
    })) };
  });
  const compact = { ...input, screeners };
  return Buffer.byteLength(JSON.stringify(compact)) <= maxPreparedInputBytes ? compact : undefined;
}
