import { z } from 'zod';

const maxContextBytes = 5.5 * 1024 * 1024;
export const maxScreeners = 8;
export const screenerName = z.string().trim().min(1).max(100).regex(/^[^\u0000]+$/);
export const screenerKey = (name) => name.trim().toLowerCase();
export const uniqueNames = (entries) => new Set(entries.map(({ name }) => screenerKey(name))).size === entries.length;

const namedSelections = z.array(z.object({ name: screenerName, config: z.record(z.string(), z.unknown()) }))
  .min(1).max(maxScreeners).refine(uniqueNames);

export function marketScopes(context, name) {
  const { config, market, markets } = context;
  if (!Array.isArray(market?.rows)) throw new Error('Invalid Cozy market snapshot');
  if (config?.screenerConfigs === undefined) {
    if (name !== undefined || markets !== undefined) throw new Error('Unexpected Cozy screener');
    return [{ market, config: config?.screenerConfig }];
  }
  const selections = namedSelections.parse(config.screenerConfigs);
  const expected = name === undefined ? selections : selections.filter(({ name: saved }) =>
    screenerKey(saved) === screenerKey(name));
  if (!Array.isArray(markets) || !expected.length || expected.length !== markets.length) {
    throw new Error('Missing Cozy screener snapshot');
  }
  return expected.map((selection, index) => {
    const snapshot = markets[index];
    if (snapshot?.name !== selection.name || !Array.isArray(snapshot.market?.rows)) {
      throw new Error('Invalid Cozy screener snapshot');
    }
    return { ...selection, market: snapshot.market };
  });
}

export class ContextSizeError extends Error {}

export async function readContextBody(response) {
  if (!response.body) throw new Error('Invalid Cozy context body');
  if (Number(response.headers.get('content-length')) > maxContextBytes) {
    void response.body.cancel().catch(() => undefined);
    throw new ContextSizeError('Cozy context exceeded its size limit');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      length += value.byteLength;
      if (length > maxContextBytes) throw new ContextSizeError('Cozy context exceeded its size limit');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
