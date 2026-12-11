import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as adapters from './adapter.mjs';
const { createAdapter } = adapters;

const params = { agentId: 'c0ffee00-1000-4000-8000-000000000001', stateDirectory: '/private/cozy-state' };
function env(overrides) {
  return {
    COZY_DECISION_ADAPTER: '/private/strategy.mjs',
    COZY_BYBIT_ENVIRONMENT: 'testnet',
    COZY_BYBIT_API_KEY: 'test-key',
    COZY_BYBIT_API_SECRET: 'test-fixture-secret',
    COZY_BYBIT_ACCOUNT_UID: '456',
    COZY_BYBIT_POSITION_MODE: 'one-way',
    COZY_BYBIT_EXCLUSIVE_SUBACCOUNT: 'true',
    ...overrides,
  };
}

test('loads a separately configured decision module and verifies the broker before returning a runtime adapter', async () => {
  const events = [];
  const broker = { async verifyAccount() { events.push('verified'); }, async close() { events.push('closed'); } };
  const strategy = { decision: 'wait', async decide(input) { return { action: this.decision, purpose: input.purpose }; } };
  const adapter = await createAdapter(params, {
    env: env(),
    async loadStrategy(path, target) {
      events.push('strategy');
      assert.equal(path, '/private/strategy.mjs');
      assert.deepEqual(target, params);
      return strategy;
    },
    async makeBroker(options) {
      events.push('broker');
      assert.equal(options.accountUid, '456');
      assert.equal(options.exclusive, true);
      assert.equal(options.requireSubaccount, true);
      assert.equal(options.positionMode, 'oneWay');
      return broker;
    },
    async acquireAccountLock(binding) {
      assert.deepEqual(binding, { environment: 'testnet', accountUid: '456' });
      events.push('locked');
      return async () => { events.push('released'); };
    },
  });
  assert.deepEqual(events, ['strategy', 'broker', 'verified', 'locked']);
  assert.deepEqual(await adapter.decide({ purpose: 'live' }), { action: 'wait', purpose: 'live' });
  await Promise.all([adapter.broker.close(), adapter.broker.close()]);
  assert.deepEqual(events, ['strategy', 'broker', 'verified', 'locked', 'closed', 'released']);
});

test('rejects missing strategies and refuses to bind the runtime with an unverified Bybit account', async () => {
  await assert.rejects(createAdapter(params, {
    env: env({ COZY_DECISION_ADAPTER: './relative.mjs' }),
  }), /strategy/i);
  let closed = false;
  await assert.rejects(createAdapter(params, {
    env: env(),
    loadStrategy: async () => ({ decide() {} }),
    makeBroker: async () => ({
      async verifyAccount() { throw new Error('test verification unavailable'); },
      async close() { closed = true; },
    }),
  }), /verif/i);
  assert.equal(closed, true);
});

test('refuses a strategy that declares it only supports observation before even building the broker', async () => {
  await assert.rejects(createAdapter(params, {
    env: env(),
    loadStrategy: async () => ({ observationOnly: true, decide() {} }),
    makeBroker: async () => assert.fail('Observation-only strategy must not read the trading account'),
  }), /observation-only/i);
});

test('manages the entire linked Bybit account without local keys, UID or manual account mode', async () => {
  const connection = { environment: 'mainnet', apiKey: 'fixture-key', apiSecret: 'fixture-secret', connectionId: 'connection-test-id' };
  const client = { getKeyInfo: async () => ({ userID: 456, isMaster: true }) };
  const events = [];
  const broker = { async verifyAccount() { events.push('verified'); }, async close() { events.push('closed'); } };
  const actual = await adapters.createCozyBybitBroker({ ...params, connection }, {
    makeClient(options) {
      assert.equal(options.apiKey, connection.apiKey);
      assert.equal(options.apiSecret, connection.apiSecret);
      return client;
    },
    async makeBroker(options) {
      assert.equal(options.client, client);
      assert.equal(options.accountUid, '456');
      assert.equal(options.positionMode, undefined);
      assert.equal(options.exclusive, true);
      assert.equal('shared' in options, false);
      assert.notEqual(options.requireSubaccount, true);
      assert.equal('apiSecret' in options, false);
      return broker;
    },
    async acquireAccountLock(binding) {
      assert.deepEqual(binding, { environment: 'mainnet', accountUid: '456' });
      events.push('locked');
      return async () => { events.push('released'); };
    },
  });
  assert.deepEqual(events, ['verified', 'locked']);
  await actual.close();
  assert.deepEqual(events, ['verified', 'locked', 'closed', 'released']);
});

test('a read-only connection check does not claim the account for trading', async () => {
  const connection = { environment: 'mainnet', connectionId: 'connection-test-id' };
  const broker = { async verifyAccount() {} };
  const actual = await adapters.createCozyBybitBroker({ ...params, connection, connectionCheck: true }, {
    makeClient: () => ({ getKeyInfo: async () => ({ userID: 456 }) }),
    makeBroker: async () => broker,
    acquireAccountLock: async () => assert.fail('Read-only checks must not acquire an account lock'),
  });
  assert.equal(actual, broker);
});

test('trader lock contention closes the unstarted broker and preserves a specific diagnostic', async () => {
  const connection = { environment: 'mainnet', connectionId: 'connection-test-id' };
  let closed = false;
  const conflict = Object.assign(new Error('Bybit account already in use'), { code: 'accountInUse' });
  await assert.rejects(adapters.createCozyBybitBroker({ ...params, connection }, {
    makeClient: () => ({ getKeyInfo: async () => ({ userID: 456 }) }),
    makeBroker: async () => ({ async verifyAccount() {}, async close() { closed = true; } }),
    acquireAccountLock: async () => { throw conflict; },
  }), { code: 'accountInUse' });
  assert.equal(closed, true);
});
