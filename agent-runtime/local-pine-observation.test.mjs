import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachLocalPine, collectLocalPine } from './local-pine-observation.mjs';

const agentId = 'c288b0f3-e6c9-495f-b1da-9cd45b67112e';
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

function selection(count, scopes = 2) {
  return {
    watchlist: [{ symbol: 'WATCHUSDT' }],
    screeners: Array.from({ length: scopes }, (_, scope) => ({
      name: `Screener ${scope + 1}`,
      complete: true,
      rows: Array.from({ length: count }, (_, n) => ({ symbol: `S${scope}T${n}USDT`, metrics: { volume: 100 } })),
    })),
  };
}

test('optional Pine budget leaves market coverage intact and retains watched symbols first', async () => {
  const input = selection(30);
  const base = structuredClone(input);
  const cap = bytes(base) + 1_200;
  const now = Date.now();
  const collected = await collectLocalPine(input, {
    agentId, signal: new AbortController().signal,
    readPine: async ({ screeners }) => ({ screeners: screeners.map(({ name, symbols }) => ({
      name,
      columns: [{ id: 'f7', name: 'F7', timeframe: '5m' }],
      rows: symbols.map((symbol) => ({ symbol, indicators: { f7: {
        value: 1, status: 'ready', asOfMs: now, candleOpenTimeMs: now - now % 300_000,
      } } })),
    })) }),
  });
  attachLocalPine(input, collected, cap);

  assert.deepEqual(input.screeners, base.screeners);
  assert.deepEqual(input.watchlist, base.watchlist);
  assert.ok(bytes(input) <= cap);
  assert.equal(input.pine.status, 'partial');
  assert.equal(input.pine.screeners.length, 2);
  for (const scope of input.pine.screeners) {
    assert.equal(scope.rows[0].symbol, 'WATCHUSDT');
    assert.equal(scope.coverage.requested, 31);
    assert.ok(scope.coverage.returned < scope.coverage.requested);
    assert.equal(scope.coverage.complete, false);
  }
});

test('candidate limits are shared across scopes and do not silently look like complete Pine coverage', async () => {
  const input = selection(180, 8);
  const observed = [];
  const collected = await collectLocalPine(input, {
    agentId, signal: new AbortController().signal,
    readPine: async (request) => { observed.push(request); return undefined; },
  });
  assert.equal(observed.length, 1);
  assert.equal(observed[0].screeners.reduce((sum, { symbols }) => sum + symbols.length, 0), 1_000);
  assert.ok(observed[0].screeners.every(({ symbols }) => symbols[0] === 'WATCHUSDT' && symbols.length === 125));
  attachLocalPine(input, collected, 400 * 1024);
  assert.ok(input.pine.screeners.every(({ coverage }) =>
    coverage.eligible === 181 && coverage.requested === 125 && coverage.complete === false));
});

test('cancellation stops waiting for a stalled local Pine reader even if it ignores the signal', async () => {
  const controller = new AbortController();
  const result = await collectLocalPine(selection(1), {
    agentId, signal: controller.signal,
    readPine: async (_request, { signal }) => {
      controller.abort();
      assert.equal(signal.aborted, true);
      return new Promise(() => {});
    },
  });
  assert.equal(result.response, undefined);
});

test('a previously ready Pine result becomes stale when a new current candle opens', (t) => {
  const now = 1_767_225_600_200;
  t.mock.method(Date, 'now', () => now);
  const width = 300_000;
  const current = Math.floor(now / width) * width;
  const input = { watchlist: [], screeners: [{ name: 'F7 scope', rows: [{ symbol: 'BTCUSDT' }] }] };
  attachLocalPine(input, {
    screeners: [{ name: 'F7 scope', symbols: ['BTCUSDT'] }],
    response: { screeners: [{ name: 'F7 scope', columns: [{ id: 'f7', name: 'F7', timeframe: '5m' }],
      rows: [{ symbol: 'BTCUSDT', indicators: { f7: {
        status: 'ready', value: -1, asOfMs: current - 1, candleOpenTimeMs: current - width,
      } } }],
    }] },
  }, 400 * 1024);
  const cell = input.pine.screeners[0].rows[0].indicators[0];
  assert.equal(cell.status, 'stale');
  assert.equal(cell.value, undefined);
});

test('observation and trading projections include fresh 4h and daily Pine results', () => {
  const nowMs = 1_767_225_600_200;
  for (const [timeframe, width] of [['4h', 14_400_000], ['1d', 86_400_000]]) {
    const name = 'Balance';
    const input = { watchlist: [], screeners: [{ name, rows: [{ symbol: 'BTCUSDT' }] }] };
    attachLocalPine(input, {
      screeners: [{ name, symbols: ['BTCUSDT'] }],
      response: { screeners: [{ name, selectionComplete: true, columns: [{ id: 'balance', name, timeframe }],
        rows: [{ symbol: 'BTCUSDT', indicators: { balance: { status: 'ready', value: 0.6, asOfMs: nowMs,
          candleOpenTimeMs: nowMs - nowMs % width } } }],
      }] },
    }, 400 * 1024, { nowMs, strategySelection: true });
    assert.equal(input.pine.screeners[0].rows[0].indicators[0].value, 0.6, timeframe);
  }
});

test('saved Pine names up to 200 characters reach the model', (t) => {
  const now = 1_767_225_600_200;
  t.mock.method(Date, 'now', () => now);
  const name = 'И'.repeat(200);
  const input = { watchlist: [], screeners: [{ name: 'F7 scope', rows: [{ symbol: 'BTCUSDT' }] }] };
  attachLocalPine(input, {
    screeners: [{ name: 'F7 scope', symbols: ['BTCUSDT'] }],
    response: { screeners: [{ name: 'F7 scope', columns: [{ id: 'f7', name, timeframe: '5m' }],
      rows: [{ symbol: 'BTCUSDT', indicators: { f7: { status: 'ready', value: 1, asOfMs: now,
        candleOpenTimeMs: now - now % 300_000 } } }],
    }] },
  }, 400 * 1024);
  assert.equal(input.pine.screeners[0].columns[0].name, name);
  assert.equal(input.pine.screeners[0].rows[0].indicators[0].value, 1);
});

test('configured Pine with unavailable settings is different from a screener with no Pine binding', () => {
  const input = selection(1);
  const screeners = input.screeners.map(({ name }) => ({ name, symbols: ['WATCHUSDT'] }));
  attachLocalPine(input, { screeners, response: { screeners: [
    { ...screeners[0], columns: [], rows: [], complete: false, configured: true },
    { ...screeners[1], columns: [], rows: [], complete: false },
  ] } }, 400 * 1024);
  assert.equal(input.pine.status, 'unavailable');
  assert.deepEqual(input.pine.screeners.map(({ status }) => status), ['unavailable', 'not-configured']);
});
