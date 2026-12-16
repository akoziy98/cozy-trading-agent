import { createHash } from 'node:crypto';
import { intervals, requestSchema, resolveWorkspaceIndicator, screenerKey } from './config.mjs';
import { candleSnapshotLimit, cleanSeriesSnapshot, sameSeries, validSeriesQuery } from './engine-series.mjs';

const MAX_CACHE = 256;
const MAX_CONCURRENT_ROWS = 4;
const MAX_BACKGROUND_READS = 4;
const MAX_CLOCK_AHEAD_MS = 2_000;
const MAX_PLOTS = 8;
const engineStatuses = new Set(['waiting-data', 'calculating', 'insufficient-history', 'stale', 'error', 'disabled']);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function waitFor(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createPineService({ config, candleSource, engine, workspaceCatalog, strategyBindings, signal: lifetimeSignal,
  now = Date.now, replyBudgetMs = 1_300 }) {
  const cache = new Map();
  const activeReads = new Map();
  const resolved = new WeakMap();
  const usesAuxiliary = new WeakSet();

  function resolve(binding) {
    if (!binding.workspace) return binding;
    const saved = workspaceCatalog?.get(binding.workspace);
    if (!saved) { resolved.delete(binding); return undefined; }
    const previous = resolved.get(binding);
    if (previous?.saved === saved.indicator) return previous.value;
    const value = resolveWorkspaceIndicator(binding, saved);
    resolved.set(binding, { saved: saved.indicator, value });
    return value;
  }

  function configurationStatus(latest, indicator) {
    if (!latest) return 'unavailable';
    if (latest.disabled) return 'disabled';
    if (latest.executionId !== indicator.executionId || JSON.stringify(latest.plotIds) !== JSON.stringify(indicator.plotIds)) return 'stale';
  }

  function evaluate(indicator, snapshot, allowFormingUpdates) {
    const { definition, executionId } = indicator;
    const hash = digest(snapshot.candles);
    const series = snapshot.key;
    const key = { workspaceId: 'local-pine', consumerId: 'local-pine', context: 'screener', indicatorId: executionId,
      revision: definition.revision, generation: 1, series };
    const cacheKey = JSON.stringify([executionId, series, hash, allowFormingUpdates]);
    const existing = usesAuxiliary.has(indicator) ? undefined : cache.get(cacheKey);
    cache.delete(cacheKey);
    if (existing) {
      cache.set(cacheKey, existing);
      return existing.promise;
    }
    const dependencies = [];
    let auxiliaryStatus;
    let pendingAuxiliary = 0;
    const unavailable = (status) => {
      auxiliaryStatus ??= status;
      throw new Error('Auxiliary candle data is unavailable.');
    };
    const resolveSeries = async (query, signal) => {
      usesAuxiliary.add(indicator);
      pendingAuxiliary++;
      try {
        if (!validSeriesQuery(series, query) || !Object.hasOwn(intervals, query.series.timeframe)) {
          return unavailable('error');
        }
        signal?.throwIfAborted();
        const { symbol, timeframe } = query.series;
        const auxiliary = await candleSource.snapshot({ symbol, timeframe }, { signal });
        signal?.throwIfAborted();
        if (!sameSeries(auxiliary?.key, query.series)) return unavailable('error');
        if (!auxiliary.liveConnected || !auxiliary.candles?.length) return unavailable('waiting-data');
        if (!auxiliary.historyComplete) return unavailable('insufficient-history');
        if (!snapshotCurrent(auxiliary, now(), allowFormingUpdates)) return unavailable('stale');
        const candles = auxiliary.candles.filter(({ openTime }) =>
          (query.from === undefined || openTime >= query.from) &&
          (query.to === undefined || openTime < query.to)).slice(-query.limit);
        const safe = cleanSeriesSnapshot({ ...auxiliary, candles }, query);
        if (!safe) return unavailable('error');
        dependencies.push(auxiliary);
        return safe;
      } catch {
        return unavailable('unavailable');
      } finally { pendingAuxiliary--; }
    };

    const entry = { promise: Promise.resolve().then(async () => {
      try {
        const result = await engine.evaluate({ key, definition, snapshot }, { resolveSeries });
        return { result, dependencies, auxiliaryStatus: auxiliaryStatus ?? (pendingAuxiliary > 0 ? 'unavailable' : undefined) };
      } catch {
        return { dependencies, auxiliaryStatus: auxiliaryStatus ?? 'unavailable' };
      }
    }) };
    if (!usesAuxiliary.has(indicator)) {
      cache.set(cacheKey, entry);
      if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
    }
    const discard = () => { if (cache.get(cacheKey) === entry) cache.delete(cacheKey); };
    void entry.promise.then(({ result }) => {
      if (usesAuxiliary.has(indicator) || !result || result.status === 'error') discard();
    }, discard);
    return entry.promise;
  }

  function current(candle, timeframe, clock) {
    return Number.isSafeInteger(candle.eventTime) && candle.eventTime >= candle.openTime &&
      candle.eventTime <= clock + MAX_CLOCK_AHEAD_MS && clock - candle.eventTime <= config.maxAgeMs &&
      candle.openTime === Math.floor(clock / intervals[timeframe]) * intervals[timeframe];
  }

  function snapshotCurrent(snapshot, clock, allowFormingUpdates) {
    return snapshot?.liveConnected && snapshot.liveCurrent && snapshot.historyComplete &&
      snapshot.candles?.length > 0 && current(snapshot.candles.at(-1), snapshot.key.timeframe, clock) &&
      (!candleSource.isSnapshotCurrent || candleSource.isSnapshotCurrent(snapshot, { allowFormingUpdates }));
  }

  async function cell(indicator, original, symbol, allowFormingUpdates) {
    if (!original?.liveConnected || !original.candles?.length) return { status: 'waiting-data' };
    if (!original.historyComplete) return { status: 'insufficient-history' };
    const { timeframe } = indicator.column;
    const { key } = original;
    const candles = original.candles.slice(-candleSnapshotLimit(timeframe));
    const candle = candles.at(-1);
    if (key?.symbol !== symbol || key?.timeframe !== timeframe ||
        !snapshotCurrent(original, now(), allowFormingUpdates)) return { status: 'stale' };
    const { result, dependencies, auxiliaryStatus } = await evaluate(indicator, { key, candles, historyComplete: true }, allowFormingUpdates);
    if (auxiliaryStatus) return { status: auxiliaryStatus };
    if (dependencies.some((snapshot) => !snapshotCurrent(snapshot, now(), allowFormingUpdates))) return { status: 'stale' };
    if (result?.status !== 'ready') return { status: engineStatuses.has(result?.status) ? result.status : 'error' };
    const snapshotVersion = candles.reduce((latest, bar) => Math.max(latest, bar.eventTime), candle.eventTime);
    if (result.asOf !== snapshotVersion || !current(candle, timeframe, now())) return { status: 'stale' };
    const plots = new Map();
    for (const { meta: { id, title }, points } of result.plots ?? []) {
      if (indicator.plotId !== null && id !== indicator.plotId) continue;
      const point = points.at(-1);
      const reading = point?.time === candle.openTime && Number.isFinite(point.value)
        ? { status: 'ready', value: point.value, asOfMs: candle.eventTime, candleOpenTimeMs: point.time }
        : { status: 'insufficient-history' };
      plots.set(id, { title, reading });
    }
    return { status: 'insufficient-history', plots, dependencies };
  }

  function plan(input, allowFormingUpdates) {
    const { agentId, screeners } = requestSchema.parse(input);
    const bindings = config.agents?.get(agentId.toLowerCase());
    const sources = screeners.map(({ name, symbols }) => {
      const wanted = strategyBindings ?? bindings?.get(screenerKey(name)) ?? [];
      const indicators = wanted.flatMap((binding) => {
        const indicator = resolve(binding);
        return indicator ? [{ binding, indicator }] : [];
      });
      return { name, symbols: [...new Set(symbols)], indicators, configured: wanted.length > 0,
        hasAllSettings: wanted.length === indicators.length, rows: [] };
    });
    const limit = config.maxSymbolsPerRead ?? sources.reduce((total, { symbols }) => total + symbols.length, 0);
    const jobs = [];
    for (let offset = 0; jobs.length < limit; offset++) {
      const previous = jobs.length;
      for (const source of sources) {
        const symbol = source.symbols[offset];
        if (symbol && source.indicators.length) {
          const row = { symbol, indicators: new Map(), done: false };
          source.rows.push(row);
          jobs.push({ source, row });
          if (jobs.length >= limit) break;
        }
      }
      if (jobs.length === previous) break;
    }
    const identity = JSON.stringify([allowFormingUpdates, ...sources.map(({ name, indicators, symbols, configured, hasAllSettings }) =>
      [name, indicators.map(({ binding, indicator: { column, executionId, plotId, plotIds } }) =>
        [binding.workspace, column.id, column.name, column.timeframe, plotId, plotIds, executionId]), configured, hasAllSettings, symbols])]);
    return { identity, sources, jobs, allowFormingUpdates };
  }

  async function warm({ jobs, allowFormingUpdates }, canContinue) {
    const reads = new Map();
    let cursor = 0;
    async function worker() {
      while (canContinue()) {
        const job = jobs[cursor++];
        if (!job) return;
        for (const { binding, indicator } of job.source.indicators) {
          if (!canContinue()) return;
          const { id, timeframe } = indicator.column;
          const { symbol } = job.row;
          const seriesKey = `${symbol}/${timeframe}`;
          try {
            const status = configurationStatus(resolve(binding), indicator);
            if (status) { job.row.indicators.set(id, { value: { status } }); continue; }
            if (!reads.has(seriesKey)) reads.set(seriesKey, Promise.resolve().then(() => candleSource.snapshot({ symbol, timeframe })));
            const snapshot = await reads.get(seriesKey);
            if (!canContinue()) return;
            const updatedStatus = configurationStatus(resolve(binding), indicator);
            const value = updatedStatus ? { status: updatedStatus } : await cell(indicator, snapshot, symbol, allowFormingUpdates);
            job.row.indicators.set(id, { value, snapshot });
          } catch { job.row.indicators.set(id, { value: { status: 'unavailable' } }); }
        }
        job.row.done = true;
      }
    }
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_ROWS, jobs.length) }, worker));
  }

  function columnsFor(latest, status, rows, workspace) {
    const { column, plotId, plotIds } = latest;
    const withReference = (output, outputId) => workspace
      ? { ...output, reference: { ...workspace, plotId: outputId } } : output;
    if (plotId !== null) return [{ column: withReference(column, plotId), status, baseId: column.id, plotId }];
    if (status || (plotIds && plotIds.length > MAX_PLOTS)) return [];
    const discovered = new Map();
    for (const row of rows) {
      for (const [id, { title }] of row.indicators.get(column.id)?.value.plots ?? []) {
        if (!discovered.has(id)) discovered.set(id, title);
      }
    }
    const selected = plotIds ?? [...discovered.keys()];
    if (selected.length > MAX_PLOTS) return [];
    return [...new Set(selected)].map((id) => ({
      column: withReference({ ...column, id: `pine_${digest([column.id, id]).slice(0, 40)}`,
        name: selected.length === 1 ? column.name : `${column.name.slice(0, 120)} · ${(discovered.get(id) || id).replace(/[\x00-\x1f\x7f]/gu, ' ').slice(0, 77)}` }, id),
      status, baseId: column.id, plotId: id,
    }));
  }

  function response({ sources, allowFormingUpdates }) {
    const clock = now();
    return { screeners: sources.map(({ name, indicators, symbols, configured, hasAllSettings, rows }) => {
      const groups = indicators.map(({ binding, indicator }) => {
        const latest = resolve(binding);
        return latest ? columnsFor(latest, configurationStatus(latest, indicator), rows,
          strategyBindings ? binding.workspace : undefined) : [];
      });
      const columns = groups.flat();
      const selectionComplete = hasAllSettings && groups.length > 0 && groups.every((group) => group.length > 0);
      return {
        ...(name !== undefined && { name }), configured, columns: columns.map(({ column }) => column),
        ...(strategyBindings && { selectionComplete }),
        rows: columns.length ? rows.map((row) => ({ symbol: row.symbol, indicators: Object.fromEntries(columns.map(({ column: { id, timeframe }, status, baseId, plotId }) => {
          if (status) return [id, { status }];
          const entry = row.indicators.get(baseId);
          const snapshot = entry?.snapshot;
          const value = entry?.value.plots?.get(plotId)?.reading ?? { status: entry?.value.status ?? 'waiting-data' };
          const expired = value.status === 'ready' &&
            (!current({ openTime: value.candleOpenTimeMs, eventTime: value.asOfMs }, timeframe, clock) ||
              !snapshotCurrent(snapshot, clock, allowFormingUpdates) ||
              entry.value.dependencies?.some((auxiliary) => !snapshotCurrent(auxiliary, clock, allowFormingUpdates)));
          return [id, expired ? { status: 'stale' } : value];
        })) })) : [],
        complete: selectionComplete && columns.every(({ status }) => status !== 'stale') &&
          rows.length === symbols.length && rows.every(({ done }) => done),
      };
    }) };
  }

  // A single-symbol dispatch receipt must remain verifiable without another async read.
  // Never retain full candle histories for broad scans or expose them in the response.
  const receipts = new WeakMap();
  function areSnapshotsCurrent(result) {
    const snapshots = receipts.get(result);
    const clock = now();
    return Boolean(snapshots?.length && typeof candleSource.isSnapshotCurrent === 'function' &&
      snapshots.every(snapshot => snapshotCurrent(snapshot, clock, false)));
  }

  async function read(input, { waitForCompletion = false, allowFormingUpdates = false, retainSnapshots = false, signal } = {}) {
    const requestSignal = lifetimeSignal && signal ? AbortSignal.any([lifetimeSignal, signal]) : lifetimeSignal ?? signal;
    requestSignal?.throwIfAborted();
    const newPlan = plan(input, waitForCompletion && allowFormingUpdates === true);
    if (!newPlan.jobs.length) return response(newPlan);
    const { identity } = newPlan;
    let active = activeReads.get(identity);
    while (waitForCompletion && (active?.cancelled || (!active && activeReads.size >= MAX_BACKGROUND_READS))) {
      const available = active?.done ?? Promise.race([...activeReads.values()].map(({ done }) => done));
      await waitFor(available, requestSignal);
      requestSignal?.throwIfAborted();
      active = activeReads.get(identity);
    }
    if (!active && activeReads.size < MAX_BACKGROUND_READS) {
      active = { plan: newPlan, background: false, waiters: 0, cancelled: false };
      active.done = Promise.resolve().then(() => warm(newPlan,
        () => !active.cancelled && !lifetimeSignal?.aborted)).finally(() => activeReads.delete(identity));
      activeReads.set(identity, active);
    }
    if (!active || active.cancelled) return response(newPlan);
    if (waitForCompletion) {
      active.waiters++;
      try { await waitFor(active.done, requestSignal); }
      finally {
        active.waiters--;
        if (requestSignal?.aborted && active.waiters === 0 && !active.background) active.cancelled = true;
      }
    } else {
      // Partial replies keep warming in the background. Completion waiters
      // only abandon plans that no other caller is using.
      active.background = true;
      let timer;
      const budget = new Promise((resolve) => { timer = setTimeout(resolve, replyBudgetMs); });
      try { await waitFor(Promise.race([active.done, budget]), requestSignal); }
      finally { clearTimeout(timer); }
    }
    requestSignal?.throwIfAborted();
    const result = response(active.plan);
    if (retainSnapshots && waitForCompletion && !active.plan.allowFormingUpdates && active.plan.jobs.length === 1) {
      const [{ row }] = active.plan.jobs;
      if (row.done) receipts.set(result, [...row.indicators.values()].flatMap(({ snapshot, value }) =>
        [snapshot, ...(value.dependencies ?? [])]));
    }
    return result;
  }
  return { read, areSnapshotsCurrent };
}
