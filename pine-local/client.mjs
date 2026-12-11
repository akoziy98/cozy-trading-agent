import { readSmallFile, requestSchema } from './config.mjs';

const MAX_RESPONSE_BYTES = 384 * 1024;

export function createLocalPineReader({ endpointFile, fetchImpl = fetch, timeoutMs = 2_000 }) {
  return async function readPine(input, { signal } = {}) {
    const query = requestSchema.parse(input);
    const { origin, token } = JSON.parse(await readSmallFile(endpointFile, 1024));
    if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(origin) ||
        typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token) || new URL(origin).origin !== origin) {
      throw new Error('Invalid local Pine endpoint');
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(`${origin}/v1/context`, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(query), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Local Pine data unavailable');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let json = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new Error('Local Pine response too large');
        json += decoder.decode(value, { stream: true });
      }
      const result = JSON.parse(json + decoder.decode());
      if (!Array.isArray(result?.screeners) || result.screeners.length > query.screeners.length) {
        throw new Error('Invalid local Pine response');
      }
      return result;
    } finally { await reader.cancel().catch(() => {}); }
  };
}
