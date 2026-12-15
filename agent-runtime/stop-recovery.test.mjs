import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireBybitAccountLock } from '../broker/bybit/account-lock.mjs';
import { openState } from './state.mjs';
import { recoverInterruptedStop } from './stop-recovery.mjs';

const cozyOrigin = 'https://cozy.example.test';
const agentId = randomUUID();
const operationId = randomUUID();
const commandVersion = 31;
const accountUid = '222222222222';
const env = {
  COZY_AGENT_ID: agentId, COZY_API_ORIGIN: cozyOrigin, COZY_MCP_TOKEN: 'cozy_agent_' + 't'.repeat(43),
  COZY_MCP_BYBIT_API_KEY: 'test-readonly-key', COZY_MCP_BYBIT_API_SECRET: 'test-readonly-secret',
};
const binding = {
  kind: 'block58', cozyOrigin, agentId, environment: 'testnet', positionMode: 'hedge',
  accountFingerprint: createHash('sha256').update('testnet:' + accountUid).digest('hex'),
};
const position = { symbol: 'ETHUSDT', positionIdx: 1, size: '0.5', side: 'Buy', markPrice: '2000' };
const workingOrder = { symbol: 'ETHUSDT', positionIdx: 2, orderStatus: 'Untriggered', orderId: 'order-1', orderLinkId: 'link-1' };
const expected = {
  positions: [{ symbol: 'ETHUSDT', positionIdx: 1, size: '0.5' }],
  orders: [{ symbol: 'ETHUSDT', orderId: 'order-1', orderLinkId: 'link-1', status: 'Untriggered' }],
};

async function fixture(t, { positions = () => [position], orders = () => [workingOrder],
  readOnly = 1, userIDInt64 = accountUid, bound = binding, stopStatus = 200 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cozy-stop-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await openState(directory, agentId);
  const { runId } = store;
  await store.saveStrategyBinding(bound);
  await store.close();
  const requests = [];
  const lockAccount = (identity) => acquireBybitAccountLock({ ...identity, directory: join(directory, 'accounts') });
  const fetchImpl = async (value, { method, headers, body }) => {
    const url = new URL(value);
    requests.push({ method, url, headers, body: body && JSON.parse(body) });
    if (url.origin === cozyOrigin) {
      assert.equal(url.pathname, `/api/agent/v1/agents/${agentId}/stop-recovery`);
      assert.equal(method, 'POST');
      assert.equal(headers.Authorization, 'Bearer ' + env.COZY_MCP_TOKEN);
      if (stopStatus !== 200) return Response.json({}, { status: stopStatus });
      if (!JSON.parse(body).operationId) return Response.json({ operationId, commandVersion, revision: 4, environment: 'testnet' });
      return Response.json({ operation: { id: operationId, type: 'stop', status: 'completed', result: JSON.parse(body).result } });
    }
    assert.equal(url.origin, 'https://api-testnet.bybit.com');
    assert.equal(method, 'GET');
    assert.equal(headers['X-BAPI-API-KEY'], env.COZY_MCP_BYBIT_API_KEY);
    assert.equal(headers.Authorization, undefined);
    if (url.pathname === '/v5/user/query-api') return Response.json({ retCode: 0, result: { readOnly, userIDInt64 } });
    const read = url.pathname === '/v5/position/list' ? positions : url.pathname === '/v5/order/realtime' ? orders : undefined;
    assert.ok(read);
    assert.equal(url.searchParams.get('settleCoin'), 'USDT');
    return Response.json({ retCode: 0, result: { category: 'linear', list: read(), nextPageCursor: '' } });
  };
  return { directory, runId, requests, fetchImpl, lockAccount,
    recover: () => recoverInterruptedStop({ ...env, COZY_RUNTIME_STATE_DIR: directory }, { fetchImpl, lockAccount }) };
}

test('reports verified open Bybit exposure for the original stopped run using only exchange GETs', async (t) => {
  const { recover, directory, runId, requests } = await fixture(t);
  const recovered = await recover();
  assert.deepEqual(recovered, { operationId, commandVersion, result: expected });
  assert.deepEqual(requests.filter(({ url }) => url.origin === cozyOrigin).map(({ body }) => body),
    [{ runId }, { runId, operationId, commandVersion, result: expected }]);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'stop.json'), 'utf8')), { version: commandVersion });
  const reopened = await openState(directory, agentId);
  await reopened.close();
});

test('keeps Stop unresolved when the key is writable or the UID belongs to another account', async (t) => {
  for (const options of [{ readOnly: 0 }, { userIDInt64: '333333333333' }]) {
    const { recover, requests } = await fixture(t, options);
    await assert.rejects(recover(), /matching read-only Bybit key/i);
    assert.deepEqual(requests.map(({ method, url }) => [method, url.pathname]),
      [['POST', `/api/agent/v1/agents/${agentId}/stop-recovery`], ['GET', '/v5/user/query-api']]);
  }
});

test('keeps Stop unresolved when exposure changes or the account census is incomplete', async (t) => {
  let reads = 0;
  for (const options of [
    { orders: () => ++reads === 1 ? [workingOrder] : [] },
    { positions: () => [{ ...position, positionIdx: 0 }] },
    { orders: () => Array.from({ length: 101 }, (_, index) => ({ ...workingOrder, orderId: `order-${index}` })) },
  ]) {
    const { recover, requests } = await fixture(t, options);
    await assert.rejects(recover(), /complete and stable Bybit census/i);
    assert.equal(requests.filter(({ url }) => url.origin === cozyOrigin).length, 1);
  }
});

test('does not open the Bybit account for a missing binding, a live local worker, or a stale Cozy Stop', async (t) => {
  for (const options of [{ bound: { ...binding, cozyOrigin: 'https://other.example.test' } }, { stopStatus: 409 }]) {
    const { recover, requests } = await fixture(t, options);
    await assert.rejects(recover());
    assert.ok(requests.every(({ url }) => url.origin === cozyOrigin));
  }
  const { recover, directory, requests } = await fixture(t);
  const oldWorker = await openState(directory, agentId);
  try {
    await assert.rejects(recover(), /local runtime state/i);
    assert.ok(requests.every(({ url }) => url.origin === cozyOrigin));
  } finally { await oldWorker.close(); }
});
