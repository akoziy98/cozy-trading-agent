import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTradeShadow } from './shadow.mjs';

const agentId = 'c0ffee00-1000-4000-8000-000000000001';
const token = 'cozy_agent_' + 't'.repeat(43);
const origin = 'http://localhost:8080';
const decision = { action: 'open', screener: 'Скринер', symbol: 'BTCUSDT' };
const config = { mode: 'trade', environment: 'mainnet', checkIntervalSeconds: 1,
  screenerConfigs: [{ name: 'Скринер', config: { filters: [] } }] };
function fixture(overrides = {}) {
  const paths = [], events = [];
  let closed = false, calls = 0;
  const options = { agentId, token, origin, durationMs: 30, startupMs: 500, tickFloorMs: 2, maxModelMs: 250,
    onStatus: (status) => events.push(status),
    core: { build: () => ({ input: { revision: 1, ticker: 'BTCUSDT' }, evidence: {} }) },
    validate: () => decision, recheck: (_decision, { row }) => row?.symbol === 'BTCUSDT',
    async fetchImpl(url, request) {
      const address = new URL(url);
      assert.equal(address.origin, origin);
      assert.equal(request.method, 'GET');
      assert.equal(new Headers(request.headers).get('authorization'), `Bearer ${token}`);
      assert.equal(request.redirect, 'error');
      paths.push(address.pathname.split('/').at(-1));
      assert(!address.pathname.includes('credentials'));
      if (address.pathname.endsWith(agentId)) return Response.json({ agent: { id: agentId, active: { revision: 1, config } } });
      assert(address.pathname.endsWith('/market-context'));
      return Response.json({ agentId, revision: 1, config, serverTime: new Date().toISOString(),
        nextRequestAt: new Date(Date.now() + 1_000).toISOString(), markets: [{ name: 'Скринер', market: { rows: [{ symbol: 'BTCUSDT' }] } }] });
    },
    createModel({ onUsage }) { return {
      async decide(input) {
        calls++;
        assert(!JSON.stringify(input).includes(token));
        onUsage({ threadId: 'fresh-thread', turnId: 'turn-one', tokenUsage: { total: { totalTokens: 25, inputTokens: 20,
          cachedInputTokens: 6, outputTokens: 5, reasoningOutputTokens: 1 } } });
        return decision;
      },
      get threadId() { return 'fresh-thread'; },
      async close() { closed = true; },
    }; }, ...overrides,
  };
  return { options, paths, events, didClose: () => closed, callCount: () => calls };
}

test('reads only Cozy, starts after a fresh sample, revalidates the symbol, and reports cumulative usage', async () => {
  const f = fixture();
  const report = await runTradeShadow(f.options);
  assert.deepEqual(f.paths, [agentId, 'market-context', 'market-context']);
  assert.equal(f.callCount(), 1);
  assert.equal(report.status, 'completed');
  assert.equal(report.orderWrites, 0);
  assert.equal(report.modelUsage.totalTokens, 25);
  assert.equal(report.tallies.rechecked, 1);
  assert.equal(report.tallies.eligibleOpenProposals, 1);
  assert.equal(report.threadId, 'fresh-thread');
  assert(f.events.some(({ event }) => event === 'first-model-result'));
  assert(f.didClose());
});

test('never opens a model turn when fresh evidence is unavailable and ends the bounded start', async () => {
  const f = fixture({ core: { build: () => ({ input: null }) }, startupMs: 35 });
  const report = await runTradeShadow(f.options);
  assert.equal(report.status, 'not-started');
  assert.equal(report.modelUsage.totalTokens, 0);
  assert.equal(f.callCount(), 0);
});

test('rejects a credential accidentally projected into the prompt before the model is constructed', async () => {
  const f = fixture({ core: { build: () => ({ input: { strategy: token } }) } });
  await assert.rejects(runTradeShadow(f.options), (error) => !error.message.includes(token) && /credential/i.test(error.message));
  assert.equal(f.callCount(), 0);
});
