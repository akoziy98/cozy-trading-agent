import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const script = fileURLToPath(new URL('./run-mcp.mjs', import.meta.url));
const env = {
  COZY_API_ORIGIN: 'https://cozy.example.test',
  COZY_AGENT_ID: '7ab85cb6-55d4-40a2-88a1-4809cdce3f95',
  COZY_MCP_TOKEN: 'x'.repeat(43),
};
const credentials = { COZY_MCP_BYBIT_API_KEY: 'test-key', COZY_MCP_BYBIT_API_SECRET: 'test-secret' };

// Keep the real stdio entry point, MCP and observer, but replace transport to
// Cozy and Bybit. Every unexpected request fails without opening a connection.
const fakeFetch = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (target, options) => {
    const url = new URL(target);
    if (url.href === '${env.COZY_API_ORIGIN}/api/agent/v1/agents/${env.COZY_AGENT_ID}/session-context') {
      if (new Headers(options.headers).get('authorization') !== 'Bearer ' + process.env.COZY_MCP_TOKEN) {
        throw new Error('Unexpected credential in the stdio fixture');
      }
      return Response.json({
        agentId: '${env.COZY_AGENT_ID}', revision: 1,
        config: { environment: 'mainnet', mode: 'observe' },
        market: { snapshotStatus: 'fresh', rows: [] },
      });
    }
    if (url.origin === 'https://api.bybit.com' &&
        ['/v5/position/list', '/v5/order/realtime'].includes(url.pathname)) {
      return Response.json({ retCode: 0, result: { category: 'linear', list: [], nextPageCursor: '' } });
    }
    throw new Error('Unexpected request in the stdio fixture');
  };
`)}`;

async function connect(t, overrides = {}) {
  const client = new Client({ name: 'local-mcp-fixture', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', fakeFetch, script], env: { ...env, ...overrides }, stderr: 'pipe',
  });
  t.after(() => client.close());
  await client.connect(transport, { timeout: 3_000 });
  return client;
}

test('reads Mainnet with a key pair and no explicit environment', async (t) => {
  const client = await connect(t, credentials);
  const result = await client.callTool({ name: 'cozy_bybit_account', arguments: {} });
  assert.notEqual(result.isError, true, result.content[0]?.text);
  assert.equal(result.structuredContent?.environment, 'mainnet');
  assert.equal(result.structuredContent?.ready, true);
});

test('does not expose the optional account tool without a key pair', async (t) => {
  const client = await connect(t);
  assert.equal((await client.listTools()).tools.some(({ name }) => name === 'cozy_bybit_account'), false);
});

test('one profile token starts account management without an agent ID or exchange credentials', async (t) => {
  const client = await connect(t, { COZY_AGENT_ID: '', COZY_MCP_TOKEN: `cozy_agent_${'p'.repeat(43)}` });
  const names = (await client.listTools()).tools.map(({ name }) => name);
  assert.ok(names.includes('cozy_list_agents'));
  assert.ok(names.includes('cozy_agent_command'));
  assert.ok(!names.includes('cozy_bybit_account'));
  assert.ok(!names.includes('cozy_record_observation'));
});

test('explicit observation mode uses the same profile credential for one selected agent', async (t) => {
  const client = await connect(t, { COZY_MCP_MODE: 'observation', COZY_MCP_TOKEN: `cozy_agent_${'p'.repeat(43)}` });
  const names = (await client.listTools()).tools.map(({ name }) => name);
  assert.ok(names.includes('cozy_agent_context'));
  assert.ok(names.includes('cozy_record_observation'));
  assert.ok(!names.includes('cozy_list_agents'));
  const result = await client.callTool({ name: 'cozy_agent_context', arguments: {} });
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent?.agentId, env.COZY_AGENT_ID);
});

test('refuses to start with a stale Testnet setting', () => {
  const result = spawnSync(process.execPath, ['--import', fakeFetch, script], {
    env: { ...env, ...credentials, COZY_MCP_BYBIT_ENVIRONMENT: 'testnet' },
    input: '', encoding: 'utf8', timeout: 3_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
});

test('refuses to start with only one credential', () => {
  const result = spawnSync(process.execPath, ['--import', fakeFetch, script], {
    env: { ...env, COZY_MCP_BYBIT_API_KEY: credentials.COZY_MCP_BYBIT_API_KEY },
    input: '', encoding: 'utf8', timeout: 3_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
});
