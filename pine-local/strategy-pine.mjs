import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { createCandleSource } from './candles.mjs';
import { createPineEngine } from './engine-client.mjs';
import { createPineService } from './service.mjs';
import { createWorkspacePineCatalog, WORKSPACE_REFRESH_MS } from './workspace-pine.mjs';

const MAX_BOOTSTRAP_WAIT_MS = 350;
const MAX_AGE_MS = 90_000;
const referencesSchema = z.array(z.strictObject({ workspaceId: z.uuid(), indicatorId: z.string().min(1).max(200) })).min(1).max(8);

const idFor = (reference) => createHash('sha256').update(JSON.stringify(reference)).digest('hex');

export function createStrategyPineReader({ origin, token, agentId, fetchImpl = fetch, bundlePath,
  openCandles = createCandleSource, openEngine = createPineEngine, now = Date.now, refreshMs = WORKSPACE_REFRESH_MS } = {}) {
  const evidence = new WeakMap();
  let selected, candleSource, engine;
  let closed = false;
  let latestRevision = 0;

  function clear() {
    if (!selected) return;
    clearInterval(selected.interval);
    selected.lifetime.abort();
    selected.catalog.close();
    selected = undefined;
  }

  function start(revision, references, key) {
    clear();
    engine ??= openEngine({ bundlePath });
    candleSource ??= openCandles({ origin, fetch: fetchImpl, now });
    const catalog = createWorkspacePineCatalog({ origin, token, agentId, references, fetchImpl, now, refreshMs });
    const strategyBindings = references.map((workspace) => ({ id: idFor(workspace), plotId: null, workspace }));
    const config = { maxAgeMs: MAX_AGE_MS };
    const lifetime = new AbortController();
    const service = createPineService({ config, strategyBindings, candleSource, engine, workspaceCatalog: catalog,
      signal: lifetime.signal, now });
    const initial = catalog.refresh();
    const interval = setInterval(() => { void catalog.refresh(); }, refreshMs).unref();
    selected = { key, revision, references, catalog, service, interval, initial, lifetime };
    return selected;
  }

  async function read({ agentId: requestedAgent, revision, references, screeners }, {
    waitForCompletion = false, allowFormingUpdates = false, retainSnapshots = false, signal,
  } = {}) {
    if (closed || signal?.aborted || requestedAgent !== agentId || !Number.isSafeInteger(revision) ||
        revision < 1 || revision < latestRevision) return undefined;
    latestRevision = revision;
    const parsed = referencesSchema.safeParse(references);
    if (!parsed.success) { clear(); return undefined; }
    const normalized = parsed.data.map(({ workspaceId, indicatorId }) => ({ workspaceId: workspaceId.toLowerCase(), indicatorId }));
    const key = JSON.stringify(normalized);
    try {
      if (selected?.revision === revision && selected.key !== key) { clear(); return undefined; }
      const current = selected?.revision === revision ? selected : start(revision, normalized, key);
      if (!current.references.some((reference) => current.catalog.get(reference))) {
        const timer = new AbortController();
        const waitSignal = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
        try { await Promise.race([current.initial, delay(MAX_BOOTSTRAP_WAIT_MS, undefined, { signal: waitSignal })]); }
        finally { timer.abort(); }
      }
      if (signal?.aborted || current !== selected) return undefined;
      const definitions = current.references.map((reference) => current.catalog.get(reference));
      const observationOnly = waitForCompletion && allowFormingUpdates === true;
      const result = await current.service.read({ agentId, screeners },
        { waitForCompletion, allowFormingUpdates: observationOnly, retainSnapshots, signal });
      if (signal?.aborted || current !== selected) return undefined;
      evidence.set(result, { current, definitions, observationOnly, retainSnapshots });
      return result;
    } catch { return undefined; }
  }

  read.clear = () => {
    clear();
    const retiredEngine = engine;
    const retiredCandles = candleSource;
    engine = undefined;
    candleSource = undefined;
    return Promise.allSettled([retiredEngine?.close(), retiredCandles?.close()]);
  };
  read.isCurrent = (result) => {
    const snapshot = evidence.get(result);
    return Boolean(snapshot && !snapshot.observationOnly && selected === snapshot.current &&
      (!snapshot.retainSnapshots || selected.service.areSnapshotsCurrent(result)) &&
      selected.references.every((reference, index) => snapshot.definitions[index] &&
        selected.catalog.get(reference) === snapshot.definitions[index]));
  };
  read.isColumnCurrent = (result, column) => {
    const snapshot = evidence.get(result);
    if (!snapshot || selected !== snapshot.current || !column?.reference) return false;
    const { workspaceId, indicatorId, plotId } = column.reference;
    if (typeof plotId !== 'string' || !plotId) return false;
    return selected.references.some((reference, index) => {
      if (reference.workspaceId !== workspaceId || reference.indicatorId !== indicatorId) return false;
      const saved = snapshot.definitions[index];
      return Boolean(saved && selected.catalog.get(reference) === saved && saved.indicator.showInScreener &&
        (saved.indicator.screenerPlotIds === null || saved.indicator.screenerPlotIds.includes(plotId)));
    });
  };
  read.fingerprint = (result) => {
    if (!read.isCurrent(result)) return undefined;
    const snapshot = evidence.get(result);
    return idFor(snapshot.definitions.map(({ indicator }) => ({ source: indicator.source,
      inputs: Object.entries(indicator.inputs).sort(([first], [second]) => first.localeCompare(second)),
      timeframe: indicator.screenerTimeframe })));
  };
  read.close = async () => {
    if (closed) return;
    closed = true;
    await read.clear();
  };
  return read;
}
