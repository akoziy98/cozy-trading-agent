import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareRuntimeLaunch, readRuntimeArguments } from './runtime-launch.mjs';

const origin = 'http://localhost:8080';
const agentId = 'c288b0f3-e6c9-495f-b1da-9cd45b67112e';
const runId = 'c813d999-2abd-420a-b482-2f8bd8c00204';
const accountToken = `cozy_agent_${'p'.repeat(43)}`;
const scopedToken = 'q'.repeat(43);
const bybit = { environment: 'mainnet', apiKey: 'fixture-api-key', apiSecret: 'fixture-api-secret', connectionId: 'n'.repeat(16), origin: 'https://api.bybit.com' };
const root = `${origin}/api/agent/v1/agents`;
const acknowledgement = { commandVersion: 3, globalPauseVersion: 2, revision: 1 };
const strategyPlanPath = '/private/strategy plans/agent.json';
const bundledFile = (name) => fileURLToPath(new URL(`../broker/bybit/${name}`, import.meta.url));

test('maintenance commands require the exact standalone recovery or prepared disable form', () => {
  assert.deepEqual(readRuntimeArguments(['--recover-stop']), { recoverStop: true });
  assert.deepEqual(readRuntimeArguments(['--disable-strategy-state', '--strategy-plan', strategyPlanPath]), {
    connectionCheck: false, dynamicsRules: false, minutes: undefined, strategyPlanPath, disableStrategyState: true,
  });
  assert.throws(() => readRuntimeArguments(['--disable-strategy-state']));
  assert.throws(() => readRuntimeArguments(['--recover-stop', '--entry-minutes', '2']));
});

function fixture({ mode = 'observe', broker, approval = true, claimStatus = 200, command = { enabled: true, stopped: false, version: 3 },
  environment = 'mainnet', observationOnly = false, lease = true, leaseOnRetry = false, credentials = bybit,
  credentialStatus = 200, restarting = false, extraAgent, defaults = false,
  risk = { maxLossUsdt: 2, maxHoldSeconds: 30 }, connectionCheck = false, executionSettings, customIndicators } = {}) {
  const env = {
    COZY_API_ORIGIN: origin, COZY_AGENT_ID: agentId, COZY_MCP_TOKEN: accountToken,
    COZY_RUNTIME_ADAPTER: '/private/mock-adapter.mjs', COZY_RUNTIME_STATE_DIR: '/private/mock-state',
  };
  if (defaults) {
    delete env.COZY_AGENT_ID;
    delete env.COZY_RUNTIME_ADAPTER;
    delete env.COZY_RUNTIME_STATE_DIR;
  }
  let closed = 0;
  let stateOpened = false;
  let credentialCheckStatus = 200;
  let checks = 0;
  let confirmConnection;
  const calls = [];
  const store = { runId, async close() { closed++; } };
  const journal = [];
  const adapter = { decide() { assert.fail('Startup must not run a strategy'); },
    ...(observationOnly && { observationOnly: true }) };
  const globalPause = { version: 2, paused: false };
  const agent = { id: agentId, active: { revision: 1, config: { mode, environment, limits: risk, customIndicators } }, command, tradeAllowed: approval,
    globalPause, ...(restarting && { runtime: { runId } }) };
  const endpoint = `${root}/${agentId}`;
  const expectsPlan = defaults && mode === 'trade' && !connectionCheck;
  const strategyPreparation = { revision: 1 };
  return { env, adapter, calls, journal, strategyPreparation, get checks() { return checks; }, get closed() { return closed; },
    checkConnection: () => confirmConnection(),
    setCredentialCheckStatus(status) { credentialCheckStatus = status; }, inputs: { connectionCheck,
    ...(expectsPlan && { strategyPlanPath }),
    async loadPreparation(path, target) {
      assert.equal(expectsPlan, true);
      assert.equal(path, strategyPlanPath);
      assert.equal(stateOpened, false);
      assert.deepEqual(calls.map(({ method }) => method), ['GET']);
      assert.deepEqual(target, JSON.parse(JSON.stringify({ agentId, revision: 1, config: agent.active.config })));
      return strategyPreparation;
    },
    async openStore(stateDirectory, id) {
      assert.equal(id, agentId);
      assert.equal(stateDirectory, defaults ? join(homedir(), '.config/cozy/runtimes', agentId) : '/private/mock-state');
      stateOpened = true;
      return store;
    },
    async loadAdapter(file, config) {
      if (connectionCheck || (defaults && mode !== 'trade')) assert.equal(file, bundledFile('examples/wait.mjs'));
      else if (defaults) assert.equal(file, fileURLToPath(new URL('./decisions/live-adapter.mjs', import.meta.url)));
      else assert.equal(file, '/private/mock-adapter.mjs');
      assert.deepEqual(config, { agentId, stateDirectory: defaults ? join(homedir(), '.config/cozy/runtimes', agentId) : '/private/mock-state' });
      assert(!Object.values(env).includes(accountToken), 'Account token must not be visible to local adapter code');
      journal.push('adapter-preflight');
      return adapter;
    },
    async loadBroker(file, { confirmConnection: check, ...config }) {
      assert.equal(file, bundledFile('adapter.mjs'));
      assert.deepEqual(config, { agentId, stateDirectory: defaults ? join(homedir(), '.config/cozy/runtimes', agentId) : '/private/mock-state',
        connection: bybit, ...(connectionCheck && { connectionCheck: true }) });
      assert.equal(typeof check, 'function');
      confirmConnection = check;
      assert(!Object.values(env).includes(bybit.apiKey));
      assert(!Object.values(env).includes(bybit.apiSecret));
      journal.push('broker');
      return broker;
    },
    async sleep() { journal.push('lease-wait'); },
    async fetchImpl(url, options) {
      const scoped = url.endsWith('/heartbeat') || url.endsWith('/bybit-credentials');
      assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${scoped ? scopedToken : accountToken}`);
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      const body = options.body && JSON.parse(options.body);
      calls.push({ method: options.method, url, body });
      if (url === root && options.method === 'GET') return Response.json({ agents: extraAgent ? [agent, extraAgent] : [agent], globalPause });
      if (url === endpoint && options.method === 'GET') return Response.json({ agent });
      if (url === `${endpoint}/worker-access` && options.method === 'POST') {
        assert.deepEqual(journal, ['adapter-preflight']);
        if (claimStatus === 200) return Response.json({ token: scopedToken, agent });
        return Response.json({ error: `do not relay ${accountToken}` }, { status: claimStatus });
      }
      if (url === `${endpoint}/heartbeat` && options.method === 'POST') {
        assert.deepEqual(body, { runId, acknowledgement,
          ...((defaults || connectionCheck) && customIndicators?.length && { strategyPine: true }) });
        return Response.json({ command, globalPause, acknowledgement, revision: 1, serverTime: '2026-12-03T08:00:00Z',
          executionSettings,
          lease: lease || (leaseOnRetry && journal.includes('lease-wait')) ? { expiresAt: '2026-12-03T08:00:15Z', durationMs: 15000 } : null });
      }
      if (url === `${endpoint}/bybit-credentials` && options.method === 'POST') {
        if (body?.connectionId === bybit.connectionId) {
          checks++;
          return Response.json({ environment: bybit.environment, connectionId: bybit.connectionId }, { status: credentialCheckStatus });
        }
        assert.deepEqual(body, { runId });
        return Response.json(credentials, { status: credentialStatus });
      }
      assert.fail('Unexpected launch request');
    },
  } };
}

function dynamicsFixture(options = {}) {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, resolveScope() {} };
  const f = fixture({ mode: 'trade', defaults: true, broker, ...options });
  const prepared = [];
  const decisionOptions = { onCompileAttempt() {}, onCompileUsage() {} };
  f.env.COZY_CODEX_THREAD_ID = 'previous-session';
  delete f.inputs.strategyPlanPath;
  f.inputs.dynamicsRules = true;
  f.inputs.decisionOptions = decisionOptions;
  f.inputs.loadAdapter = () => assert.fail('Rules mode must never fall back to the default adapter');
  const adapter = { liveDecisions: true, fullScreener: true, accountRuleExits: true,
    decide() { assert.fail('Startup must not evaluate an account'); }, revalidateDecision() {}, revalidateAccountExit() {},
    async prepare(input) {
      assert.deepEqual(f.calls.map(({ method }) => method), ['GET']);
      assert.equal(input.revision, 1);
      assert.equal(input.config.mode, 'trade');
      assert(input.signal instanceof AbortSignal);
      assert.equal(input.onModelStart, decisionOptions.onCompileAttempt);
      assert.equal(input.onUsage, decisionOptions.onCompileUsage);
      prepared.push(input);
    },
  };
  f.inputs.loadDynamicsAdapter = (session) => {
    assert.deepEqual(session, { agentId, stateDirectory: join(homedir(), '.config/cozy/runtimes', agentId), apiOrigin: origin });
    assert.equal(f.env.COZY_MCP_TOKEN, undefined);
    assert.equal(f.env.COZY_CODEX_THREAD_ID, undefined);
    f.journal.push('adapter-preflight');
    return adapter;
  };
  return { ...f, adapter, broker, prepared, get closed() { return f.closed; } };
}

test('Dynamics rules and timed entries can be selected in either argument order', () => {
  assert.deepEqual(readRuntimeArguments(['--dynamics-rules', '--entry-minutes', '30']), {
    dynamicsRules: true, connectionCheck: false, minutes: 30,
  });
  assert.deepEqual(readRuntimeArguments(['--entry-minutes', '30', '--dynamics-rules']), {
    dynamicsRules: true, connectionCheck: false, minutes: 30,
  });
  assert.throws(() => readRuntimeArguments(['--dynamics-rules', '--check-connection']), /--dynamics-rules/);
  assert.throws(() => readRuntimeArguments(['--dynamics-rules', '--dynamics-rules']), /--dynamics-rules/);
  assert.throws(() => readRuntimeArguments(['--dynamics-rules', '--entry-minutes', '0']), /--entry-minutes/);
  assert.deepEqual(readRuntimeArguments(['--require-flat', '--dynamics-rules', '--entry-minutes', '60']), {
    dynamicsRules: true, connectionCheck: false, minutes: 60, requireFlat: true,
  });
  assert.throws(() => readRuntimeArguments(['--require-flat', '--entry-minutes', '60']), /--require-flat/);
});

test('accepts one absolute strategy plan path with or without a time limit', () => {
  const flags = ['--strategy-plan', strategyPlanPath];
  const expected = { dynamicsRules: false, connectionCheck: false, minutes: undefined, strategyPlanPath };
  assert.deepEqual(readRuntimeArguments(flags), expected);
  assert.deepEqual(readRuntimeArguments([...flags, '--entry-minutes', '30']), { ...expected, minutes: 30 });
  assert.deepEqual(readRuntimeArguments(['--entry-minutes', '30', ...flags]), { ...expected, minutes: 30 });
});

test('rejects invalid plan paths and plan flags in incompatible launch modes', () => {
  for (const flags of [
    ['--strategy-plan'],
    ['--strategy-plan', 'relative.json'],
    ['--strategy-plan', strategyPlanPath, '--strategy-plan', strategyPlanPath],
    ['--strategy-plan', strategyPlanPath, '--check-connection'],
    ['--dynamics-rules', '--strategy-plan', strategyPlanPath],
  ]) assert.throws(() => readRuntimeArguments(flags), /--strategy-plan/);
});

test('flat Dynamics start uses a verified Bybit snapshot and releases state if the account is not flat', async (t) => {
  for (const [name, account, expected] of [
    ['flat', { ready: true, positions: [], orders: [] }],
    ['open position', { ready: true, positions: [{}], orders: [] }, /1 open positions/],
    ['working order', { ready: true, positions: [], orders: [{}] }, /1 active orders/],
    ['unavailable', { ready: false, positions: [], orders: [] }, /Could not confirm a flat Bybit account/],
  ]) await t.test(name, async () => {
    const f = dynamicsFixture();
    f.inputs.requireFlat = true;
    let brokerClosed = false, checks = 0;
    f.broker.snapshot = ({ config }) => {
      assert.equal(config.environment, 'mainnet');
      checks++;
      return { environment: 'mainnet', ...account };
    };
    f.broker.close = async () => { brokerClosed = true; };
    if (expected) {
      await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), expected);
      assert.equal(f.closed, 1);
      assert.equal(brokerClosed, true);
    } else assert.equal((await prepareRuntimeLaunch(f.env, f.inputs)).flatStartVerified, true);
    assert.equal(checks, 1);
  });
});

test('Dynamics rules compile the exact approved revision before worker access, credentials or timing', async () => {
  const f = dynamicsFixture();
  const result = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(f.prepared.length, 1);
  assert.equal(result.dynamicsRules, true);
  assert.equal(result.dynamicsRuleRevision, 1);
  assert.equal(result.adapter.liveDecisions, true);
  assert.equal(result.adapter.fullScreener, true);
  assert.equal(result.adapter.accountRuleExits, true);
  assert.equal(result.adapter.enforceRisk, true);
  assert.equal(result.adapter.broker, f.broker);
  assert.equal(typeof result.adapter.revalidateDecision, 'function');
  assert.equal(typeof result.adapter.revalidateAccountExit, 'function');
  assert.deepEqual(f.calls.map(({ url }) => url.split('/').at(-1)), ['agents', 'worker-access', 'heartbeat', 'bybit-credentials']);
});

test('Dynamics rules compiler failure releases local state before worker access', async () => {
  const f = dynamicsFixture();
  let closedAdapter = false;
  f.adapter.prepare = async () => { throw new Error('confidential fixture text'); };
  f.adapter.close = async () => { closedAdapter = true; };
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), (error) => {
    assert.match(error.message, /could not prepare Dynamics rules/i);
    assert.doesNotMatch(error.message, /confidential fixture text/);
    return true;
  });
  assert.equal(f.calls.length, 1);
  assert.equal(f.closed, 1);
  assert(closedAdapter);
});

test('Dynamics rules reject a changed configuration in the worker claim before requesting a lease', async () => {
  const f = dynamicsFixture();
  const fetchImpl = f.inputs.fetchImpl;
  f.inputs.fetchImpl = async (url, options) => {
    const response = await fetchImpl(url, options);
    if (!url.endsWith('/worker-access')) return response;
    const claim = await response.json();
    claim.agent.active.config.strategy = 'different rules';
    return Response.json(claim);
  };
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /invalid runtime launch response/i);
  assert.equal(f.prepared.length, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(f.closed, 1);
});

test('Dynamics rules require approved Mainnet trading with no Pine attachments', async () => {
  const variants = [
    [{ mode: 'observe' }, /enabled Mainnet trading/i],
    [{ approval: false }, /approval/i],
    [{ environment: 'testnet' }, /Mainnet/i],
    [{ customIndicators: [{}] }, /without Pine/i],
    [{ connectionCheck: true }, /connection check/i],
  ];
  for (const [options, expected] of variants) {
    const f = dynamicsFixture(options);
    await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), expected);
    assert.equal(f.prepared.length, 0);
    assert(f.calls.length <= 1);
  }
});

test('one account token claims only the selected prepared command and hands the scoped token to the runtime', async () => {
  const f = fixture();
  const runtime = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(runtime.token, scopedToken);
  assert.equal(runtime.agentId, agentId);
  assert.equal(runtime.adapter, f.adapter);
  assert.equal(runtime.store.runId, runId);
  assert.deepEqual(f.calls, [
    { method: 'GET', url: `${origin}/api/agent/v1/agents/${agentId}`, body: undefined },
    { method: 'POST', url: `${origin}/api/agent/v1/agents/${agentId}/worker-access`,
      body: { runId, expectedCommandVersion: 3 } },
  ]);
});

test('trade launch refuses a declared observation-only adapter before claiming access', async () => {
  const f = fixture({ mode: 'trade', observationOnly: true });
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /observation.only/i);
  assert.deepEqual(f.calls.map(({ method }) => method), ['GET']);
  assert.equal(f.closed, 1);
});

test('trade preflight requires owner approval and does not touch the broker or the exchange', async () => {
  const broker = { environment: 'mainnet', snapshot() { assert.fail('Should not read an exchange account'); },
    submit() { assert.fail('Should not place an order'); } };
  const blocked = fixture({ mode: 'trade', broker, approval: false });
  await assert.rejects(prepareRuntimeLaunch(blocked.env, blocked.inputs), /owner trading approval/);
  assert.deepEqual(blocked.calls.map(({ method }) => method), ['GET']);
});

test('a prepared built-in launch uses the profile token to discover the agent and supply credentials in memory', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {} };
  const f = fixture({ mode: 'trade', broker, defaults: true });
  const runtime = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(runtime.token, scopedToken);
  assert.equal(runtime.agentId, agentId);
  assert.equal(runtime.adapter.broker.environment, 'mainnet');
  assert.equal(runtime.adapter.enforceRisk, true);
  assert.deepEqual(f.journal, ['adapter-preflight', 'broker']);
  assert.deepEqual(f.calls.map(({ url }) => url), [root, `${root}/${agentId}/worker-access`, `${root}/${agentId}/heartbeat`, `${root}/${agentId}/bybit-credentials`]);
  assert(!JSON.stringify(runtime).includes(bybit.apiSecret));
});

test('built-in trading rejects a missing, invalid or mismatched plan before opening runtime state', async (t) => {
  for (const [name, path, loadPreparation, expected] of [
    ['missing', undefined, () => assert.fail('Unexpected plan read'), /--strategy-plan.*revision 1/i],
    ['relative', 'plan.json', () => assert.fail('Unexpected plan read'), /absolute.*--strategy-plan|--strategy-plan.*absolute/i],
    ['missing verification result', strategyPlanPath, async () => undefined, /does not match.*revision 1/i],
    ['mismatched', strategyPlanPath, async () => { throw new Error('confidential fixture text'); }, /does not match.*revision 1/i],
  ]) await t.test(name, async () => {
    const f = fixture({ mode: 'trade', defaults: true });
    Object.assign(f.inputs, {
      strategyPlanPath: path, loadPreparation,
      openStore: () => assert.fail('Unprepared trading must not open state'),
      loadAdapter: () => assert.fail('Unprepared trading must not load an adapter'),
    });
    await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), (error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /confidential fixture text/);
      return true;
    });
    assert.deepEqual(f.calls.map(({ method }) => method), ['GET']);
  });
});

test('a prepared launch refuses changed strategy settings in the claim before requesting a lease', async () => {
  const f = fixture({ mode: 'trade', defaults: true });
  const fetchImpl = f.inputs.fetchImpl;
  f.inputs.fetchImpl = async (url, options) => {
    const response = await fetchImpl(url, options);
    if (!url.endsWith('/worker-access')) return response;
    const claim = await response.json();
    claim.agent.active.config.strategy = 'different rules';
    return Response.json(claim);
  };
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /strategy configuration changed/i);
  assert.deepEqual(f.calls.map(({ method }) => method), ['GET', 'POST']);
  assert.equal(f.closed, 1);
});

test('built-in trading provisions its Pine reader with the scoped worker token', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {} };
  const f = fixture({ mode: 'trade', broker, defaults: true,
    customIndicators: [{ workspaceId: 'c288b0f3-e6c9-495f-b1da-9cd45b67122e', indicatorId: 'f7' }] });
  const regularLoad = f.inputs.loadAdapter;
  const saved = { screeners: [] };
  let reader;
  let closed = false;
  f.inputs.loadAdapter = async (file, config, options) => {
    reader = options.readStrategyPine;
    assert.equal(options.strategyPreparation, f.strategyPreparation);
    return regularLoad(file, config);
  };
  f.inputs.openStrategyPine = ({ origin: base, token, agentId: id }) => {
    assert.deepEqual([base, token, id], [origin, scopedToken, agentId]);
    return Object.assign(async () => saved, { isCurrent: (result) => result === saved, close() { closed = true; } });
  };
  const launched = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(launched.adapter.strategyPine, true);
  assert.equal(await reader({}), saved);
  assert.equal(reader.isCurrent(saved), true);
  await reader.close();
  assert.equal(closed, true);
});

test('a trade launch applies owner execution settings from the authorized startup heartbeat', async () => {
  const executionSettings = { accountSnapshotMaxAgeMs: 6000, orderbookMaxAgeMs: 2000, marketSlippageBps: 50 };
  const updates = [];
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, setExecutionSettings: (value) => updates.push(value) };
  const f = fixture({ mode: 'trade', broker, defaults: true, executionSettings });
  await prepareRuntimeLaunch(f.env, f.inputs);
  assert.deepEqual(updates, [executionSettings]);
});

test('refuses real launch before a worker claim when the saved risk limits are incomplete', async () => {
  for (const risk of [{}, { maxLossUsdt: 2 }, { maxLossUsdt: 'disabled', maxHoldSeconds: null }]) {
    const f = fixture({ mode: 'trade', defaults: true, risk });
    await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /maximum position loss.*holding time/i);
    assert.deepEqual(f.calls.map(({ method }) => method), ['GET']);
    assert.deepEqual(f.journal, []);
  }
});

test('accepts explicit disabled risk limits during the full trading handshake', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {} };
  for (const risk of [
    { maxLossUsdt: 'disabled', maxHoldSeconds: 2_592_000 },
    { maxLossUsdt: 2, maxHoldSeconds: 'unlimited' },
    { maxLossUsdt: 'disabled', maxHoldSeconds: 'unlimited' },
  ]) {
    const f = fixture({ mode: 'trade', broker, defaults: true, risk });
    const launch = await prepareRuntimeLaunch(f.env, f.inputs);
    assert.equal(launch.adapter.enforceRisk, true);
    assert.deepEqual(f.calls.map(({ url }) => url.split('/').at(-1)), ['agents', 'worker-access', 'heartbeat', 'bybit-credentials']);
  }
});

test('exposes bundled decision-time validation on the broker-backed runtime adapter', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, resolveScope() {} };
  const f = fixture({ mode: 'trade', broker, defaults: true });
  Object.assign(f.adapter, { liveDecisions: true, revalidateDecision(proposal) {
    assert.equal(this, f.adapter);
    return proposal === 'test-decision';
  } });
  const runtime = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(runtime.adapter.revalidateDecision('test-decision'), true);
  assert.equal(runtime.adapter.revalidateEntry, undefined);
  assert.equal(runtime.adapter.accountRuleExits, undefined);
  assert.equal(runtime.adapter.fullScreener, undefined);
});

test('bundled live adapter can opt into account-rule exits without a full screener', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, resolveScope() {} };
  const f = fixture({ mode: 'trade', broker, defaults: true });
  Object.assign(f.adapter, { liveDecisions: true, accountRuleExits: true, revalidateDecision: () => true,
    revalidateAccountExit(proposal, input) {
      assert.equal(this, f.adapter);
      return proposal === 'test-decision' && input === 'test-position';
    } });
  const { adapter } = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(adapter.accountRuleExits, true);
  assert.equal(adapter.revalidateAccountExit('test-decision', 'test-position'), true);
  assert.equal(adapter.fullScreener, undefined);
});

test('bundled live adapter account-rule exits require explicit validation', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, resolveScope() {} };
  const f = fixture({ mode: 'trade', broker, defaults: true });
  Object.assign(f.adapter, { liveDecisions: true, accountRuleExits: true, revalidateDecision: () => true });
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /account-rule exit validation/i);
  assert.equal(f.closed, 1);
});

test('a standalone live adapter needs decision-time evidence validation, not a screener recheck', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, resolveScope() {} };
  const f = fixture({ mode: 'trade', broker, defaults: true });
  Object.assign(f.adapter, { liveDecisions: true, revalidateEntry() { return true; } });
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /decision evidence/i);
});

test('explicit connection check keeps exchange methods and model out of the runnable adapter', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, cancelEntry() {}, close() {} };
  const f = fixture({ mode: 'trade', broker, defaults: true, risk: {}, connectionCheck: true });
  const launch = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(launch.connectionCheck, true);
  assert.equal(launch.adapter.broker.submit, undefined);
  assert.equal(launch.adapter.broker.cancelEntry, undefined);
  assert.notEqual(launch.adapter.enforceRisk, true);
});

test('launch reports an existing trader using the Bybit account', async () => {
  const f = fixture({ mode: 'trade', defaults: true });
  f.inputs.loadBroker = async () => { throw Object.assign(new Error('private account identifier'), { code: 'accountInUse' }); };
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /another runtime.*bybit account/i);
  assert.equal(f.closed, 1);
});

test('launch reports a trading account already claimed in Cozy', async () => {
  const f = fixture({ mode: 'trade', defaults: true });
  const fetchImpl = f.inputs.fetchImpl;
  f.inputs.fetchImpl = (url, options) => url.endsWith('/worker-access')
    ? Response.json({ error: { code: 'AGENT_TRADE_ACCOUNT_IN_USE', message: 'private account identifier' } }, { status: 409 })
    : fetchImpl(url, options);
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /another runtime.*bybit account/i);
  assert.equal(f.closed, 1);
});

test('refuses ambiguous launch selection instead of choosing another user algorithm', async () => {
  const f = fixture({ defaults: true, extraAgent: { id: '704a47c8-53b7-421c-b3e6-dbef051a1c18',
    active: { revision: 1, config: { mode: 'observe', environment: 'mainnet' } }, command: { version: 3, enabled: true, stopped: false } } });
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /one algorithm|several|multiple/i);
  assert.deepEqual(f.calls.map(({ url }) => url), [root]);
});

test('never requests Bybit keys without an acknowledged lease, handles restart fencing, and does not use a Mainnet key for Testnet', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {} };
  const unleased = fixture({ mode: 'trade', broker, lease: false });
  await assert.rejects(prepareRuntimeLaunch(unleased.env, unleased.inputs), /lease/i);
  assert(!unleased.calls.some(({ url }) => url.endsWith('/bybit-credentials')));
  assert.equal(unleased.closed, 1);
  const restarted = fixture({ mode: 'trade', broker, lease: false, leaseOnRetry: true, restarting: true });
  await prepareRuntimeLaunch(restarted.env, restarted.inputs);
  assert.deepEqual(restarted.journal, ['adapter-preflight', 'lease-wait', 'broker']);
  const testnet = fixture({ mode: 'trade', broker, environment: 'testnet' });
  await assert.rejects(prepareRuntimeLaunch(testnet.env, testnet.inputs), /mainnet/i);
  assert.deepEqual(testnet.calls.map(({ method }) => method), ['GET']);
});

test('a same-run launch obeys a control cooldown before requesting a fresh lease', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {} };
  const f = fixture({ mode: 'trade', broker, restarting: true });
  const fetchFixture = f.inputs.fetchImpl;
  let declined = false;
  const waits = [];
  f.inputs.sleep = async (ms) => waits.push(ms);
  f.inputs.fetchImpl = (url, options) => {
    if (url.endsWith('/heartbeat') && !declined) {
      declined = true;
      return Promise.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '4' } }));
    }
    return fetchFixture(url, options);
  };
  await prepareRuntimeLaunch(f.env, f.inputs);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 3950);
  assert.deepEqual(f.journal, ['adapter-preflight', 'broker']);
});

test('only the broker gets a status-only callback to verify the current connection and permission', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {} };
  const f = fixture({ mode: 'trade', broker });
  const { adapter } = await prepareRuntimeLaunch(f.env, f.inputs);
  assert.notEqual(adapter, f.adapter);
  assert.equal(adapter.broker, broker);
  assert.equal(await f.checkConnection(), true);
  for (const status of [409, 403]) {
    f.setCredentialCheckStatus(status);
    assert.equal(await f.checkConnection(), false);
  }
  assert.equal(f.checks, 3);
  assert.deepEqual(f.calls.slice(-3).map(({ body }) => body),
    Array.from({ length: 3 }, () => ({ runId, connectionId: bybit.connectionId })));
});

test('invalid or denied credential replies close local state and never reveal response payloads', async () => {
  for (const config of [{ credentialStatus: 409 }, { credentials: { ...bybit, environment: 'testnet' } },
    { credentials: { ...bybit, origin: 'https://api.bybit.com@other.invalid' } }]) {
    const f = fixture({ mode: 'trade', ...config });
    await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), (error) =>
      /Bybit/.test(error.message) && !error.message.includes(bybit.apiSecret));
    assert.equal(f.closed, 1);
    assert.deepEqual(f.journal, ['adapter-preflight']);
  }
});

test('a stale launch does not leak account credentials and releases the state lock', async () => {
  const f = fixture({ claimStatus: 409 });
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), (error) =>
    /current launch command/.test(error.message) && !error.message.includes(accountToken));
  assert.equal(f.closed, 1);
});

test('legacy scoped runtime token remains available without any profile API request', async () => {
  const f = fixture();
  delete f.env.COZY_MCP_TOKEN;
  f.env.COZY_AGENT_TOKEN = scopedToken;
  assert.equal((await prepareRuntimeLaunch(f.env, f.inputs)).token, scopedToken);
  assert.deepEqual(f.calls, []);
});

test('an F7 plan without final confirmation support fails before claiming the executor', async () => {
  const broker = { environment: 'mainnet', snapshot() {}, submit() {}, resolveScope() {} };
  const f = fixture({ mode: 'trade', defaults: true, broker });
  Object.assign(f.adapter, { liveDecisions: true, accountRuleExits: true, revalidateAccountExit() {}, revalidateDecision() {} });
  f.strategyPreparation.countertrendEntry = { kind: 'f7', fastIndicatorId: 'fast', slowIndicatorId: 'slow' };
  await assert.rejects(prepareRuntimeLaunch(f.env, f.inputs), /F7/);
  assert.deepEqual(f.calls.map(({ method }) => method), ['GET']);
});

test('only an opted-in F7 plan requests complete named screeners and forwards column freshness checks', async () => {
  for (const enabled of [false, true]) {
    const broker = { environment: 'mainnet', snapshot() {}, submit() {}, resolveScope() {} };
    const f = fixture({ mode: 'trade', broker, defaults: true });
    if (enabled) f.strategyPreparation.countertrendEntry = { kind: 'f7', fastIndicatorId: 'fast', slowIndicatorId: 'slow' };
    Object.assign(f.adapter, { liveDecisions: true, accountRuleExits: true, refreshF7Entry: () => true,
      revalidateAccountExit() {}, revalidateDecision() {} });
    const original = f.inputs.loadAdapter;
    let readPine;
    f.inputs.loadAdapter = (file, config, options) => {
      readPine = options.readStrategyPine;
      return original(file, config);
    };
    f.inputs.openStrategyPine = () => Object.assign(async () => {}, {
      isColumnCurrent: (response, column) => response?.column === column,
    });
    const launched = await prepareRuntimeLaunch(f.env, f.inputs);
    assert.equal(launched.adapter.fullScreener === true, enabled);
    assert.equal(launched.adapter.strategyScreeners === true, enabled);
    assert.equal(typeof launched.adapter.refreshF7Entry === 'function', enabled);
    assert.equal(readPine.isColumnCurrent({ column: 'a' }, 'a'), true);
    assert.equal(readPine.isColumnCurrent({ column: 'a' }, 'b'), false);
  }
});
