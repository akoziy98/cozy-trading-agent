import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelObserver } from './model-api-observe.mjs';

const apiUrl = 'https://provider.example/v1/chat/completions';
const apiKey = 'fixture-private-model-key';
const model = 'owner/model-v1';
const input = {
  purpose: 'live',
  context: {
    revision: 2,
    agentId: 'private-agent-uuid',
    token: 'private-cozy-token',
    market: { rows: [{ symbol: 'STALEUSDT', metrics: { current_price: 999 } }] },
    config: {
      mode: 'observe',
      environment: 'mainnet',
      name: 'Private agent name',
      accountLabel: 'Private account name',
      strategy: 'Предложи анализ по текущей цене.',
      checkIntervalSeconds: 10,
      targetHoldSeconds: 300,
      limits: { entryNotionalUsdt: 20, maxTotalNotionalUsdt: 100, maxPositions: 2, secret: 'nested-private' },
      screenerConfig: {
        timeframe: 5, rollingPeriod: 60, frequencyFeatureBase: '10000', symbols: ['BTCUSDT'],
        filters: [{ metric: 'current_price', min: 100000, secret: 'nested-private' }],
        sort: { metric: 'current_price', direction: 'asc', auth: 'nested-private' },
      },
    },
  },
  account: { positions: [{ balance: 76543 }], apiSecret: 'private-bybit-key' },
  freshRows: [
    { symbol: 'BTCUSDT', updatedAt: 'internal-timestamp', metrics: { current_price: 101000, Q_buy: 0, private: 999 } },
  ],
};
const options = { apiUrl, apiKey, model };
const serializedDecision = (decision) => JSON.stringify(decision);
const reply = (content, message = {}, finishReason = 'stop') => Response.json({
  choices: [{ finish_reason: finishReason, message: { role: 'assistant', content, ...message } }],
});
const hold = { action: 'hold', symbol: 'BTCUSDT', reason: 'Сигнал на удержание.' };

function multiScreenerInput() {
  const first = input.context.config.screenerConfig;
  return {
    ...input,
    context: {
      ...input.context,
      config: {
        ...input.context.config,
        entryCriteria: 'Use fresh momentum above Minimum.',
        exitCriteria: 'Review the Risk & exit screener first.',
        screenerConfigs: [
          { name: 'Momentum', config: first },
          { name: 'Risk & exit', config: { ...first, timeframe: 15, private: 'ignored-private' } },
        ],
        customParameters: [{ name: 'Minimum', value: 0, description: 'Minimum valid activity', private: 'ignored-private' }],
      },
      markets: [{ name: 'Risk & exit', market: { rows: [{ symbol: 'STALEUSDT', metrics: { current_price: 999 } }] } }],
    },
    freshMarkets: [
      { name: 'Momentum', rows: input.freshRows },
      { name: 'Risk & exit', rows: [
        { symbol: 'ETHUSDT', metrics: { current_price: 2500, Q_sell: 0, missing: 'ignored-private' } },
        { symbol: 'STALEUSDT', metrics: {} },
      ] },
    ],
  };
}

test('sends named fresh candidates, entry and exit criteria, and parameter descriptions to the model', async () => {
  const observed = multiScreenerInput();
  const adapter = createModelObserver({
    ...options,
    fetchImpl: (_, request) => {
      const [instructions, evidence] = JSON.parse(request.body).messages;
      assert.match(instructions.content, /Apply entryCriteria to proposed entries and exitCriteria/);
      assert.match(instructions.content, /Use each relevant named numeric parameter as described/);
      assert.match(instructions.content, /Cite the parameter and source screener names in the reason/);
      const prompt = JSON.parse(evidence.content);
      assert.equal(prompt.entryCriteria, observed.context.config.entryCriteria);
      assert.equal(prompt.exitCriteria, observed.context.config.exitCriteria);
      assert.deepEqual(prompt.customParameters, [{ name: 'Minimum', value: 0, description: 'Minimum valid activity' }]);
      assert.deepEqual(prompt.screeners.map(({ name, selection, freshRowCount, freshRows }) => ({
        name, timeframe: selection.timeframe, freshRowCount, freshRows,
      })), [
        { name: 'Momentum', timeframe: 5, freshRowCount: 1,
          freshRows: [{ symbol: 'BTCUSDT', metrics: { current_price: 101000, Q_buy: 0 } }] },
        { name: 'Risk & exit', timeframe: 15, freshRowCount: 1,
          freshRows: [{ symbol: 'ETHUSDT', metrics: { current_price: 2500, Q_sell: 0 } }] },
      ]);
      assert.doesNotMatch(request.body, /private|STALEUSDT/);
      return reply(serializedDecision({ ...hold, screener: 'risk & exit', symbol: 'ETHUSDT' }));
    },
  });
  assert.deepEqual(await adapter.decide(observed), { ...hold, screener: 'Risk & exit', symbol: 'ETHUSDT' });
});

test('rejects invalid multi-screener metadata and credentials in new model input text', async () => {
  const adapter = createModelObserver({ ...options, fetchImpl: () => assert.fail('Unexpected provider request') });
  for (const invalid of [
    (value) => { value.context.config.screenerConfigs[1].name = ' MOMENTUM '; },
    (value) => { value.freshMarkets.pop(); },
    (value) => { value.context.config.customParameters[0].value = Infinity; },
    (value) => { value.context.config.customParameters[0].description = ' '; },
    (value) => { value.context.config.entryCriteria += apiKey; },
    (value) => { value.context.config.exitCriteria += apiKey; },
    (value) => { value.context.config.customParameters[0].description += apiKey; },
    (value) => { value.context.config.customParameters[0].name = apiKey; },
    (value) => { value.context.config.screenerConfigs[1].name = apiKey; value.freshMarkets[1].name = apiKey; },
  ]) {
    const value = multiScreenerInput();
    invalid(value);
    await assert.rejects(adapter.decide(value), { code: 'invalidContext' });
  }
});

test('passes a 30-day target hold to the model and rejects a longer target', async () => {
  const observed = structuredClone(input);
  observed.context.config.targetHoldSeconds = 2_592_000;
  let calls = 0;
  const adapter = createModelObserver({
    ...options,
    fetchImpl: (_, request) => {
      calls++;
      const { content } = JSON.parse(request.body).messages[1];
      assert.equal(JSON.parse(content).targetHoldSeconds, 2_592_000);
      return reply(serializedDecision(hold));
    },
  });

  assert.deepEqual(await adapter.decide(observed), hold);
  observed.context.config.targetHoldSeconds = 2_592_001;
  await assert.rejects(adapter.decide(observed), { code: 'invalidContext' });
  assert.equal(calls, 1);
});

function inputWithSelection(fields) {
  return {
    ...input,
    context: {
      ...input.context,
      config: {
        ...input.context.config,
        screenerConfig: { ...input.context.config.screenerConfig, ...fields },
      },
    },
  };
}

test('makes a plain Chat Completions request with only the selected strategy and fresh input', async () => {
  const adapter = createModelObserver({
    ...options,
    fetchImpl: async (endpoint, request) => {
      assert.equal(String(endpoint), apiUrl);
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.equal(request.cache, 'no-store');
      assert.equal(request.credentials, 'omit');
      assert.equal(request.signal.aborted, false);
      assert.equal(new Headers(request.headers).get('authorization'), `Bearer ${apiKey}`);
      const body = JSON.parse(request.body);
      assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'stream']);
      assert.equal(body.model, model);
      assert.deepEqual(body.messages.map(({ role }) => role), ['system', 'user']);
      assert.deepEqual(JSON.parse(body.messages[1].content), {
        purpose: 'live', revision: 2, strategy: input.context.config.strategy,
        checkIntervalSeconds: 10, targetHoldSeconds: 300,
        limits: { entryNotionalUsdt: 20, maxTotalNotionalUsdt: 100, maxPositions: 2 },
        selection: {
          timeframe: 5, rollingPeriod: 60, frequencyFeatureBase: '10000',
          filters: [{ metric: 'current_price', min: 100000 }],
          sort: { metric: 'current_price', direction: 'asc' },
        },
        freshRowCount: 1,
        freshRows: [{ symbol: 'BTCUSDT', metrics: { current_price: 101000, Q_buy: 0 } }],
      });
      assert.doesNotMatch(request.body, /private|nested-private|STALEUSDT|76543|internal-timestamp/);
      assert.equal(request.body.includes(apiKey), false);
      return reply(serializedDecision(hold));
    },
  });
  assert.deepEqual(Object.keys(adapter), ['observationOnly', 'decide']);
  assert.equal(adapter.observationOnly, true);
  assert.deepEqual(await adapter.decide(input), hold);
});

test('preserves independent screener periods in the observation selection', async () => {
  const fields = {
    frequencyRollingPeriod: 5,
    liquidationRollingPeriod: 30,
    balanceRollingPeriod: 15,
    balanceTimeframe: 15,
  };
  let observed;
  const adapter = createModelObserver({
    ...options,
    fetchImpl: (_, request) => {
      observed = JSON.parse(JSON.parse(request.body).messages[1].content).selection;
      return reply(serializedDecision(hold));
    },
  });

  assert.deepEqual(await adapter.decide(inputWithSelection(fields)), hold);
  assert.deepEqual(observed, {
    timeframe: 5, rollingPeriod: 60, frequencyFeatureBase: '10000',
    filters: [{ metric: 'current_price', min: 100000 }],
    sort: { metric: 'current_price', direction: 'asc' },
    ...fields,
  });
});

test('rejects invalid screener periods before sending the observation selection', async () => {
  let calls = 0;
  const adapter = createModelObserver({
    ...options,
    fetchImpl: () => {
      calls++;
      return reply(serializedDecision(hold));
    },
  });
  for (const fields of [
    { frequencyRollingPeriod: 6 },
    { liquidationRollingPeriod: '15' },
    { rollingPeriod: 30, balanceTimeframe: 60 },
    { timeframe: 15, balanceRollingPeriod: 5 },
  ]) {
    await assert.rejects(adapter.decide(inputWithSelection(fields)), { code: 'invalidContext' });
  }
  assert.equal(calls, 0);
});

test('passes independent 4h and daily price windows to the observation model', async () => {
  let observed;
  const adapter = createModelObserver({ ...options, fetchImpl: (_, request) => {
    observed = JSON.parse(JSON.parse(request.body).messages[1].content).selection;
    return reply(serializedDecision(hold));
  } });
  for (const fields of [{ timeframe: 240, rollingPeriod: 240 }, { timeframe: 1440, rollingPeriod: 1440 }]) {
    assert.deepEqual(await adapter.decide(inputWithSelection(fields)), hold);
    assert.equal(observed.timeframe, fields.timeframe);
    assert.equal(observed.rollingPeriod, fields.rollingPeriod);
  }
});

test('blocks trade mode and allows only preview or observation to call the model', async () => {
  let calls = 0;
  const proposal = {
    action: 'open', symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', requiredMetrics: ['current_price'], reason: 'Preview only.',
  };
  const adapter = createModelObserver({
    ...options,
    fetchImpl: (_, request) => {
      calls++;
      assert.equal(JSON.parse(JSON.parse(request.body).messages[1].content).purpose, 'preview');
      return reply(serializedDecision(proposal));
    },
  });
  const trade = { ...input, context: { ...input.context, config: { ...input.context.config, mode: 'trade' } } };
  await assert.rejects(adapter.decide(trade), { name: 'ModelObservationError', code: 'observeOnly' });
  await assert.rejects(adapter.decide({ ...input, purpose: 'invalid' }), { code: 'observeOnly' });
  assert.equal(calls, 0);
  assert.deepEqual(await adapter.decide({ ...trade, purpose: 'preview' }), proposal);
  assert.equal(calls, 1);
});

test('allows only user-configured completion URLs and safe header values', () => {
  for (const invalidUrl of [
    '/chat/completions',
    'http://remote.example/v1/chat/completions',
    'https://user:pass@provider.example/chat/completions',
    'https://provider.example/chat/completions?x=1',
    'https://provider.example/chat/completions?',
    'https://provider.example/chat/completions#text',
    'https://provider.example/v1/models',
  ]) {
    assert.throws(() => createModelObserver({ ...options, apiUrl: invalidUrl }),
      { name: 'ModelObservationError', code: 'configuration' });
  }
  assert.throws(() => createModelObserver({ ...options, apiKey: 'key\nInjected: header' }), { code: 'configuration' });
  for (const localUrl of [
    'http://localhost:8081/v1/chat/completions',
    'http://127.0.0.1:8081/v1/chat/completions',
    'http://[::1]:8081/v1/chat/completions',
  ]) {
    assert.equal(typeof createModelObserver({ ...options, apiUrl: localUrl }).decide, 'function');
  }
});

test('bounds fresh rows and signals the full candidate count to the model', async () => {
  const freshRows = Array.from({ length: 75 }, (_, index) => ({
    symbol: `ASSET${index}USDT`, metrics: { current_price: 10 + index },
  }));
  const adapter = createModelObserver({
    ...options,
    fetchImpl: (_, request) => {
      const body = JSON.parse(JSON.parse(request.body).messages[1].content);
      assert.equal(body.freshRowCount, 75);
      assert.equal(body.freshRows.length, 50);
      assert.equal(body.freshRows.at(-1).symbol, 'ASSET49USDT');
      return reply(serializedDecision({ action: 'wait' }), { tool_calls: [] });
    },
  });
  assert.deepEqual(await adapter.decide({ ...input, freshRows }), { action: 'wait' });
});

test('rejects tool calls, malformed schema, overlong text, and invalid trade scopes', async () => {
  const cases = [
    () => reply(serializedDecision(hold), { tool_calls: [{ id: 'a' }] }),
    () => reply(serializedDecision(hold), { refusal: 'refused' }),
    () => reply(serializedDecision(hold), {}, 'length'),
    () => reply('JSON should not be fenced: ' + serializedDecision(hold)),
    () => reply(serializedDecision({ ...hold, command: 'place order' })),
    () => reply(serializedDecision({ ...hold, screener: 'Unknown source' })),
    () => reply(serializedDecision({ action: 'open', symbol: 'BTCUSDT', side: 'Sell', positionIdx: 1 })),
    () => reply(serializedDecision({ action: 'reduce', symbol: 'BTCUSDT' })),
    () => reply(serializedDecision({ ...hold, requiredMetrics: ['unknown_metric'] })),
    () => reply(serializedDecision({ ...hold, reason: 'x'.repeat(501) })),
    () => new Response('x'.repeat(256 * 1024 + 1)),
  ];
  for (const fetchImpl of cases) {
    const adapter = createModelObserver({ ...options, fetchImpl });
    await assert.rejects(adapter.decide(input), { name: 'ModelObservationError', code: 'invalidResponse' });
  }
});

test('provider errors and accidental model credential echoes stay out of errors and decisions', async () => {
  for (const [code, fetchImpl] of [
    ['rejected', () => new Response(apiKey, { status: 401 })],
    ['rateLimited', () => new Response(apiKey, { status: 429 })],
    ['unavailable', () => { throw new Error(apiKey); }],
    ['invalidResponse', () => reply(serializedDecision({ action: 'wait', reason: apiKey }))],
    ['invalidResponse', () => reply(serializedDecision({ action: 'wait', screener: apiKey }))],
  ]) {
    const adapter = createModelObserver({ ...options, fetchImpl });
    await assert.rejects(adapter.decide(input), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.cause, undefined);
      assert.equal(String(error).includes(apiKey), false);
      return true;
    });
  }
});

test('blocks a credential accidentally pasted into the strategy before making a request', async () => {
  const strategy = `Strategy with a copied token ${apiKey}`;
  const adapter = createModelObserver({
    ...options,
    fetchImpl: () => assert.fail('The provider must not be called'),
  });
  await assert.rejects(adapter.decide({
    ...input, context: { ...input.context, config: { ...input.context.config, strategy } },
  }), { code: 'invalidContext' });
});
