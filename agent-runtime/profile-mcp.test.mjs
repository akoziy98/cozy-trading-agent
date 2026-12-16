import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCozySessionServer } from './cozy-mcp.mjs';
import { createCozyProfileServer } from './profile-mcp.mjs';

const origin = 'http://localhost:8080';
const token = `cozy_agent_${'p'.repeat(43)}`;
const agentId = 'c28af0d2-8cf4-4444-a6ed-3ce345016208';
const agent = { id: agentId, tradeAllowed: false, draft: { revision: 1, config: { name: 'Test' } }, active: null,
  command: {enabled: false, version: 1}, runtime: {connected: false, lastHeartbeatAt: null}, watchlist: [] };

function connected(t, fetchImpl, apiOrigin = origin) {
  return connectServer(t, createCozyProfileServer({ origin: apiOrigin, token, fetchImpl }));
}

async function connectServer(t, server) {
  const client = new Client({ name: 'profile-test', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  await client.connect(left);
  return client;
}

const value = result => JSON.parse(result.content[0].text);

const historyRange = { symbol: 'BTCUSDT', intervalMs: 60_000, startTimeMs: 60_000, endTimeMs: 180_000 };
const frequency = { ...historyRange, lookbackMs: 180_000 };
const liquidations = { ...historyRange, rollingPeriodMs: 300_000 };
const sample = { T: 120_000, n_peaks: 0, market_din: 0, time_delta_real: 784, n_buy: 4, n_sell: 0,
  vol_buy: 8, vol_sell: 0, delta_mp: -1 };
const frequencyResult = { ...frequency, expectedPoints: 3, missingPoints: 2, rows: [sample] };
const liquidationResult = { ...liquidations, expectedPoints: 3, missingPoints: 2, coverageStartMs: 11_000,
  rows: [{ T: 120_000, Q_buy: 14.2, Q_sell: 0 }] };

test('profile-only history tools read fixed market routes and preserve zeroes, coverage and gaps', async (t) => {
  const requests = [];
  const client = await connected(t, async (...args) => {
    requests.push(new Request(...args));
    return Response.json(requests.length === 1 ? frequencyResult : liquidationResult);
  });
  const { tools } = await client.listTools();
  const session = await connectServer(t, createCozySessionServer({ origin, token, agentId }));
  const { tools: sessionTools } = await session.listTools();
  for (const [name, path, args, expected] of [
    ['cozy_frequency_history', 'frequency', frequency, frequencyResult],
    ['cozy_liquidation_history', 'liquidations', liquidations, liquidationResult],
  ]) {
    const tool = tools.find(tool => tool.name === name);
    assert.equal(tool?.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(sessionTools.some(tool => tool.name === name), false);
    const outcome = await client.callTool({ name, arguments: args });
    assert.equal(outcome.isError, undefined);
    assert.deepEqual(value(outcome), expected);
    const request = requests.at(-1);
    assert.equal(request.method, 'GET');
    assert.equal(request.url, `${origin}/api/users/v1/agent-market/history/${path}?${new URLSearchParams(args)}`);
    assert.equal(request.headers.get('authorization'), `Bearer ${token}`);
    assert.equal(request.headers.has('cookie'), false);
    assert.equal(request.redirect, 'error');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.body, null);
  }
});

test('history rejects ambiguous or oversized queries before I/O and accepts exactly 200 points', async (t) => {
  const page = { ...frequency, startTimeMs: 0, endTimeMs: 199 * 60_000 };
  let calls = 0;
  const client = await connected(t, () => {
    calls++;
    return Response.json({ ...page, expectedPoints: 200, missingPoints: 200, rows: [] });
  });
  const name = 'cozy_frequency_history';
  for (const invalid of [{ symbol: 'ethusdt' }, { symbol: 'USDT' }, { symbol: 'A'.repeat(33) + 'USDT' },
    { symbol: 'BTCUSDT&x=1' }, { intervalMs: '60000' }, { intervalMs: 120_000 }, { lookbackMs: 9_000 },
    { startTimeMs: -1 }, { startTimeMs: 1.5 }, { endTimeMs: Number.MAX_SAFE_INTEGER + 1 },
    { endTimeMs: 1 }, { endTimeMs: 201 * 60_000 }, { rollingPeriodMs: 60_000 },
    { path: '/agents' }, { origin: 'https://other.example' }]) {
    assert.equal((await client.callTool({ name, arguments: { ...frequency, ...invalid } })).isError, true);
  }
  for (const invalid of [{ rollingPeriodMs: 10_000 }, { rollingPeriodMs: '60000' }, { lookbackMs: 60_000 }]) {
    assert.equal((await client.callTool({ name: 'cozy_liquidation_history',
      arguments: { ...liquidations, ...invalid } })).isError, true);
  }
  assert.equal(calls, 0);
  const result = await client.callTool({ name, arguments: page });
  assert.equal(result.isError, undefined);
  assert.equal(value(result).expectedPoints, 200);
  assert.equal(calls, 1);
});

test('history validates the requested series and point limit before returning upstream rows', async (t) => {
  let body;
  let calls = 0;
  const client = await connected(t, () => { calls++; return Response.json(body); });
  for (const invalid of [{ symbol: 'XRPUSDT' }, { lookbackMs: 30_000 }, { missingPoints: 0 },
    { rows: [{ ...sample, T: 120_001 }] }, { rows: [sample, sample], missingPoints: 1 },
    { rows: [{ ...sample, market_din: 1 }] }, { rows: [{ ...sample, T: 0 }] },
    { rows: Array(201).fill(sample) }, { rows: [{ ...sample, n_peaks: -1 }] }]) {
    body = { ...frequencyResult, ...invalid };
    const before = calls;
    const outcome = await client.callTool({ name: 'cozy_frequency_history', arguments: frequency });
    assert.equal(calls, before + 1);
    assert.equal(outcome.isError, true);
    assert.doesNotMatch(outcome.content[0].text, /n_peaks|XRPUSDT/);
  }
});

test('history counts only aligned timestamps and keeps absent liquidation coverage explicit', async (t) => {
  const args = { ...liquidations, startTimeMs: 60_001, endTimeMs: 179_999, rollingPeriodMs: 7 * 86_400_000 };
  const data = { ...args, coverageStartMs: null, expectedPoints: 1, missingPoints: 1, rows: [] };
  const client = await connected(t, () => Response.json(data));
  const outcome = await client.callTool({ name: 'cozy_liquidation_history', arguments: args });
  assert.deepEqual(value(outcome), data);
});

test('history uses the configured HTTPS profile and reports quota backoff without leaking upstream text', async (t) => {
  const profile = 'https://cozy.example';
  const requests = [];
  const fetchImpl = (...args) => {
    requests.push(new Request(...args));
    return Response.json({ error: { message: token } }, { status: 429, headers: { 'Retry-After': '9' } });
  };
  const client = await connected(t, fetchImpl, profile);
  const outcome = await client.callTool({ name: 'cozy_liquidation_history', arguments: liquidations });
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].url).origin, profile);
  assert.equal(outcome.isError, true);
  assert.equal(value(outcome).scope, 'market');
  assert.equal(value(outcome).code, 'rateLimited');
  assert.ok(Date.parse(value(outcome).retryAt) > Date.now() + 7_000);
  assert.equal(JSON.stringify(outcome).includes(token), false);
});

test('exposes typed quota errors without copying the upstream message or credential', async (t) => {
  const client = await connected(t, () => Response.json({
    error: { code: 'rateLimited', message: token, data: { scope: 'market', retryAt: 'bad-date' } },
  }, { status: 429, headers: { 'Retry-After': '8' } }));
  const result = await client.callTool({ name: 'cozy_list_agents', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(value(result).code, 'rateLimited');
  assert.equal(value(result).scope, 'market');
  assert.ok(Date.parse(value(result).retryAt) > Date.now() + 6_000);
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('one profile bearer lists algorithms without copying their full strategies or advertising human approvals', async (t) => {
  const requests = [];
  const client = await connected(t, async (...args) => {
    requests.push(new Request(...args));
    return Response.json({ agents: [agent], globalPause: { paused: false } });
  });
  const result = await client.callTool({ name: 'cozy_list_agents', arguments: {} });
  assert.equal(result.isError, undefined);
  assert.equal(value(result).agents[0].id, agentId);
  assert.equal(value(result).agents[0].tradeAllowed, false);
  assert.equal(value(result).agents[0].draft, undefined);
  assert.equal(requests[0].headers.get('authorization'), `Bearer ${token}`);
  assert.equal(requests[0].url, `${origin}/api/users/v1/agents`);
  assert.equal(requests[0].redirect, 'error');
  const {tools} = await client.listTools();
  assert.ok(!tools.some(({ name }) => /approval|issue_token|submit_order/.test(name)));
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('saves with If-Match, reports a rejected trading start, and never claims a queued command is trading', async (t) => {
  const requests = [];
  const client = await connected(t, async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    if (url.endsWith('/command') && requests.length === 2) return Response.json({}, {status: 409});
    return Response.json({ agent });
  });
  const call = (name, args) => client.callTool({ name, arguments: args });
  assert.equal((await call('cozy_save_agent_draft', { agentId, expectedRevision: 1, config: {name: 'Test'} })).isError, undefined);
  assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].headers.get('if-match'), '"1"');
  assert.equal((await call('cozy_agent_command', { agentId, action: 'enable', expectedRevision: 1 })).isError, true);
  assert.equal(value(await call('cozy_agent_command', { agentId, action: 'enable', expectedRevision: 1 })).execution, 'unconfirmed');
  const count = requests.length;
  assert.equal((await call('cozy_agent_command', { agentId, action: 'approve', expectedRevision: 1 })).isError, true);
  assert.equal((await call('cozy_save_agent_draft', { agentId, config: { name: 'Missing revision' } })).isError, true);
  assert.equal(requests.length, count);
});

test('rejects credentials in payloads and in upstream results and validates credential target', async (t) => {
  assert.throws(() => createCozyProfileServer({ origin: 'http://remote.example', token }));
  assert.throws(() => createCozyProfileServer({ origin, token: 'legacy' }));
  let requests = 0;
  const client = await connected(t, () => { requests++; return Response.json({ agent, token }); });
  const malformed = await client.callTool({ name: 'cozy_save_agent_draft', arguments: { config: { name: token } } });
  assert.equal(malformed.isError, true);
  assert.equal(requests, 0);
  const leaked = await client.callTool({ name: 'cozy_get_agent', arguments: {agentId} });
  assert.equal(leaked.isError, true);
  assert.equal(JSON.stringify(leaked).includes(token), false);
});

test('reads workspace layout and writes a requested widget patch with both current versions', async (t) => {
  const requests = [];
  const client = await connected(t, async (...args) => { requests.push(new Request(...args)); return Response.json({ workspaces: [] }); });
  const workspaceId = 'c28af0d2-8cf4-4444-a6ed-3ce345016208';
  const widgetId = 'dbcaf0d2-8cf4-4444-a6ed-3ce345016208';
  const updatedAt = '2026-12-03T10:01:00.000Z';
  const read = await client.callTool({ name: 'cozy_read_workspace_layouts', arguments: {} });
  assert.deepEqual(value(read), { workspaces: [] });
  const outcome = await client.callTool({ name: 'cozy_update_workspace_widget', arguments: { workspaceId, widgetId,
    expectedWidgetUpdatedAt: updatedAt, expectedWorkspaceUpdatedAt: updatedAt, position: { x: 25, y: 30 } } });
  assert.equal(outcome.isError, undefined);
  assert.equal(requests[1].method, 'PATCH');
  assert.equal(requests[1].url, `${origin}/api/users/v1/agents/profile-config/workspaces/${workspaceId}/widgets/${widgetId}`);
  assert.deepEqual(await requests[1].json(), { expectedWidgetUpdatedAt: updatedAt, expectedWorkspaceUpdatedAt: updatedAt,
    position: { x: 25, y: 30 } });
});

test('lists only Pine indicator settings for the requested workspace with the profile token', async (t) => {
  const workspaceId = 'c28af0d2-8cf4-4444-a6ed-3ce345016208';
  const otherWorkspaceId = 'dbcaf0d2-8cf4-4444-a6ed-3ce345016208';
  const indicator = {
    id: 'my-indicator', name: 'F7', revision: 0,
    inputs: { in_0: 0, in_1: false, in_2: 'close' },
    showOnChart: false, showInScreener: true, screenerTimeframe: '1d', screenerPlotIds: null,
  };
  const requests = [];
  const client = await connected(t, async (...args) => {
    requests.push(new Request(...args));
    return Response.json({ workspaceId, indicators: [{ ...indicator, source: 'private Pine code', extra: 'extra' }], extra: 'extra' });
  });
  const name = 'cozy_list_workspace_pine_indicators';
  const {tools} = await client.listTools();
  const {annotations} = tools.find(tool => tool.name === name);
  assert.equal(annotations.readOnlyHint, true);
  assert.equal(annotations.destructiveHint, false);
  assert.equal(annotations.idempotentHint, true);

  const invalid = await client.callTool({ name, arguments: { workspaceId: 'not-a-uuid' } });
  assert.equal(invalid.isError, true);
  assert.equal(requests.length, 0);

  const outcome = await client.callTool({ name, arguments: { workspaceId } });
  assert.equal(outcome.isError, undefined);
  assert.deepEqual(value(outcome), { workspaceId, indicators: [indicator] });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, `${origin}/api/users/v1/agents/profile-config/workspaces/${workspaceId}/pine-indicators`);
  assert.equal(requests[0].headers.get('authorization'), `Bearer ${token}`);
  assert.equal(requests[0].body, null);

  const mismatched = await client.callTool({ name, arguments: { workspaceId: otherWorkspaceId } });
  assert.equal(mismatched.isError, true);
  assert.equal(mismatched.content[0].text.includes(indicator.name), false);
});

test('reads named market slices with one profile token and does not duplicate the first slice', async (t) => {
  const context = { revision: 1, markets: [{ name: 'Selection', market: { rows: [] } }], market: { rows: [] } };
  const client = await connected(t, async (url) => {
    assert.equal(url, `${origin}/api/users/v1/agents/${agentId}/market-context?screener=Selection&limit=10`);
    return Response.json(context);
  });
  const outcome = await client.callTool({ name: 'cozy_agent_market_context', arguments: { agentId, screener: 'Selection', limit: 10 } });
  assert.deepEqual(value(outcome), { revision: 1, markets: context.markets });
});
