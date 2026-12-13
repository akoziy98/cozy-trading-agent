import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultBundlePath } from './engine-build.mjs';
import { auxiliaryTimeoutMs, candleSnapshotLimit, cleanSeriesSnapshot, maxAuxiliaryBytes, maxAuxiliaryInFlight,
  validSeriesQuery } from './engine-series.mjs';

const worker = fileURLToPath(new URL('./engine-worker.mjs', import.meta.url));
const seriesProtocol = fileURLToPath(new URL('./engine-series.mjs', import.meta.url));
const maxPending = 128;
const maxSource = 100_000;
const engineError = (code, message) => Object.assign(new Error(message), { code });
const cancelled = () => new DOMException('Local Pine request cancelled.', 'AbortError');
const executionId = (key) => JSON.stringify([key.workspaceId, key.consumerId, key.context, key.indicatorId,
  key.revision, key.generation, key.series.source, key.series.exchange, key.series.market, key.series.symbol, key.series.timeframe]);

/** Only owner-approved native Pine. Node's permission mode is defense in depth, not a hostile-code sandbox. */
export function createPineEngine({ bundlePath = defaultBundlePath, timeoutMs = 12_000, maxSessions = 96 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000 ||
      !Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > 256) throw new RangeError('Invalid local Pine engine limits.');
  const bundle = realpathSync(resolve(bundlePath));
  const childEnv = process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const jobs = new Map();
  const tails = new Map();
  let current;
  let closed = false;
  let active = 0;

  function finish(id, error, result) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    clearTimeout(job.timer);
    job.auxiliary.abort();
    job.signal?.removeEventListener('abort', job.onAbort);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  function retire(child, error) {
    if (current === child) current = undefined;
    for (const [id, job] of jobs) if (job.child === child) finish(id, error);
  }

  function getChild() {
    if (current?.connected) return current;
    if (closed) throw engineError('PINE_ENGINE_CLOSED', 'The local Pine engine is closed.');
    const child = fork(worker, [bundle, String(maxSessions)], {
      env: childEnv, execArgv: ['--permission', `--allow-fs-read=${worker}`, `--allow-fs-read=${seriesProtocol}`, `--allow-fs-read=${bundle}`, '--max-old-space-size=512'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json', windowsHide: true,
    });
    current = child;
    const unavailable = () => retire(child, engineError('PINE_ENGINE_UNAVAILABLE', 'The local Pine process stopped.'));
    child.once('error', unavailable);
    child.once('exit', unavailable);
    child.on('message', (message) => {
      if (!message || typeof message.id !== 'string') return;
      const job = jobs.get(message.id);
      if (job?.child !== child) return;
      if (message.type === 'auxiliary') { void fetchAuxiliary(message, job); return; }
      if (message.type === 'auxiliary-cancel') { job.reading.get(message.demandId)?.abort(); return; }
      if (message.result) finish(message.id, null, message.result);
      else if (message.cancelled) finish(message.id, cancelled());
      else finish(message.id, engineError('PINE_ENGINE_RUNTIME', 'The local Pine calculation could not complete.'));
    });
    return child;
  }

  async function fetchAuxiliary({ id, demandId, query }, job) {
    if (!Number.isSafeInteger(demandId) || demandId <= job.lastDemand || job.auxiliary.signal.aborted) return;
    job.lastDemand = demandId;
    const sendAuxiliary = (snapshot) => {
      if (jobs.get(id) === job && !job.auxiliary.signal.aborted && job.child.connected) {
        job.child.send({ type: 'auxiliary-result', id, demandId, ...(snapshot ? { snapshot } : {}) }, () => {});
      }
    };
    if (!job.resolveSeries || !validSeriesQuery(job.series, query) || job.reading.size >= maxAuxiliaryInFlight ||
        (job.auxiliaryBytes += Buffer.byteLength(JSON.stringify(query))) > maxAuxiliaryBytes) {
      sendAuxiliary(); return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    job.auxiliary.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, auxiliaryTimeoutMs);
    let cancel;
    const deadline = new Promise((_, reject) => {
      cancel = () => reject(cancelled());
      controller.signal.addEventListener('abort', cancel, { once: true });
    });
    job.reading.set(demandId, controller);
    try {
      const reading = Promise.resolve().then(() => job.resolveSeries(query, controller.signal));
      const snapshot = cleanSeriesSnapshot(await Promise.race([reading, deadline]), query);
      if (snapshot && (job.auxiliaryBytes += Buffer.byteLength(JSON.stringify(snapshot))) <= maxAuxiliaryBytes) {
        sendAuxiliary(snapshot);
      } else sendAuxiliary();
    } catch { sendAuxiliary(); }
    finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', cancel);
      job.auxiliary.signal.removeEventListener('abort', abort);
      job.reading.delete(demandId);
    }
  }

  async function send(input, signal, resolveSeries) {
    if (signal?.aborted) throw cancelled();
    if (jobs.size >= maxPending) throw engineError('PINE_ENGINE_BUSY', 'The local Pine process is busy.');
    const child = getChild();
    const id = randomUUID();
    return new Promise((resolveResult, reject) => {
      const onAbort = () => {
        // Keep the watchdog armed until the child acknowledges cancellation. If it
        // is stuck in synchronous computation, abort still cannot leave it alive.
        reject(cancelled());
        jobs.get(id)?.auxiliary.abort();
        if (child.connected) child.send({ type: 'cancel', id }, () => {});
      };
      const timer = setTimeout(() => {
        finish(id, engineError('PINE_ENGINE_TIMEOUT', 'The local Pine calculation timed out.'));
        retire(child, engineError('PINE_ENGINE_RESTARTED', 'The local Pine process was restarted.'));
        child.kill('SIGKILL');
      }, timeoutMs);
      jobs.set(id, { child, resolve: resolveResult, reject, timer, signal, onAbort, resolveSeries, series: input.key.series,
        auxiliary: new AbortController(), lastDemand: 0, reading: new Map(), auxiliaryBytes: 0 });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { finish(id, cancelled()); return; }
      child.send({ type: 'evaluate', id, input, hasResolver: !!resolveSeries }, (error) => {
        if (error) finish(id, engineError('PINE_ENGINE_UNAVAILABLE', 'The local Pine process is unavailable.'));
      });
    });
  }

  async function evaluate(input, { signal, resolveSeries } = {}) {
    if (closed) throw engineError('PINE_ENGINE_CLOSED', 'The local Pine engine is closed.');
    if (signal?.aborted) throw cancelled();
    if (resolveSeries !== undefined && typeof resolveSeries !== 'function') {
      throw engineError('PINE_ENGINE_INPUT', 'Invalid local Pine series resolver.');
    }
    if (active >= maxPending) throw engineError('PINE_ENGINE_BUSY', 'The local Pine process is busy.');
    const { key, definition, snapshot } = input ?? {};
    if (key?.context !== 'screener' || !key.series || !definition || typeof definition.source !== 'string' ||
        definition.source.length > maxSource || !Array.isArray(snapshot?.candles) ||
        snapshot.candles.length > candleSnapshotLimit(key.series.timeframe)) {
      throw engineError('PINE_ENGINE_INPUT', 'Invalid local Pine screener request.');
    }
    // Same-key updates are ordered. Different symbols continue independently.
    const identity = executionId(key);
    const previous = tails.get(identity) ?? Promise.resolve();
    active++;
    const task = previous.then(() => send({ key, definition, snapshot }, signal, resolveSeries));
    const tail = task.catch(() => {});
    tails.set(identity, tail);
    void tail.then(() => {
      active--;
      if (tails.get(identity) === tail) tails.delete(identity);
    });
    if (!signal) return task;
    let onAbort;
    const cancellation = new Promise((_, reject) => {
      onAbort = () => reject(cancelled());
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try { return await Promise.race([task, cancellation]); }
    finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    const child = current;
    if (!child) return;
    retire(child, engineError('PINE_ENGINE_CLOSED', 'The local Pine engine is closed.'));
    const terminated = new Promise((resolve) => child.once('close', resolve));
    child.kill('SIGKILL');
    await terminated;
  }

  return { evaluate, close };
}
