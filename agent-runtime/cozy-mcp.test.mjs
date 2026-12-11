import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCozySessionServer } from './cozy-mcp.mjs';

const agentId = '7ab85cb6-55d4-40a2-88a1-4809cdce3f95';
const token = 'x'.repeat(43);
const options = { origin: 'http://localhost:8080', agentId, token };
const context = {
  agentId,
  revision: 1,
  config: { strategy: 'Wait for confirmation', environment: 'mainnet', mode: 'observe' },
  market: { snapshotStatus: 'fresh', rows: [{ symbol: 'BTCUSDT', metrics: { current_price: 100 } }] },
};

async function connect(t, overrides) {
  const server = createCozySessionServer({ ...options, ...overrides });
  const client = new Client({ name: 'session-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await client.connect(clientTransport);
  return client;
}

test('reads the paired agent context and keeps the bearer out of MCP responses', async (t) => {
  const requests = [];
  const client = await connect(t, {
    fetchImpl: async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json(context);
    },
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), ['cozy_agent_context', 'cozy_record_observation', 'cozy_closed_candles']);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[1].annotations.readOnlyHint, false);
  const result = await client.callTool({ name: 'cozy_agent_context', arguments: { symbol: 'BTCUSDT' } });
  assert.deepEqual(result.structuredContent, context);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(requests[0].url, `${options.origin}/api/agent/v1/agents/${agentId}/session-context?symbol=BTCUSDT`);
  assert.equal(requests[0].headers.get('authorization'), `Bearer ${token}`);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].redirect, 'error');
});

test('reads all named screeners and selects one by name with either a page or a symbol', async (t) => {
  const requests = [];
  const markets = [
    { name: 'Быстрый', market: context.market },
    { name: 'Risk & exit', market: { ...context.market, rows: [] } },
  ];
  const check = { ...context, config: { ...context.config, entryCriteria: 'Enter rule', exitCriteria: 'Exit rule',
    customParameters: [{ name: 'Minimum', value: 0, description: 'Risk floor' }],
    screenerConfigs: markets.map(({ name }) => ({ name, config: {} })),
  } };
  const client = await connect(t, {
    fetchImpl: async (target) => {
      const { searchParams } = new URL(target);
      requests.push(searchParams);
      const selected = searchParams.has('screener') ? [markets[1]] : markets;
      return Response.json({ ...check, markets: selected, market: selected[0].market });
    },
  });
  const read = (args = {}) => client.callTool({ name: 'cozy_agent_context', arguments: args });
  assert.match(client.getInstructions(), /Use every relevant named numeric parameter as described/);
  assert.match(client.getInstructions(), /cite its name and the source screener name/);
  assert.deepEqual((await read()).structuredContent, { ...check, markets });
  for (const selector of [{ offset: 20 }, { symbol: 'ETHUSDT' }]) {
    const outcome = await read({ screener: ' Risk & exit ', ...selector });
    assert.equal(outcome.isError, undefined);
    assert.deepEqual(outcome.structuredContent.markets, [markets[1]]);
    assert.deepEqual(Object.fromEntries(requests.at(-1)), { screener: 'Risk & exit',
      ...Object.fromEntries(Object.entries(selector).map(([key, value]) => [key, String(value)])),
    });
  }
  assert.equal((await read({ screener: 'Risk & exit', offset: 20, symbol: 'ETHUSDT' })).isError, true);
  assert.equal((await read({ screener: '   ' })).isError, true);
  assert.equal(requests.length, 3);
});

test('withholds the observation ticket during cooldown and for a trading revision', async (t) => {
  let mode = 'observe';
  let nextAt = '2029-01-01T00:00:00.000Z';
  const client = await connect(t, {
    fetchImpl: async () => Response.json({
      ...context, config: { ...context.config, mode }, sessionObservation: { enabled: true, nextAt },
    }),
  });
  const read = () => client.callTool({ name: 'cozy_agent_context', arguments: {} });
  assert.equal((await read()).structuredContent.observationTicket, undefined);
  mode = 'trade';
  nextAt = null;
  assert.equal((await read()).structuredContent.observationTicket, undefined);
});

test('rejects mixed selection or another agent and explains a revoked pairing', async (t) => {
  const requests = [];
  const client = await connect(t, {
    fetchImpl: async (url) => {
      requests.push(url);
      return new Response('internal response ' + token, { status: 401 });
    },
  });
  for (const args of [{ offset: 0, symbol: 'BTCUSDT' }, { agentId }, { symbol: '../BTCUSDT' }]) {
    const invalid = await client.callTool({ name: 'cozy_agent_context', arguments: args });
    assert.equal(invalid.isError, true);
  }
  assert.equal(requests.length, 0);
  const revoked = await client.callTool({ name: 'cozy_agent_context', arguments: { offset: 0 } });
  assert.equal(revoked.isError, true);
  assert.match(JSON.stringify(revoked), /access.*Cozy/i);
  assert.equal(JSON.stringify(revoked).includes(token), false);
  assert.equal(new URL(requests[0]).search, '?offset=0');
});

test('checks a valid Cozy grant and matching exchange before any local Bybit read', async (t) => {
  let mode = 'revoked';
  const snapshots = [];
  const client = await connect(t, {
    fetchImpl: async () => mode === 'revoked' ? new Response(null, { status: 401 }) : Response.json({
      ...context, config: { ...context.config, environment: mode },
    }),
    bybit: {
      environment: 'mainnet',
      snapshot: async ({ includeWallet }) => {
        snapshots.push(includeWallet);
        return { environment: 'mainnet', ready: true, positions: [], orders: [] };
      },
    },
  });
  const call = (args = {}) => client.callTool({ name: 'cozy_bybit_account', arguments: args });
  assert.equal((await call()).isError, true);
  mode = 'testnet';
  assert.equal((await call()).isError, true);
  assert.deepEqual(snapshots, []);
  mode = 'mainnet';
  assert.equal((await call()).structuredContent.ready, true);
  await call({ includeWallet: true });
  assert.deepEqual(snapshots, [false, true]);
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), [
    'cozy_agent_context', 'cozy_record_observation', 'cozy_closed_candles', 'cozy_bybit_account',
  ]);
});

function candleContext({ symbols = ['BTCUSDT'], tickerSearch = 'btc', min = 100, rows, watchlist = [], ...overrides } = {}) {
  const asOfMs = Date.now();
  const market = { ...context.market, asOfMs, rowMetricSources: { current_price: 'prices' },
    rows: rows ?? [{ symbol: 'BTCUSDT', metrics: { current_price: 100 }, sources: { prices: { status: 'fresh', asOfMs, ageMs: 0 } } }] };
  return { ...context, market, markets: [{ name: 'Risk & exit', market }], watchlist,
    config: { ...context.config, screenerConfigs: [{ name: 'Risk & exit', config: {
      symbols, tickerSearch, filters: [{ metric: 'current_price', min }],
    } }] }, ...overrides };
}

const candleArgs = { screener: 'Risk & exit', symbol: 'BTCUSDT', timeframe: '1m', limit: 1 };

function closedHistory(url) {
  const end = Number(url.searchParams.get('before'));
  const start = end - 60_000;
  return Response.json({ timeframe: '1m', start, end, candles: { BTCUSDT: [{ timestamp_open: start, event_time: end,
    is_closed: true, open_price: 100, high_price: 103, low_price: 98, close_price: 101, base_volume: 7, quote_volume: 710 }] } });
}

test('reads only closed candles for one symbol proven in the exact authenticated screener', async (t) => {
  const requests = [];
  const client = await connect(t, {
    fetchImpl: async (target, init) => {
      const request = new Request(target, init);
      const url = new URL(request.url);
      requests.push(request);
      if (url.pathname.endsWith('/session-context')) return Response.json(candleContext());
      return closedHistory(url);
    },
  });
  const candleTool = (await client.listTools()).tools.find(({ name }) => name === 'cozy_closed_candles');
  assert.equal(candleTool?.annotations.readOnlyHint, true);
  const read = (args) => client.callTool({ name: 'cozy_closed_candles', arguments: args });
  for (const bad of [{ url: 'https://other.invalid' }, { limit: 61 }, { timeframe: '2m' }, { symbol: '../BTCUSDT' }]) {
    assert.equal((await read({ ...candleArgs, ...bad })).isError, true);
  }
  assert.equal(requests.length, 0);
  const result = await read(candleArgs);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent?.status, 'ready');
  assert.equal(result.structuredContent?.candles[0]?.close, 101);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(requests.length, 2);
  const [scopeRequest, candleRequest] = requests;
  const scopeUrl = new URL(scopeRequest.url);
  assert.equal(scopeUrl.pathname, `/api/agent/v1/agents/${agentId}/session-context`);
  assert.deepEqual(Object.fromEntries(scopeUrl.searchParams), { screener: 'Risk & exit', symbol: 'BTCUSDT' });
  assert.equal(scopeRequest.headers.get('authorization'), `Bearer ${token}`);
  const candleUrl = new URL(candleRequest.url);
  assert.equal(candleUrl.origin, options.origin);
  assert.equal(candleUrl.pathname, '/api/candles/history');
  assert.equal(candleUrl.searchParams.get('symbol'), 'BTCUSDT');
  assert.equal(candleRequest.method, 'GET');
  assert.equal(candleRequest.headers.has('authorization'), false);
  assert.equal(candleRequest.credentials, 'omit');
  assert.equal(candleRequest.redirect, 'error');
});

test('a trading session can read candle history when its observation schedule is disabled', async (t) => {
  const session = candleContext({ nextRequestAt: null, sessionObservation: { enabled: false } });
  session.config.mode = 'trade';
  const client = await connect(t, {
    fetchImpl: async (target) => {
      const url = new URL(target);
      return url.pathname.endsWith('/session-context') ? Response.json(session) : closedHistory(url);
    },
  });
  const response = await client.callTool({ name: 'cozy_closed_candles', arguments: candleArgs });
  assert.equal(response.structuredContent?.status, 'ready');
});

test('never calls history when the scoped grant is revoked, paused, ambiguous or outside the saved selection', async (t) => {
  const requests = [];
  let paired;
  const client = await connect(t, {
    fetchImpl: async (target) => {
      const url = new URL(target);
      requests.push(url);
      if (url.pathname.endsWith('/session-context')) return paired();
      return closedHistory(url);
    },
  });
  const blocked = [
    () => new Response(null, { status: 401 }),
    () => Response.json(candleContext({ agentId: '4bf89119-d32a-43a8-8200-e534fedb6ac1' })),
    () => Response.json(candleContext({ nextRequestAt: null, sessionObservation: { enabled: false } })),
    () => Response.json(candleContext({ symbols: ['ETHUSDT'] })),
    () => Response.json(candleContext({ tickerSearch: 'eth' })),
    () => Response.json(candleContext({ min: 101 })),
    () => Response.json(candleContext({ rows: [] })),
    () => Response.json(candleContext({ rows: [{ symbol: 'ETHUSDT' }] })),
    () => Response.json(candleContext({ rows: [{ symbol: 'BTCUSDT' }, { symbol: 'BTCUSDT' }] })),
    () => Response.json(candleContext({ watchlist: [{ symbol: 'BTCUSDT' }], rows: [], nextRequestAt: null })),
  ];
  for (const reply of blocked) {
    paired = reply;
    assert.equal((await client.callTool({ name: 'cozy_closed_candles', arguments: candleArgs })).isError, true);
  }
  paired = () => Response.json(candleContext());
  assert.equal((await client.callTool({ name: 'cozy_closed_candles', arguments: { ...candleArgs, screener: 'risk & exit' } })).isError, true);
  assert.equal(requests.length, blocked.length + 1);
  assert.ok(requests.every(({ pathname }) => pathname.endsWith('/session-context')));

  paired = () => Response.json(candleContext({ rows: [], watchlist: [{ symbol: 'BTCUSDT' }] }));
  const watched = await client.callTool({ name: 'cozy_closed_candles', arguments: candleArgs });
  assert.equal(watched.structuredContent?.status, 'ready');
  assert.equal(requests.at(-1).pathname, '/api/candles/history');
});

test('refuses plaintext remote origins and unscoped credentials', () => {
  for (const invalid of [{ origin: 'http://example.test' }, { origin: 'https://user@example.test' }, { agentId: '../../' }, { token: 'short' }]) {
    assert.throws(() => createCozySessionServer({ ...options, ...invalid }), /Cozy/);
  }
});

test('a session receives an observation ticket only after a permitted context read and records through Cozy', async (t) => {
  const asOfMs = Date.now();
  const serverTime = new Date(asOfMs).toISOString();
  const nextRequestAt = new Date(asOfMs + 10_000).toISOString();
  let allowed = false;
  const requests = [];
  const client = await connect(t, {
    fetchImpl: async (url, init) => {
      const request = new Request(url, init);
      requests.push(request);
      if (request.method === 'POST') return Response.json({ recordedAt: serverTime, serverTime, nextRequestAt });
      return Response.json({
        ...context, market: { ...context.market, asOfMs },
        serverTime, nextRequestAt,
        ...(allowed && { sessionObservation: { enabled: true, nextAt: null } }),
      });
    },
  });
  const read = () => client.callTool({ name: 'cozy_agent_context', arguments: {} });
  assert.equal((await read()).structuredContent.observationTicket, undefined);
  const unbound = await client.callTool({ name: 'cozy_record_observation', arguments: { observationId: agentId, action: 'wait' } });
  assert.equal(unbound.isError, true);
  assert.equal(requests.length, 1);
  allowed = true;
  const { observationTicket, nextRequestAt: nextRead } = (await read()).structuredContent;
  assert.equal(nextRead, nextRequestAt);
  assert.equal(observationTicket.revision, context.revision);
  const recorded = await client.callTool({ name: 'cozy_record_observation', arguments: {
    observationId: observationTicket.id, action: 'wait', explanation: 'No confirmed condition',
  } });
  assert.equal(recorded.isError, undefined);
  assert.deepEqual(recorded.structuredContent, { recordedAt: serverTime, serverTime, nextRequestAt });
  assert.equal(requests[2].url, `${options.origin}/api/agent/v1/agents/${agentId}/session-observation`);
  assert.equal(requests[2].headers.get('authorization'), `Bearer ${token}`);
  assert.deepEqual(await requests[2].json(), {
    id: observationTicket.id, revision: context.revision, observedAt: new Date(asOfMs).toISOString(),
    action: 'wait', explanation: 'No confirmed condition',
  });
});
