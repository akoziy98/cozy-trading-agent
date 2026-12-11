import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

export const intervals = Object.freeze({ '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000, '1h': 3_600_000 });
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/u);
const label = z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/u);
const savedPlotId = z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/u);
const savedIndicatorId = z.string().min(1).max(200)
  .refine((id) => id.isWellFormed() && id !== '.' && id !== '..' && !/[\\/\x00-\x1f\x7f]/u.test(id));
const localPath = z.string().min(1).max(4000).regex(/^[^\x00-\x1f]+$/u);
const legend = z.array(z.strictObject({ value: z.number(), label })).max(8).optional();
// Matches the terminal worker's override limit. The v1 file format is unchanged.
const MAX_PINE_INPUTS = 100;
export const screenerKey = (name) => name?.trim().toLowerCase() ?? null;

export const requestSchema = z.strictObject({
  agentId: z.uuid(),
  screeners: z.array(z.strictObject({ name: label.optional(), symbols: z.array(z.string().regex(/^[A-Z0-9]{1,32}USDT$/u)).max(1000) })).max(16),
}).refine(({ screeners }) => screeners.reduce((sum, item) => sum + item.symbols.length, 0) <= 1000 &&
  unique(screeners.map(({ name }) => screenerKey(name))));

const definitionSchema = z.strictObject({
  id, name: label, plotId: label, timeframe: z.enum(Object.keys(intervals)), sourceFile: localPath,
  revision: z.number().int().min(1).default(1),
  inputs: z.record(z.string().regex(/^in_\d{1,3}$/u), z.union([z.number(), z.boolean(), z.string().max(4096)])).default({})
    .refine((inputs) => Object.keys(inputs).length <= MAX_PINE_INPUTS, `At most ${MAX_PINE_INPUTS} Pine input overrides are allowed`),
  legend,
});
const workspaceDefinitionSchema = z.strictObject({ id, workspaceId: z.uuid(), indicatorId: savedIndicatorId, plotId: savedPlotId, legend });

const configSchema = z.strictObject({
  schemaVersion: z.literal(1), origin: z.string().default('http://localhost:8080'),
  engineBundle: localPath.default('pine-engine.cjs'), endpointFile: localPath.default('pine-endpoint.json'),
  maxSymbolsPerRead: z.number().int().min(1).max(100).default(40),
  maxAgeMs: z.number().int().min(1_000).max(120_000).default(90_000),
  indicators: z.array(z.union([workspaceDefinitionSchema, definitionSchema])).min(1).max(16),
  agents: z.array(z.strictObject({ id: z.uuid(), screeners: z.array(z.strictObject({
    name: label.optional(), indicators: z.array(id).min(1).max(8),
  })).min(1).max(16) })).min(1).max(32),
});

const unique = (values) => new Set(values).size === values.length;

export async function readSmallFile(path, maxBytes) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid local Pine file');
    const data = Buffer.alloc(maxBytes + 1);
    let bytes = 0;
    while (bytes < data.length) {
      const { bytesRead } = await file.read(data, bytes, data.length - bytes, null);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    if (bytes > maxBytes) throw new Error('Invalid local Pine file');
    return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytes));
  } finally {
    await file.close();
  }
}

function indicatorExecution({ source, revision, inputs, timeframe }) {
  const stableInputs = Object.fromEntries(Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b, 'en')));
  const executionId = createHash('sha256').update(JSON.stringify([source, revision, stableInputs, timeframe])).digest('hex');
  const definition = { id: executionId, name: 'Local Pine', source, revision, inputs: stableInputs,
    showOnChart: false, showInScreener: true, screenerTimeframe: timeframe, screenerPlotIds: null };
  return { executionId, definition };
}

export function resolveWorkspaceIndicator(binding, saved) {
  const { id, plotId, legend, workspace } = binding;
  if (saved?.workspaceId !== workspace.workspaceId || saved.indicator?.id !== workspace.indicatorId) return undefined;
  const { name, screenerTimeframe: timeframe, showInScreener, screenerPlotIds } = saved.indicator;
  const allOutputs = plotId === null;
  const disabled = !showInScreener || (screenerPlotIds !== null && (allOutputs ? screenerPlotIds.length === 0 : !screenerPlotIds.includes(plotId)));
  return { ...(!disabled && indicatorExecution({ ...saved.indicator, timeframe })), disabled,
    plotId, ...(allOutputs && { plotIds: screenerPlotIds }), column: { id, name, timeframe, ...(legend && { legend }) } };
}

export async function loadPineConfig(path) {
  const configPath = resolve(path);
  const base = dirname(configPath);
  const config = configSchema.parse(JSON.parse(await readSmallFile(configPath, 128 * 1024)));
  const origin = new URL(config.origin);
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
    throw new Error('Use an HTTPS Cozy origin or a loopback HTTP origin');
  }
  if (!unique(config.indicators.map(({ id }) => id)) || !unique(config.agents.map(({ id }) => id.toLowerCase()))) {
    throw new Error('Duplicate local Pine indicator or agent');
  }
  const indicators = new Map();
  const workspaceReferences = new Map();
  for (const indicator of config.indicators) {
    if ('workspaceId' in indicator) {
      const { id, workspaceId, indicatorId, plotId, legend } = indicator;
      const workspace = { workspaceId: workspaceId.toLowerCase(), indicatorId };
      workspaceReferences.set(JSON.stringify([workspace.workspaceId, indicatorId]), workspace);
      indicators.set(id, { id, plotId, legend, workspace });
      continue;
    }
    const { id, name, timeframe, plotId, revision, inputs, sourceFile, legend } = indicator;
    const source = await readSmallFile(resolve(base, sourceFile), 100_000);
    if (!source.trim()) throw new Error('Empty local Pine source');
    indicators.set(id, { ...indicatorExecution({ source, revision, inputs, timeframe }),
      plotId, column: { id, name, timeframe, ...(legend && { legend }) } });
  }
  const agents = new Map(config.agents.map(({ id, screeners }) => {
    const keys = screeners.map(({ name }) => screenerKey(name));
    if (!unique(keys)) throw new Error('Duplicate local Pine screener binding');
    const bindings = screeners.map(({ indicators: ids }, index) => {
      if (!unique(ids) || ids.some((id) => !indicators.has(id))) throw new Error('Invalid local Pine indicator binding');
      return [keys[index], ids.map((id) => indicators.get(id))];
    });
    return [id.toLowerCase(), new Map(bindings)];
  }));
  return { origin: origin.origin, agents, workspaceReferences: [...workspaceReferences.values()],
    maxSymbolsPerRead: config.maxSymbolsPerRead, maxAgeMs: config.maxAgeMs,
    engineBundle: resolve(base, config.engineBundle), endpointFile: resolve(base, config.endpointFile) };
}
