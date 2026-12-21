import { readContextBody } from './agent-market-context.mjs';

const scopes = new Set(['market', 'api', 'hybridMarketUpstream', 'edge', 'control']);
const maximumDelay = 24 * 60 * 60 * 1_000;

export class CozyRateLimitError extends Error {
  constructor(scope, retryAt) {
    super('Cozy rate limit reached. Retry after the indicated time.');
    this.code = 'rateLimited';
    this.status = 429;
    this.scope = scope;
    this.retryAt = retryAt;
  }

  toJSON() {
    return { code: this.code, message: this.message, scope: this.scope, retryAt: new Date(this.retryAt).toISOString() };
  }
}

export async function readCozyRateLimit(response, fallbackScope, now = Date.now()) {
  const header = response.headers.get('retry-after')?.trim() ?? '';
  const fromHeader = /^[0-9]+$/u.test(header) ? now + Number(header) * 1_000 : Date.parse(header);
  const body = await readContextBody(response).catch(() => undefined);
  const { scope, retryAt } = body?.error?.data ?? {};
  const fromBody = typeof retryAt === 'string' ? Date.parse(retryAt) : NaN;
  const candidates = [fromHeader, fromBody].filter(Number.isFinite);
  const due = candidates.length ? Math.max(...candidates) : now + 1_000;
  return new CozyRateLimitError(scopes.has(scope) ? scope : fallbackScope,
    Math.min(now + maximumDelay, Math.max(now + 100, due)));
}

export function rateLimitToolResult(error) {
  const data = error.toJSON();
  return { isError: true, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function retryDelay(error, now = Date.now()) {
  return Math.max(0, error.retryAt - now) + Math.floor(Math.random() * 250);
}

// Old servers validate heartbeat bodies strictly. Report relative time to avoid clock skew.
export function marketRetryReport(control, remainingMs) {
  if (control?.supportsMarketRetry !== true || !(remainingMs > 0)) return {};
  return { marketRetryInMs: Math.min(maximumDelay, Math.ceil(remainingMs)) };
}
