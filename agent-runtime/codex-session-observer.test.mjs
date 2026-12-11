import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import * as codex from './codex-session-observer.mjs';

const { createCodexObserver } = codex;

const decision = {
  action: 'open', symbol: 'BTCUSDT', explanation: 'Flow met Volume floor',
  watch: { add: [{ symbol: 'BTCUSDT', reason: 'Volume' }], remove: [] },
};
const input = {
  strategy: 'Observe volume', entryCriteria: 'Entry threshold', exitCriteria: 'Exit threshold',
  customParameters: [{ name: 'Volume floor', value: 42, description: 'Minimum buy volume' }],
  screeners: [{ name: 'Flow', rows: [{ symbol: 'BTCUSDT' }] }], watchlist: [],
};

let fixtureId = 0;
function fixture(options = {}) {
  const threadId = 'observer-thread-' + ++fixtureId;
  const channel = new EventEmitter();
  const messages = [];
  let launch;
  let activeTurn = 'turn-0';
  let turnNumber = 0;
  let startRequest;
  let process;
  const send = (item) => process.stdout.write(JSON.stringify(item) + '\n');
  const reply = (request, result) => send({ id: request.id, result });
  const notify = (method, params) => send({ method, params });
  const status = () => ({ type: options.busy ? 'active' : 'idle' });
  const turn = (id = activeTurn, value = 'inProgress') => ({ id, status: value, items: [] });
  function complete({ id = activeTurn, reportedThreadId = threadId, output = decision, state = 'completed' } = {}) {
    notify('item/completed', { threadId: reportedThreadId, turnId: id, item: {
      id: 'item-final', type: 'agentMessage', phase: 'final_answer', text: typeof output === 'string' ? output : JSON.stringify(output),
    } });
    notify('turn/completed', { threadId: reportedThreadId, turn: turn(id, state) });
  }
  function launchTurn({ id = activeTurn, reportedThreadId = threadId, own = true } = {}) {
    notify('turn/started', { threadId: reportedThreadId, turn: turn(id), });
    if (own) {
      notify('item/started', { threadId: reportedThreadId, turnId: id, item: {
        id: 'user-item', type: 'userMessage', clientId: startRequest.params.clientUserMessageId, content: [],
      } });
    }
  }
  const spawnImpl = (command, args, settings) => {
    launch = { command, args, settings };
    process = new EventEmitter();
    process.stdin = new PassThrough();
    process.stdout = new PassThrough();
    process.kill = () => {
      process.stdout.end();
      queueMicrotask(() => process.emit('exit', 0));
      return true;
    };
    let pending = '';
    process.stdin.on('data', (data) => {
      pending += data.toString();
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const request = JSON.parse(line);
        messages.push(request);
        switch (request.method) {
          case 'initialize':
            if (options.malformedInitialUsage) notify('thread/tokenUsage/updated');
            reply(request, {});
            break;
          case 'account/read':
            reply(request, { account: { type: options.auth ?? 'chatgpt', email: 'not-for-model@example.test' } });
            break;
          case 'config/read': {
            const servers = {};
            for (const name of options.mcp ?? []) {
              servers[name] = { enabled: options.forceMcp === true || !args.includes('mcp_servers.' + name + '.enabled=false') };
            }
            reply(request, { config: { mcp_servers: servers, openai_base_url: options.openaiBaseUrl } });
            break;
          }
          case 'thread/read':
          case 'thread/resume':
          case 'thread/start': reply(request, { thread: { id: threadId, status: status(),
            ...(request.method === 'thread/start' && { ephemeral: request.params.ephemeral && !options.ignoreEphemeral }) } }); break;
          case 'turn/start':
            startRequest = request;
            activeTurn = 'turn-' + ++turnNumber;
            if (options.deferStart) channel.emit('turn', activeTurn);
            else {
              if (!options.noStarted) launchTurn();
              if (!options.hold) complete({ output: options.output ?? decision, state: options.state });
              reply(request, { turn: turn() });
              channel.emit('turn', activeTurn);
            }
            break;
          case 'turn/interrupt':
            reply(request, {});
            notify('turn/completed', { threadId, turn: turn(request.params.turnId, 'interrupted') });
            break;
        }
      }
    });
    return process;
  };
  return {
    messages, threadId, spawnImpl, launchTurn, complete, notify, channel, get launch() { return launch; },
    toolCall({ id = 'tool-rpc', tool = 'get_candles', turnId = activeTurn, callId = 'tool-call', reportedThreadId = threadId } = {}) {
      send({ id, method: 'item/tool/call', params: { threadId: reportedThreadId, turnId, callId, namespace: null,
        tool, arguments: { symbol: 'BTCUSDT' } } });
    },
    acknowledge() { reply(startRequest, { turn: turn() }); },
    eof() { process.stdout.end(); },
    raw(value) { process.stdout.write(value); },
  };
}

function observerFor(t, f, options = {}) {
  const observer = createCodexObserver({ spawnImpl: f.spawnImpl, requestTimeoutMs: 200, timeoutMs: 150, ...options });
  t.after(() => observer.close());
  return observer;
}

test('reuses an isolated signed-in Codex thread, validates its JSON, and sends only observation data', async (t) => {
  const f = fixture();
  const observer = observerFor(t, f);
  const previous = process.env;
  process.env = { ...previous, OPENAI_API_KEY: 'test-secret-model', COZY_MCP_TOKEN: 'test-secret-mcp' };
  t.after(() => { process.env = previous; });
  assert.deepEqual(await observer.decide(input), decision);
  assert.deepEqual(await observer.decide(input), decision);
  assert.equal(observer.threadId, f.threadId);
  assert.equal(f.messages.filter(({ method }) => method === 'thread/start').length, 1);
  assert.equal(f.messages.filter(({ method }) => method === 'account/read').length, 1);
  const thread = f.messages.find(({ method }) => method === 'thread/start').params;
  assert.equal(thread.ephemeral, false);
  assert.equal(thread.sandbox, 'read-only');
  assert.equal(thread.approvalPolicy, 'never');
  assert.deepEqual(thread.environments, []);
  assert.match(thread.developerInstructions, /named numeric parameter/i);
  assert.match(thread.developerInstructions, /screener name/i);
  assert.match(thread.developerInstructions, /concrete confirmation.*reason.*leaves a screener.*trigger fires or is explicitly invalidated/i);
  const turns = f.messages.filter(({ method }) => method === 'turn/start');
  assert.deepEqual(turns.map(({ params }) => params.threadId), [f.threadId, f.threadId]);
  for (const { params } of turns) {
    assert.equal(params.approvalPolicy, 'never');
    assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    assert.deepEqual(params.environments, []);
    assert.deepEqual(JSON.parse(params.input[0].text), input);
    assert.deepEqual(params.outputSchema.properties.action.enum, ['wait', 'hold', 'open', 'reduce', 'close']);
  }
  assert.notEqual(turns[0].params.clientUserMessageId, turns[1].params.clientUserMessageId);
  assert.equal(f.launch.settings.env.OPENAI_API_KEY, undefined);
  assert.equal(f.launch.settings.env.COZY_MCP_TOKEN, undefined);
  assert.ok(f.launch.args.includes('shell_tool'));
  assert.ok(f.launch.args.includes('mcp_servers={}'));
  for (const needle of ['not-for-model@example.test', 'test-secret-model', 'test-secret-mcp']) {
    assert.ok(!JSON.stringify(f.messages).includes(needle));
  }
});

test('refuses model API key accounts and inherited MCP servers', async (t) => {
  const key = fixture({ auth: 'apiKey' });
  await assert.rejects(observerFor(t, key).decide(input), { code: 'CODEX_AUTH_REQUIRED' });
  assert.ok(!key.messages.some(({ method }) => method === 'thread/start'));
  const server = fixture({ mcp: ['Cozy'], forceMcp: true });
  await assert.rejects(observerFor(t, server).decide(input), { code: 'CODEX_UNSAFE_CONFIG' });
  assert.ok(!server.messages.some(({ method }) => method === 'turn/start'));
  const customEndpoint = fixture({ openaiBaseUrl: 'https://other.example.test/' });
  await assert.rejects(observerFor(t, customEndpoint).decide(input), { code: 'CODEX_UNSAFE_CONFIG' });
  assert.ok(!customEndpoint.messages.some(({ method }) => method === 'account/read'));
  const disabled = fixture({ mcp: ['Cozy'] });
  assert.deepEqual(await observerFor(t, disabled).decide(input), decision);
  assert.ok(disabled.launch.args.includes('mcp_servers.Cozy.enabled=false'));
  assert.ok(!disabled.messages.some(({ method }) => method === 'mcpServerStatus/list'));
});

test('resumes the selected thread, refusing a busy thread without interrupting it', async (t) => {
  const f = fixture();
  const resumed = observerFor(t, f, { threadId: f.threadId });
  await resumed.decide(input);
  await resumed.close();
  assert.equal(f.messages.filter(({ method }) => method === 'thread/resume').length, 1);
  const busy = fixture({ busy: true });
  await assert.rejects(observerFor(t, busy, { threadId: busy.threadId }).decide(input), { code: 'CODEX_BUSY' });
  assert.ok(!busy.messages.some(({ method }) => method.startsWith('turn/')));
});

test('ignores notifications from other threads and turn IDs, and rejects concurrent decides', async (t) => {
  const f = fixture({ hold: true });
  const observer = observerFor(t, f);
  const started = once(f.channel, 'turn');
  const pending = observer.decide(input);
  const [id] = await started;
  await assert.rejects(observer.decide(input), { code: 'CODEX_BUSY' });
  f.complete({ id: 'different-turn', output: 'invalid' });
  f.complete({ id, reportedThreadId: 'different-thread', output: 'invalid' });
  f.complete({ id });
  assert.deepEqual(await pending, decision);
});

test('cancellation while the turn is starting interrupts only the confirmed owned turn and leaves the thread reusable', async (t) => {
  const f = fixture({ deferStart: true });
  const aborter = new AbortController();
  const observer = observerFor(t, f);
  const started = once(f.channel, 'turn');
  const pending = observer.decide(input, aborter.signal);
  const [id] = await started;
  aborter.abort();
  f.launchTurn({ id: 'foreign-turn', own: false });
  f.launchTurn({ id });
  f.acknowledge();
  await assert.rejects(pending, { code: 'CODEX_CANCELLED' });
  assert.deepEqual(f.messages.filter(({ method }) => method === 'turn/interrupt').map(({ params }) => params), [
    { threadId: f.threadId, turnId: id },
  ]);

  const next = once(f.channel, 'turn');
  const second = observer.decide(input);
  await next;
  f.launchTurn();
  f.acknowledge();
  f.complete();
  assert.deepEqual(await second, decision);
});

test('timeout stops only a confirmed own turn and can never interrupt an unconfirmed turn', async (t) => {
  const f = fixture({ hold: true });
  const observer = observerFor(t, f, { timeoutMs: 25 });
  await assert.rejects(observer.decide(input), { code: 'CODEX_TIMEOUT' });
  assert.equal(f.messages.filter(({ method }) => method === 'turn/interrupt').length, 1);
  assert.equal(observer.disconnected, false);

  const unconfirmed = fixture({ hold: true, noStarted: true });
  const offline = observerFor(t, unconfirmed, { timeoutMs: 25 });
  assert.equal(offline.disconnected, false);
  await assert.rejects(offline.decide(input), { code: 'CODEX_TIMEOUT' });
  assert.equal(unconfirmed.messages.filter(({ method }) => method === 'turn/interrupt').length, 0);
  assert.equal(offline.disconnected, true);
});

test('rejects invalid or extraneous decision data, failed turns and oversized/protocol-disconnected sessions', async (t) => {
  for (const options of [
    { output: { ...decision, order: { side: 'Buy' } } }, { output: 'Sure! { "action": "open" }' },
    { output: { ...decision, watch: { add: [{ symbol: 'BTCUSDT' }], remove: ['BTCUSDT'] } } },
  ]) {
    const f = fixture(options);
    await assert.rejects(observerFor(t, f).decide(input), { code: 'CODEX_INVALID_OUTPUT' });
  }
  const failed = fixture({ state: 'failed' });
  await assert.rejects(observerFor(t, failed).decide(input), { code: 'CODEX_TURN_FAILED' });
  for (const disconnect of [(f) => f.eof(), (f) => f.raw('x'.repeat(1_100_000))]) {
    const f = fixture({ hold: true });
    const observer = observerFor(t, f);
    const started = once(f.channel, 'turn');
    const pending = observer.decide(input);
    await started;
    disconnect(f);
    await assert.rejects(pending, { code: 'CODEX_SESSION_CLOSED' });
    assert.equal(observer.disconnected, true);
    await assert.rejects(observer.decide(input), { code: 'CODEX_SESSION_CLOSED' });
  }
});

test('blocks unscoped sensitive payload before it can launch Codex', async (t) => {
  const f = fixture();
  await assert.rejects(observerFor(t, f).decide({ ...input, account: { apiKey: 'secret' } }), { code: 'CODEX_UNSAFE_INPUT' });
  assert.equal(f.launch, undefined);
});

const intent = { kind: 'reduce', positionIdx: 1 };
const intentSchema = {
  type: 'object', additionalProperties: false, required: ['kind', 'positionIdx'],
  properties: { kind: { type: 'string' }, positionIdx: { type: 'integer' } },
};
const intentInstructions = 'Return an intent from the supplied evidence.';

function transportFor(t, f, options = {}) {
  assert.equal(typeof codex.createCodexDecisionTransport, 'function');
  const transport = codex.createCodexDecisionTransport({
    instructions: intentInstructions, outputSchema: intentSchema, spawnImpl: f.spawnImpl,
    requestTimeoutMs: 200, timeoutMs: 150, ...options,
  });
  t.after(() => transport.close());
  return transport;
}

test('decision transport starts a fresh private thread and applies a caller-owned schema and model settings', async (t) => {
  const f = fixture({ output: intent });
  const transport = transportFor(t, f, { threadId: 'old-thread', model: 'gpt-test', effort: 'low' });
  assert.deepEqual(await transport.decide({ ownedPositions: [{ symbol: 'BTCUSDT', positionIdx: 1 }] }), intent);
  assert.deepEqual(await transport.decide(input), intent);
  assert.equal(transport.threadId, f.threadId);
  const starts = f.messages.filter(({ method }) => method === 'thread/start');
  assert.equal(starts.length, 1);
  assert.ok(!f.messages.some(({ method }) => method === 'thread/resume'));
  const thread = starts[0].params;
  assert.equal(thread.ephemeral, false);
  assert.equal(thread.model, 'gpt-test');
  assert.equal(thread.sandbox, 'read-only');
  assert.deepEqual(thread.dynamicTools, []);
  assert.match(thread.developerInstructions, /Return an intent from the supplied evidence/);
  assert.match(thread.developerInstructions, /Do not use tools/);
  assert.ok(f.launch.args.includes('mcp_servers={}'));
  assert.ok(f.launch.args.includes('web_search="disabled"'));
  for (const { params } of f.messages.filter(({ method }) => method === 'turn/start')) {
    assert.equal(params.threadId, f.threadId);
    assert.equal(params.effort, 'low');
    assert.equal(params.approvalPolicy, 'never');
    assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    assert.deepEqual(params.outputSchema, intentSchema);
  }
});

test('decision transport can request a fresh ephemeral thread while retaining metadata and authorization checks', async (t) => {
  const f = fixture({ output: intent });
  const transport = transportFor(t, f, { ephemeral: true });
  assert.deepEqual(await transport.decide(input), intent);
  const start = f.messages.find(({ method }) => method === 'thread/start');
  assert.equal(start.params.ephemeral, true);
  assert.equal(start.params.sandbox, 'read-only');
  assert.deepEqual(start.params.dynamicTools, []);
  assert.deepEqual(f.messages.find(({ method }) => method === 'thread/read').params, { threadId: f.threadId, includeTurns: false });
  assert.equal(f.messages.find(({ method }) => method === 'turn/start').params.threadId, f.threadId);
  assert.ok(!f.messages.some(({ method }) => method === 'thread/resume'));
});

test('ephemeral decision transport refuses to send input if Codex does not confirm the requested mode', async (t) => {
  const f = fixture({ ignoreEphemeral: true });
  const transport = transportFor(t, f, { ephemeral: true });
  await assert.rejects(transport.decide(input), { code: 'CODEX_THREAD_UNAVAILABLE' });
  assert.ok(!f.messages.some(({ method }) => method === 'turn/start'));
});

const marketTools = [{ name: 'get_candles', description: 'Read recent Cozy candles.', inputSchema: {
  type: 'object', additionalProperties: false, required: ['symbol'], properties: { symbol: { type: 'string' } },
} }];

test('dynamic tools run only after the early turn is acknowledged and owned', { timeout: 1_000 }, async (t) => {
  const f = fixture({ deferStart: true });
  const transport = transportFor(t, f, { tools: marketTools });
  const started = once(f.channel, 'turn');
  const calls = [];
  const decision = transport.decide(input, undefined, { async onToolCall(name, args, { signal }) {
    calls.push({ name, args });
    assert.equal(signal.aborted, false);
    return { candles: [{ close: 10 }] };
  } });
  const [id] = await started;
  assert.deepEqual(f.messages.find(({ method }) => method === 'thread/start').params.dynamicTools,
    [{ type: 'function', ...marketTools[0] }]);
  f.launchTurn({ own: false });
  f.notify('item/started', { threadId: f.threadId, turnId: id, item: { type: 'dynamicToolCall', namespace: null, tool: 'get_candles' } });
  f.toolCall();
  await new Promise(setImmediate);
  assert.deepEqual(calls, []);
  f.acknowledge();
  await new Promise(setImmediate);
  assert.deepEqual(calls, []);
  f.launchTurn();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [{ name: 'get_candles', args: { symbol: 'BTCUSDT' } }]);
  assert.deepEqual(f.messages.find((message) => message.id === 'tool-rpc'), { id: 'tool-rpc', result: {
    contentItems: [{ type: 'inputText', text: '{"candles":[{"close":10}]}' }], success: true,
  } });
  f.complete({ output: intent });
  assert.deepEqual(await decision, intent);
});

test('dynamic tools reject foreign and duplicate calls and cap calls for each owned turn', { timeout: 1_000 }, async (t) => {
  const f = fixture({ deferStart: true });
  const transport = transportFor(t, f, { tools: marketTools });
  const started = once(f.channel, 'turn');
  let calls = 0;
  const result = transport.decide(input, undefined, { onToolCall() { calls++; return { ok: true }; } });
  await started;
  f.launchTurn();
  f.acknowledge();
  f.toolCall({ id: 'foreign-thread', reportedThreadId: 'other-thread' });
  f.toolCall({ id: 'foreign-turn', turnId: 'other-turn' });
  for (let index = 0; index < 5; index++) {
    f.toolCall({ id: `request-${index}`, callId: `call-${index}` });
    await new Promise(setImmediate);
  }
  f.toolCall({ id: 'duplicate', callId: 'call-0' });
  f.toolCall({ id: 'request-0', callId: 'call-mismatched' });
  await new Promise(setImmediate);
  assert.equal(calls, 4);
  const success = (id) => f.messages.find((message) => message.id === id)?.result?.success;
  for (let index = 0; index < 4; index++) assert.equal(success(`request-${index}`), true);
  assert.equal(f.messages.filter(({ id }) => id === 'request-0').length, 1);
  for (const id of ['foreign-thread', 'foreign-turn', 'request-4', 'duplicate']) assert.equal(success(id), false);
  f.complete({ output: intent });
  assert.deepEqual(await result, intent);
});

test('dynamic tools cannot run an unknown function or a turn without its handler', { timeout: 1_000 }, async (t) => {
  for (const hasHandler of [true, false]) {
    const f = fixture({ deferStart: true });
    const transport = transportFor(t, f, { tools: marketTools });
    const started = once(f.channel, 'turn');
    const result = transport.decide(input, undefined, hasHandler ? { onToolCall: () => assert.fail('Unexpected tool call') } : undefined);
    const rejects = assert.rejects(result, { code: 'CODEX_UNSAFE_CONFIG' });
    await started;
    f.launchTurn();
    f.acknowledge();
    f.toolCall({ tool: hasHandler ? 'unknown' : 'get_candles' });
    await rejects;
    assert.equal(f.messages.find(({ id }) => id === 'tool-rpc')?.result?.success, false);
  }
});

test('dynamic tool payload failures and cancellation do not send private or late content', { timeout: 1_000 }, async (t) => {
  const f = fixture({ deferStart: true });
  const transport = transportFor(t, f, { tools: marketTools });
  const start = once(f.channel, 'turn');
  const stop = new AbortController();
  const toolStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  let toolSignal;
  let calls = 0;
  const result = transport.decide(input, stop.signal, { async onToolCall(_name, _args, { signal }) {
    calls++;
    if (calls === 1) return { token: 'PRIVATE' };
    if (calls === 2) return { data: 'x'.repeat(33_000) };
    toolSignal = signal;
    toolStarted.resolve();
    return release.promise;
  } });
  const rejects = assert.rejects(result, { code: 'CODEX_CANCELLED' });
  await start;
  f.launchTurn();
  f.acknowledge();
  for (const id of ['sensitive', 'huge']) {
    f.toolCall({ id, callId: id });
    await new Promise(setImmediate);
    const response = f.messages.find((message) => message.id === id);
    assert.equal(response?.result?.success, false);
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE|x{100}/);
  }
  f.toolCall({ id: 'late', callId: 'late' });
  await toolStarted.promise;
  stop.abort();
  await rejects;
  assert.equal(toolSignal.aborted, true);
  release.resolve({ safe: true });
  await new Promise(setImmediate);
  assert.equal(f.messages.some(({ id }) => id === 'late'), false);
});

test('disconnect aborts an in-flight dynamic tool before the adapter can replace its transport', { timeout: 1_000 }, async (t) => {
  const f = fixture({ deferStart: true });
  const transport = transportFor(t, f, { tools: marketTools });
  const start = once(f.channel, 'turn');
  const toolStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const result = transport.decide(input, undefined, { async onToolCall(_name, _args, { signal }) {
    toolStarted.resolve(signal);
    return release.promise;
  } });
  const rejects = assert.rejects(result, { code: 'CODEX_SESSION_CLOSED' });
  await start;
  f.launchTurn();
  f.acknowledge();
  f.toolCall();
  const signal = await toolStarted.promise;
  f.eof();
  await rejects;
  assert.equal(signal.aborted, true);
  assert.equal(transport.disconnected, true);
  release.resolve({ safe: true });
  await new Promise(setImmediate);
  assert.equal(f.messages.some(({ id }) => id === 'tool-rpc'), false);
});

test('decision telemetry emits only numeric snapshots for owned turns, including early, repeated, failed and late usage', async (t) => {
  const f = fixture({ deferStart: true });
  const received = [];
  const transport = transportFor(t, f, { onUsage: (event) => received.push(event) });
  const firstStarted = once(f.channel, 'turn');
  const result = transport.decide(input);
  const [firstId] = await firstStarted;
  const originalTotal = { totalTokens: 25, inputTokens: 20, cachedInputTokens: 15, outputTokens: 5, reasoningOutputTokens: 1 };
  const usage = (turnId, tokenUsage, threadId = f.threadId) => f.notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage });
  f.launchTurn({ id: 'foreign-turn', own: false });
  usage('foreign-turn', { total: originalTotal });
  usage(firstId, { total: originalTotal }, 'foreign-thread');
  usage(firstId, { total: { ...originalTotal, inputTokens: 'unknown' } });
  // App Server can stream events before acknowledging the turn/start request.
  usage(firstId, { total: { ...originalTotal, accountEmail: 'ignore@example.test' } });
  f.launchTurn();
  f.acknowledge();
  f.complete({ output: intent });
  assert.deepEqual(await result, intent);
  const firstUsage = { threadId: f.threadId, turnId: firstId, tokenUsage: { total: originalTotal } };
  assert.deepEqual(received, [firstUsage]);

  usage(firstId, { total: originalTotal });
  usage('foreign-turn', { total: originalTotal });
  assert.deepEqual(received, [firstUsage, firstUsage]);

  const secondStarted = once(f.channel, 'turn');
  const failure = transport.decide(input);
  const [secondId] = await secondStarted;
  const total = { totalTokens: 35, inputTokens: 28, cachedInputTokens: 18, cacheWriteInputTokens: 4, outputTokens: 7, reasoningOutputTokens: 2 };
  const last = { totalTokens: 10, inputTokens: 8, cachedInputTokens: 3, outputTokens: 2, reasoningOutputTokens: 1 };
  f.launchTurn();
  f.acknowledge();
  f.complete({ state: 'failed' });
  await assert.rejects(failure, { code: 'CODEX_TURN_FAILED' });
  usage(secondId, { total, last, modelContextWindow: 2048 });
  assert.deepEqual(received, [firstUsage, firstUsage, {
    threadId: f.threadId, turnId: secondId, tokenUsage: { total, last, modelContextWindow: 2048 },
  }]);
});

test('decision transport refuses non-ChatGPT auth, invalid JSON and unowned turn output', async (t) => {
  const apiKey = fixture({ auth: 'apiKey' });
  await assert.rejects(transportFor(t, apiKey).decide(input), { code: 'CODEX_AUTH_REQUIRED' });
  assert.ok(!apiKey.messages.some(({ method }) => method === 'thread/start'));
  const invalid = fixture({ output: 'unstructured' });
  await assert.rejects(transportFor(t, invalid).decide(input), { code: 'CODEX_INVALID_OUTPUT' });
  const unowned = fixture({ deferStart: true });
  const received = [];
  const started = once(unowned.channel, 'turn');
  const unownedResult = transportFor(t, unowned, { onUsage: (event) => received.push(event) }).decide(input);
  const [turnId] = await started;
  unowned.launchTurn({ own: false });
  unowned.notify('thread/tokenUsage/updated', { threadId: unowned.threadId, turnId, tokenUsage: { total: {
    totalTokens: 25, inputTokens: 20, cachedInputTokens: 15, outputTokens: 5, reasoningOutputTokens: 1,
  } } });
  unowned.acknowledge();
  unowned.complete({ output: intent });
  await assert.rejects(unownedResult, { code: 'CODEX_TURN_FAILED' });
  assert.deepEqual(received, []);
});

test('exposes timing start and estimated tokens only for the current owned turn', async (t) => {
  const f = fixture({ deferStart: true });
  const model = transportFor(t, f);
  const telemetry = [];
  const breakdown = (count) => ({ totalTokens: count, inputTokens: count - 2, cachedInputTokens: 1,
    outputTokens: 2, reasoningOutputTokens: 1 });
  const notice = (id, total, last) => f.notify('thread/tokenUsage/updated', {
    threadId: f.threadId, turnId: id, tokenUsage: { total: breakdown(total), ...(last && { last: breakdown(last) }) },
  });
  const start = () => model.decide(input, undefined, { onModelStart: () => telemetry.push('start'),
    onModelUsage: (tokens) => telemetry.push(tokens) });
  const started = once(f.channel, 'turn');
  const first = start();
  const [id] = await started;
  assert.deepEqual(telemetry, ['start']);
  f.launchTurn({ id: 'foreign-turn', own: false });
  notice('foreign-turn', 150, 100);
  f.launchTurn();
  notice(id, 28, 8);
  assert.deepEqual(telemetry, ['start']);
  f.acknowledge();
  notice(id, 28, 8);
  notice(id, 33, 5);
  f.complete({ output: intent });
  assert.deepEqual(await first, intent);
  assert.deepEqual(telemetry, ['start', 8, 13]);

  const startedAgain = once(f.channel, 'turn');
  const second = start();
  const [nextId] = await startedAgain;
  f.launchTurn();
  f.acknowledge();
  notice(id, 80, 47);
  notice(nextId, 120); // No per-request usage baseline. Do not copy session totals.
  f.complete({ output: intent });
  await second;
  assert.deepEqual(telemetry, ['start', 8, 13, 'start']);
});

test('malformed telemetry before thread startup cannot disconnect the decision transport', async (t) => {
  const f = fixture({ output: intent, malformedInitialUsage: true });
  const received = [];
  const transport = transportFor(t, f, { onUsage: (event) => received.push(event) });
  assert.deepEqual(await transport.decide(input), intent);
  assert.deepEqual(received, []);
});
