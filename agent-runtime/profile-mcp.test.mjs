import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCozyProfileServer } from './profile-mcp.mjs';

const origin = 'http://localhost:8080';
const token = `cozy_agent_${'p'.repeat(43)}`;
const agentId = 'c28af0d2-8cf4-4444-a6ed-3ce345016208';
const agent = { id: agentId, tradeAllowed: false, draft: { revision: 1, config: { name: 'Test' } }, active: null,
  command: {enabled: false, version: 1}, runtime: {connected: false, lastHeartbeatAt: null}, watchlist: [] };

async function connected(t, fetchImpl) {
  const server = createCozyProfileServer({ origin, token, fetchImpl });
  const client = new Client({ name: 'profile-test', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  await client.connect(left);
  return client;
}

const value = result => JSON.parse(result.content[0].text);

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
