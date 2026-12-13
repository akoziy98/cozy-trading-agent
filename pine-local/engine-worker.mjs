import { createRequire } from 'node:module';

import { auxiliaryTimeoutMs, candleSnapshotLimit, cleanSeriesSnapshot, maxAuxiliaryInFlight,
  validSeriesQuery } from './engine-series.mjs';

const require = createRequire(import.meta.url);
const { PineSessionEngine, executionKeyId, isPineWorkerCommand, isPineResult, sanitizePineError } = require(process.argv[2]);
const maxSessions = Number(process.argv[3]);
if (!process.send || !Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > 256) process.exit(1);

const engine = new PineSessionEngine();
const sessions = new Map();
const pending = new Map();
const requests = new Map();
const candleSignature = (c) => JSON.stringify([c.openTime, c.closeTime, c.eventTime, c.isClosed, c.open, c.high, c.low, c.close, c.volume]);

function send(id, data) {
  if (process.connected) process.send({ id, ...data }, () => {});
}

function forget(identity, key) {
  sessions.delete(identity);
  engine.stop(key);
}

function finish(identity, data) {
  const task = pending.get(identity);
  if (!task) return;
  pending.delete(identity);
  requests.delete(task.id);
  for (const { settle } of task.demands.values()) settle();
  if (data.result && ['ready', 'insufficient-history'].includes(data.result.status)) task.entry.last = data.result;
  else forget(identity, task.entry.key);
  send(task.id, data);
}

function evict() {
  if (sessions.size < maxSessions) return true;
  for (const [identity, { key }] of sessions) {
    if (pending.has(identity)) continue;
    forget(identity, key);
    return true;
  }
  return false;
}

engine.onResult((result) => {
  const identity = executionKeyId(result.key);
  const task = pending.get(identity);
  if (!task || !isPineResult(result, 'screener')) return;
  if (result.status !== 'error' && result.asOf !== task.expected) return;
  const safe = result.error === undefined ? result : { ...result, error: sanitizePineError(result.error) };
  finish(identity, { result: safe });
});

/** Returns null when a snapshot would require removing bars or reversing updates. */
function diff(previous, snapshot) {
  if (!previous || previous.historyComplete !== snapshot.historyComplete) return null;
  const old = previous.candles;
  const next = snapshot.candles;
  const byTime = new Map(old.map((candle) => [candle.openTime, candle]));
  const nextTimes = new Set(next.map((candle) => candle.openTime));
  if (old.some((candle) => !nextTimes.has(candle.openTime) &&
    (next.length !== candleSnapshotLimit(snapshot.key.timeframe) || candle.openTime >= next[0].openTime))) return null;
  const updates = [];
  for (const candle of next) {
    const past = byTime.get(candle.openTime);
    if (past && (candle.eventTime < past.eventTime || (past.isClosed === true && candle.isClosed !== true))) return null;
    if (!past || candleSignature(candle) !== candleSignature(past)) updates.push({ key: snapshot.key, candle });
  }
  return updates;
}

const auxiliaryError = () => new Error('Auxiliary candle data is unavailable.');
function demand(task, query, signal) {
  task.entry.usedAuxiliary = true;
  if (pending.get(task.identity) !== task || signal?.aborted || task.demands.size >= maxAuxiliaryInFlight ||
      !validSeriesQuery(task.entry.key.series, query)) return Promise.reject(auxiliaryError());
  const demandId = ++task.sequence;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (task.demands.has(demandId)) send(task.id, { type: 'auxiliary-cancel', demandId });
      settle();
    };
    const timer = setTimeout(cancel, auxiliaryTimeoutMs + 100);
    function settle(snapshot) {
      task.demands.delete(demandId);
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (snapshot) resolve(snapshot);
      else reject(auxiliaryError());
    }
    task.demands.set(demandId, { query, settle });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    else send(task.id, { type: 'auxiliary', demandId, query });
  });
}

function evaluate(id, input, hasResolver) {
  const candidate = { type: 'start', requestId: id, ...input };
  if (!isPineWorkerCommand(candidate, 'screener') || candidate.type !== 'start') { send(id, { error: true }); return; }
  const { key, definition, snapshot } = candidate;
  if (snapshot.candles.some((candle, index) => index > 0 && snapshot.candles[index - 1].openTime >= candle.openTime)) {
    send(id, { error: true }); return;
  }
  const identity = executionKeyId(key);
  if (pending.has(identity)) { send(id, { error: true }); return; }
  const fingerprint = JSON.stringify(definition);
  let entry = sessions.get(identity);
  const updates = entry?.fingerprint === fingerprint && !entry.usedAuxiliary &&
    !(hasResolver && !entry.hasResolver) ? diff(entry.snapshot, snapshot) : null;
  if (updates?.length === 0 && entry?.last) {
    sessions.delete(identity); sessions.set(identity, entry);
    send(id, { result: entry.last }); return;
  }
  if (updates === null && entry) { forget(identity, key); entry = undefined; }
  if (!entry && !evict()) { send(id, { error: true }); return; }
  entry ??= { key, fingerprint };
  entry.snapshot = snapshot;
  entry.hasResolver = hasResolver;
  sessions.delete(identity); sessions.set(identity, entry);
  const expected = snapshot.candles.length ? Math.max(...snapshot.candles.map(({ eventTime }) => eventTime)) : null;
  const task = { id, entry, expected, identity, demands: new Map(), sequence: 0 };
  pending.set(identity, task);
  requests.set(id, identity);
  try {
    if (updates && updates.length) engine.update(key, updates);
    else void Promise.resolve(engine.start(key, definition, snapshot, hasResolver ? (query, signal) => {
      const current = pending.get(identity);
      return current?.entry === entry ? demand(current, query, signal) : Promise.reject(auxiliaryError());
    } : undefined)).catch(() => {
      if (pending.get(identity)?.id === id) finish(identity, { error: true });
    });
  } catch { finish(identity, { error: true }); }
}

process.on('message', ({ type, id, input, demandId, snapshot, hasResolver } = {}) => {
  if (typeof id !== 'string' || id.length > 80) return;
  if (type === 'evaluate') evaluate(id, input, hasResolver === true);
  if (type === 'auxiliary-result') {
    const task = pending.get(requests.get(id));
    const requested = task?.demands.get(demandId);
    if (requested) requested.settle(cleanSeriesSnapshot(snapshot, requested.query));
  }
  if (type === 'cancel') {
    const identity = requests.get(id);
    if (identity === undefined) send(id, { cancelled: true });
    else finish(identity, { cancelled: true });
  }
});

process.on('disconnect', () => { engine.dispose(); process.exit(0); });
