import { z } from 'zod';
import { isCozyObservationToken, isCozyProfileToken, readCozyOrigin } from '../agent-runtime/cozy-credentials.mjs';
import { readCozyRateLimit, retryDelay } from '../agent-runtime/cozy-rate-limit.mjs';
import { uuid } from '../agent-runtime/state.mjs';
import { intervals } from './config.mjs';

const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 7_000;
const MAX_CONCURRENT_REQUESTS = 4;
export const WORKSPACE_REFRESH_MS = 10_000;
const identifier = z.string().min(1).max(200);
const input = z.union([z.number(), z.boolean(), z.string().max(4096)]);
const definitionSchema = z.object({
  workspaceId: identifier,
  indicator: z.object({
    id: identifier,
    name: z.string().min(1).max(200),
    source: z.string().min(1).max(100_000),
    revision: z.number().int().nonnegative(),
    inputs: z.record(identifier, input).refine(inputs => Object.keys(inputs).length <= 200),
    showOnChart: z.boolean(),
    showInScreener: z.boolean(),
    screenerTimeframe: z.enum(Object.keys(intervals)),
    screenerPlotIds: z.array(identifier).max(200).nullable(),
  }),
});

function pathId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 200 && id.isWellFormed() &&
    id !== '.' && id !== '..' && !/[\\/\x00-\x1f\x7f]/u.test(id);
}

const keyOf = ({ workspaceId, indicatorId }) => JSON.stringify([workspaceId, indicatorId]);

function untilAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function readDefinition(response, signal) {
  if (!response.body) throw new Error('Missing Cozy Pine definition');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await untilAbort(reader.read(), signal);
      if (done) return definitionSchema.safeParse(JSON.parse(json + decoder.decode())).data;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('Cozy Pine definition is too large');
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function createWorkspacePineCatalog({ origin, token, agentId, references, fetchImpl = globalThis.fetch,
  refreshMs = WORKSPACE_REFRESH_MS, now = Date.now } = {}) {
  const base = readCozyOrigin(origin);
  const validCredential = agentId === undefined ? isCozyProfileToken(token)
    : uuid.test(agentId) && isCozyObservationToken(token);
  if (!validCredential || !Array.isArray(references) || !Number.isSafeInteger(refreshMs) || refreshMs < 1) {
    throw new Error('Invalid Cozy Pine catalog configuration');
  }
  const endpoints = new Map();
  for (const ref of references) {
    if (!pathId(ref?.workspaceId) || !pathId(ref.indicatorId)) throw new Error('Invalid Cozy Pine indicator reference');
    const { workspaceId, indicatorId } = ref;
    const root = `${base}/api/agent/v1/agents`;
    const url = agentId === undefined
      ? `${root}/profile-config/workspaces/${encodeURIComponent(workspaceId)}/pine-indicators/${encodeURIComponent(indicatorId)}`
      : `${root}/${agentId}/pine-indicators/${encodeURIComponent(workspaceId)}/${encodeURIComponent(indicatorId)}`;
    endpoints.set(keyOf(ref), { workspaceId, indicatorId, url });
  }
  const targets = [...endpoints];
  const cache = new Map();
  const lifecycle = new AbortController();
  const retryAt = new Map();
  let inFlight;

  async function request(key, { url, workspaceId, indicatorId }, signal, authorizationLost) {
    if ((retryAt.get(key) ?? 0) > now()) return;
    retryAt.delete(key);
    const previous = cache.get(key);
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (previous?.etag) headers['If-None-Match'] = previous.etag;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    try {
      const response = await untilAbort(fetchImpl(url, {
        method: 'GET', headers, signal: requestSignal, redirect: 'error', credentials: 'omit', cache: 'no-store',
      }), requestSignal);
      const unexpectedOrigin = response.redirected || (response.url && response.url !== url);
      if (response.status === 429 && !unexpectedOrigin) {
        const error = await readCozyRateLimit(response, 'api');
        retryAt.set(key, now() + retryDelay(error));
        return;
      }
      if (response.status !== 200 || unexpectedOrigin) void response.body?.cancel().catch(() => {});
      requestSignal.throwIfAborted();
      if (unexpectedOrigin) throw new Error('Unexpected Cozy Pine response origin');
      if (response.status === 401 || response.status === 403) {
        cache.clear();
        authorizationLost.abort();
        return;
      }
      const etag = response.headers.get('etag');
      if (response.status === 304 && previous?.etag && (!etag || etag === previous.etag)) {
        cache.set(key, { ...previous, checkedAt: now() });
        return;
      }
      if (response.status !== 200) throw new Error('Cozy Pine indicator unavailable');
      const value = await readDefinition(response, requestSignal);
      requestSignal.throwIfAborted();
      if (value?.workspaceId !== workspaceId || value.indicator.id !== indicatorId) {
        throw new Error('Unexpected Cozy Pine indicator');
      }
      Object.freeze(value.indicator.inputs);
      if (value.indicator.screenerPlotIds) Object.freeze(value.indicator.screenerPlotIds);
      Object.freeze(value.indicator);
      cache.set(key, { value: Object.freeze(value), etag: /^"[a-f0-9]{64}"$/u.test(etag) ? etag : null, checkedAt: now() });
    } catch {
      cache.delete(key);
    }
  }

  function refresh({ signal } = {}) {
    if (lifecycle.signal.aborted) return Promise.resolve();
    if (inFlight) return inFlight;
    const authorizationLost = new AbortController();
    const signals = [lifecycle.signal, authorizationLost.signal];
    if (signal) signals.push(signal);
    const roundSignal = AbortSignal.any(signals);
    let next = 0;
    async function refreshNext() {
      while (!roundSignal.aborted && next < targets.length) {
        const [key, ref] = targets[next++];
        await request(key, ref, roundSignal, authorizationLost);
      }
    }
    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_REQUESTS, targets.length) }, refreshNext);
    inFlight = Promise.all(workers).then(() => {
      if (roundSignal.aborted) cache.clear();
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  }

  return {
    refresh,
    get(ref) {
      const entry = cache.get(keyOf(ref));
      if (entry && now() - entry.checkedAt < refreshMs * 2) return entry.value;
    },
    close() {
      lifecycle.abort();
      cache.clear();
    },
  };
}
