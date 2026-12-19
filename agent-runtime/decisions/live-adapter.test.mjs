import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdapter } from './live-adapter.mjs';
import { decisionOutputSchema } from './decision-core.mjs';
import { buildStrategyPreparation } from './strategy-preparation.mjs';

const agentId = 'c0ffee00-1000-4000-8000-000000000001';
const stamp = 1_796_304_889_000;
const config = { name: 'Динамика 1', mode: 'trade', environment: 'mainnet', strategy: 'Оцени динамику',
  checkIntervalSeconds: 10, screenerConfig: { filters: [{ metric: 'market_din', min: 10 }],
    timeframe: 5, frequencyFeatureBase: '180000', rollingPeriod: 60 } };
const open = { action: 'open', symbol: 'ETHUSDT', screener: 'Скринер', direction: 'long', setup: 'continuation',
  requiredMetrics: ['market_din', 'dev_din', 'delta_mp', 'current_price'], reason: 'Направление подтверждено' };
const closing = { ...open, action: 'close', setup: null, requiredMetrics: ['current_price'], reason: 'Закрыть проверенную позицию' };
const context = (at, { revision = 2, price = 10, count = 60 } = {}) => {
  const source = { asOfMs: at, ageMs: 0, status: 'fresh' };
  const row = { symbol: 'ETHUSDT', metrics: { current_price: price, market_din: count, dev_din: 0.6, delta_mp: 0.5 },
    sources: { prices: source, frequency_feature: source } };
  const market = { asOfMs: at, snapshotStatus: 'fresh', page: { offset: 0, total: 1, nextOffset: null },
    rowMetricSources: { current_price: 'prices', market_din: 'frequency_feature', dev_din: 'frequency_feature', delta_mp: 'frequency_feature' }, rows: [row] };
  return { agentId, revision, config, market, rawSecrets: 'do-not-copy' };
};
function fixture(t, options = {}) {
  let nowMs = stamp;
  let creates = 0;
  let closed = 0;
  const calls = [];
  const adapter = createAdapter({ agentId, stateDirectory: '/must-not-go-to-model' }, {
    now: () => nowMs,
    readStrategyPine: options.readStrategyPine,
    strategyPreparation: options.strategyPreparation,
    apiOrigin: options.apiOrigin,
    marketFetch: options.marketFetch,
    createModel({ instructions, outputSchema, ...rest }) {
      creates++;
      if (!options.inspectSchema) assert.deepEqual(outputSchema, decisionOutputSchema);
      options.inspectSchema?.(outputSchema);
      assert.match(instructions, /entriesAllowed/);
      assert.equal('threadId' in rest, false);
      options.inspectModel?.(instructions, rest);
      return {
        async decide(input, signal, callbacks) {
          calls.push({ input, signal });
          return options.decide ? options.decide(input, signal, callbacks) : open;
        },
        async close() { closed++; },
      };
    },
  });
  t.after(() => adapter.close());
  return { adapter, calls, setTime: (value) => { nowMs = value; }, get creates() { return creates; }, get closed() { return closed; } };
}

function warm(adapter) { adapter.sample({ context: context(stamp) }); }

const restingConfig = { ...config, name: 'Пассивный вход',
  customParameters: [{ name: 'AllowRestingLimits', value: 1 }] };
const restingContext = (revision = 2, active = restingConfig) => ({ ...context(stamp, { revision }), config: active });
const restingPosition = { ownerAgentId: agentId, symbol: 'ETHUSDT', positionIdx: 1, side: 'Buy', size: '4' };
const restingAccount = { ready: true, environment: 'mainnet', positions: [restingPosition], orders: [] };
const passiveEntry = { ...open, setup: null, requiredMetrics: ['current_price'],
  limitOrder: { price: '9.5', quantity: '0.5', timeInForce: 'PostOnly' } };
const passiveExit = { ...closing, limitOrder: { price: '10.5', timeInForce: 'GTC' } };

test('offers resting limits only on an opted-in live revision and preserves verified entry terms', async (t) => {
  const schemas = [];
  let answer = passiveEntry;
  const f = fixture(t, { inspectSchema: (schema) => schemas.push(schema), decide: () => answer });
  const evaluate = (context) => f.adapter.decide({ context, entriesAllowed: true });

  const result = await evaluate(restingContext());
  assert.equal(result.action, 'open');
  assert.deepEqual(result.limitOrder, { price: '9.5', quantity: '0.5', timeInForce: 'PostOnly' });
  assert.equal(Object.isFrozen(result.limitOrder), true);
  assert.equal(f.adapter.revalidateDecision(result), true);
  assert(schemas[0].properties.action.enum.includes('reduce'));
  assert(schemas[0].properties.limitOrder);

  const disabled = restingContext(3, { ...restingConfig, customParameters: [{ name: 'AllowRestingLimits', value: 0 }] });
  assert.equal((await evaluate(disabled)).action, 'wait');
  assert.deepEqual(schemas[1], decisionOutputSchema);
  answer = { ...open, setup: null, requiredMetrics: ['current_price'] };
  assert.equal((await evaluate(disabled)).action, 'open');
});

test('requires a valid limit quantity for a reduce and keeps both exit decisions subject to market evidence', async (t) => {
  let answer = { ...passiveExit, action: 'reduce', limitOrder: { ...passiveExit.limitOrder, quantity: '0.5' } };
  const f = fixture(t, { inspectSchema() {}, decide: () => answer });
  const evaluate = () => f.adapter.decide({ context: restingContext(), account: restingAccount, entriesAllowed: false });
  const reduce = await evaluate();
  assert.equal(reduce.action, 'reduce');
  assert.deepEqual(reduce.limitOrder, { price: '10.5', quantity: '0.5', timeInForce: 'GTC' });
  assert.equal(f.adapter.revalidateDecision(reduce), true);
  answer = { ...passiveExit, action: 'reduce' };
  assert.equal((await evaluate()).action, 'wait');
  answer = { ...passiveExit, requiredMetrics: ['unknown_metric'] };
  assert.equal((await evaluate()).action, 'wait');
  answer = { ...passiveExit, orderId: null, limitOrder: { ...passiveExit.limitOrder, quantity: null } };
  const close = await evaluate();
  assert.equal(close.action, 'close');
  assert.deepEqual(close.limitOrder, { price: '10.5', timeInForce: 'GTC' });
  assert.equal(f.adapter.revalidateDecision(close), true);
});

test('can select only its exact working order for cancellation without market evidence', async (t) => {
  const own = { ...restingPosition, orderId: 'own-limit', open: true, reduceOnly: false,
    price: '9.5', timeInForce: 'PostOnly', quantity: '0.5', filledQuantity: '0.1', remainingQuantity: '0.4',
    orderLinkId: 'internal-link', decisionId: 'internal-decision' };
  const foreign = { ...own, orderId: 'foreign-limit', ownerAgentId: 'other-agent' };
  const managedManually = { ...own, orderId: 'manual-limit', positionIdx: 2, side: 'Sell' };
  const legacy = { ...own, orderId: 'older-order', timeInForce: undefined };
  const account = { ...restingAccount, ready: false, ordersReady: true, orders: [own, foreign, managedManually, legacy] };
  const strategyPreparation = buildStrategyPreparation({ metrics: ['current_price'], historySamples: 0 },
    { agentId, revision: 2, config: restingConfig });
  let requestedOrderId = own.orderId;
  const f = fixture(t, { strategyPreparation, inspectSchema() {}, decide: () => ({
    action: 'cancel', symbol: 'ETHUSDT', screener: null, direction: null, setup: null, requiredMetrics: [],
    limitOrder: null, orderId: requestedOrderId, reason: 'Лимитка больше не нужна',
  }) });
  const evaluate = (accountAsOfMs = stamp, accountSnapshot = account) => f.adapter.decide({
    context: { agentId, revision: 2, config: restingConfig }, entriesAllowed: false,
    account: accountSnapshot, accountAsOfMs, manualScopes: [{ symbol: 'ETHUSDT', positionIdx: 2 }],
  });

  const result = await evaluate();
  assert.equal(result.action, 'cancel');
  assert.equal(result.orderId, 'own-limit');
  assert.equal(result.positionIdx, 1);
  assert.deepEqual(f.calls[0].input.workingOrders, [
    { orderId: 'own-limit', symbol: 'ETHUSDT', positionIdx: 1, side: 'Buy', reduceOnly: false,
      price: '9.5', timeInForce: 'PostOnly', quantity: '0.5', filledQuantity: '0.1', remainingQuantity: '0.4' },
  ]);
  assert.deepEqual(f.calls[0].input.screeners, []);
  assert.deepEqual(f.calls[0].input.positions, []);
  requestedOrderId = 'foreign-limit';
  assert.equal((await evaluate()).action, 'wait');
  requestedOrderId = 'own-limit';
  assert.equal((await evaluate(stamp - 5_001)).action, 'wait');
  assert.equal((await evaluate(stamp, { ...account, ordersReady: false })).action, 'wait');
  assert.equal(f.calls.length, 2);
});

const countertrendConfig = { ...config, name: 'Индюк 1',
  customParameters: [{ name: 'MinEntryDeviationPct', value: 2 }, { name: 'RecoveryTargetPct', value: 70 }] };
const countertrendPlan = buildStrategyPreparation({ metrics: ['current_price', 'price_delta_per'], historySamples: 0,
  countertrendExit: { stopAfterSeconds: 3600, profitableAfterSeconds: 86_400,
    minEntryParameter: 'MinEntryDeviationPct', recoveryParameter: 'RecoveryTargetPct' },
}, { agentId, revision: 2, config: countertrendConfig });
function countertrendContext(at, deviation) {
  const value = { ...context(at), config: countertrendConfig };
  value.market.rowMetricSources.price_delta_per = 'prices';
  value.market.rows[0].metrics.price_delta_per = deviation;
  return value;
}

test('captures the verified signed deviation on an opening and requires the configured threshold', async (t) => {
  const f = fixture(t, { strategyPreparation: countertrendPlan,
    decide: () => ({ ...open, setup: null, requiredMetrics: ['current_price'] }) });
  const evaluate = (deviation) => f.adapter.decide({ context: countertrendContext(stamp, deviation), entriesAllowed: true });
  assert.equal((await evaluate(-1.999)).action, 'wait');
  assert.equal((await evaluate(3.21)).action, 'wait');
  const result = await evaluate(-3.21);
  assert.equal(result.action, 'open');
  assert.equal(result.entryPriceDeltaPct, -3.21);
  assert.deepEqual(result.requiredMetrics, ['current_price', 'price_delta_per']);
  assert.equal(f.adapter.revalidateDecision(result), true);
});

test('a prepared countertrend can request and cite data omitted from the compact input only for the same symbol in that turn', async (t) => {
  let lookup = true;
  const proposal = { ...open, setup: null, requiredMetrics: ['current_price', 'delta_mp'] };
  const f = fixture(t, {
    apiOrigin: 'https://cozy.example', strategyPreparation: countertrendPlan,
    inspectModel(instructions, { tools }) {
      assert.match(instructions, /signed price deviation/);
      assert.doesNotMatch(instructions, /documented opposite turn|Never use tools/);
      assert.deepEqual(tools.map(({ name }) => name).sort(), ['cozy_closed_candles', 'cozy_screener_symbol']);
    },
    async decide(input, signal, { onToolCall }) {
      const [row] = input.screeners[0].rows;
      assert.deepEqual(row.history, []);
      assert.equal(row.metrics.delta_mp, undefined);
      if (lookup) {
        const reply = await onToolCall('cozy_screener_symbol', {
          screener: 'Скринер', symbol: lookup === 'other' ? 'BTCUSDT' : 'ETHUSDT', metrics: ['delta_mp'],
        }, { signal });
        assert.equal(reply.status, 'ready');
        assert.equal(reply.metrics.delta_mp.value, 0.5);
      }
      return proposal;
    },
  });
  const evaluate = () => {
    const data = countertrendContext(stamp, -3.2);
    data.market.rows.push({ ...data.market.rows[0], symbol: 'BTCUSDT' });
    data.market.page.total = 2;
    return f.adapter.decide({ context: data, entriesAllowed: true });
  };
  const result = await evaluate();
  assert.equal(result.action, 'open');
  assert.deepEqual(result.requiredMetrics, ['current_price', 'delta_mp', 'price_delta_per']);
  assert.equal(f.adapter.revalidateDecision(result), true);
  lookup = 'other';
  assert.match((await evaluate()).reason, /метрику/);
  lookup = false;
  assert.match((await evaluate()).reason, /метрику/);
});

test('the prepared F7 short rejects the unapproved reversal label and can open without an entry label or candle history', async (t) => {
  const symbol = 'ARBUSDT';
  const cfg = { ...countertrendConfig, strategy: 'Шорт при DOWN на двух таймфреймах и отклонении выше порога.',
    customIndicators: [{ workspaceId: agentId, indicatorId: 'f7' }] };
  const { metrics, historySamples, countertrendExit } = countertrendPlan;
  const strategyPreparation = buildStrategyPreparation({ metrics, historySamples, countertrendExit }, { agentId, revision: 2, config: cfg });
  const timeframes = [['5m', 300_000], ['1h', 3_600_000]];
  const columns = timeframes.map(([timeframe]) => ({ id: `f7-${timeframe}`, name: 'F7', timeframe, legend: [{ value: -1, label: 'DOWN' }] }));
  const indicators = Object.fromEntries(columns.map(({ id }, index) => {
    const width = timeframes[index][1];
    return [id, { status: 'ready', value: -1, asOfMs: stamp, candleOpenTimeMs: stamp - stamp % width }];
  }));
  const requests = [];
  let setup = 'reversal';
  const f = fixture(t, {
    apiOrigin: 'https://cozy.example', strategyPreparation,
    readStrategyPine: async () => ({ screeners: [{ name: 'Скринер', selectionComplete: true, columns, rows: [{ symbol, indicators }] }] }),
    marketFetch: async (target, options) => {
      const url = new URL(target);
      requests.push({ url, options });
      const end = Number(url.searchParams.get('before'));
      const start = end - 60_000;
      return Response.json({ timeframe: '1m', start, end, candles: { [symbol]: [{ timestamp_open: start, event_time: end,
        is_closed: true, open_price: 10, high_price: 11, low_price: 9, close_price: 9.5, base_volume: 10, quote_volume: 95 }] } });
    },
    async decide(input, signal, { onToolCall }) {
      assert.deepEqual(input.screeners[0].rows[0].history, []);
      assert.deepEqual(input.pine.screeners[0].rows[0].indicators.map(({ value }) => value), [-1, -1]);
      if (requests.length === 0) {
        const reply = await onToolCall('cozy_closed_candles', { screener: 'Скринер', symbol, timeframe: '1m', limit: 1 }, { signal });
        assert.equal(reply.status, 'ready');
        assert.equal(reply.candles[0].close, 9.5);
      }
      assert.equal(input.reversalEntryCriteria, undefined);
      return { ...open, symbol, direction: 'short', setup, requiredMetrics: ['current_price', 'price_delta_per'] };
    },
  });
  const data = { ...countertrendContext(stamp, 2.076), config: cfg };
  data.market.rows[0].symbol = symbol;
  const blocked = await f.adapter.decide({ context: data, entriesAllowed: true });
  assert.equal(blocked.action, 'wait');
  assert.match(blocked.reason, /разворот.*не включён/iu);
  assert.equal(f.adapter.revalidateDecision(blocked), false);
  setup = null;
  const allowed = await f.adapter.decide({ context: data, entriesAllowed: true });
  assert.equal(allowed.action, 'open');
  assert.equal(allowed.setup, null);
  assert.equal(allowed.entryPriceDeltaPct, 2.076);
  assert.equal(f.adapter.revalidateDecision(allowed), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, '/api/candles/history');
  assert.equal(requests[0].options.credentials, 'omit');
});

test('ordinary reversal entries require an enabled rule in the current revision and prepared plan', async (t) => {
  const reversalEntryCriteria = 'Шорт на разворот при падении динамики ниже 80 после перегрева.';
  const cfg = { ...config, name: 'Разворот', entryCriteria: `Сначала проверить объём. ${reversalEntryCriteria}`,
    customParameters: [{ name: 'AllowReversal', value: 1, description: 'Включает описанный сценарий разворота.' }] };
  const spec = { metrics: ['current_price', 'market_din'], historySamples: 0 };
  const request = { ...context(stamp), config: cfg };
  for (const enabled of [false, true]) {
    const strategyPreparation = buildStrategyPreparation({ ...spec, ...(enabled && { reversalEntryCriteria }) },
      { agentId, revision: 2, config: cfg });
    const f = fixture(t, { strategyPreparation, decide(input) {
      assert.equal(input.reversalEntryCriteria, enabled ? reversalEntryCriteria : undefined);
      assert.equal(input.screeners[0].rows[0].metrics.market_din, 60);
      return { ...open, direction: 'short', setup: 'reversal', requiredMetrics: ['current_price', 'market_din'] };
    } });
    const result = await f.adapter.decide({ context: request, entriesAllowed: true });
    assert.equal(result.action, enabled ? 'open' : 'wait');
    assert.equal(f.adapter.revalidateDecision(result), enabled);
    const revised = { ...request, revision: 3 };
    assert.match((await f.adapter.decide({ context: revised, entriesAllowed: true })).reason, /ревизия/iu);
    assert.equal(f.adapter.revalidateDecision(result), false);
  }
});

test('checks the strategy stop each cycle after an hour without market data or model calls', async (t) => {
  const f = fixture(t, { strategyPreparation: countertrendPlan, decide: () => assert.fail('No rendered model turn') });
  const position = { symbol: 'ETHUSDT', positionIdx: 1, side: 'Buy', size: '2', ownerAgentId: agentId,
    entryPrice: '100', markPrice: '97', openedAtMs: stamp - 3_600_000, entryPriceDeltaPct: -3 };
  const account = { ready: true, environment: 'mainnet', positions: [position] };
  const args = { context: { agentId, revision: 2, config: countertrendConfig }, account, accountAsOfMs: stamp, entriesAllowed: false };
  f.setTime(stamp - 1);
  assert.equal((await f.adapter.decide({ ...args, accountAsOfMs: stamp - 1 })).action, 'wait');
  f.setTime(stamp);
  const first = await f.adapter.decide(args);
  assert.equal(f.adapter.accountRuleExits, true);
  assert.equal(first.action, 'close');
  assert.equal(first.positionIdx, 1);
  assert.equal(first.profitExit, undefined);
  assert.equal(f.adapter.revalidateAccountExit(first, { account, accountAsOfMs: stamp }), true);
  const recovered = { ...account, positions: [{ ...position, markPrice: '97.001' }] };
  assert.equal(f.adapter.revalidateAccountExit(first, { account: recovered, accountAsOfMs: stamp }), false);
  const reopened = { ...account, positions: [{ ...position, openedAtMs: position.openedAtMs + 1 }] };
  assert.equal(f.adapter.revalidateAccountExit(first, { account: reopened, accountAsOfMs: stamp }), false);
  f.setTime(stamp + 60_000);
  const next = await f.adapter.decide({ ...args, accountAsOfMs: stamp + 60_000 });
  assert.equal(next.action, 'close');
  assert.match(next.reason, /Стоп стратегии/u);
  assert.equal(f.calls.length, 0);
});

test('requires a computed countertrend exit rather than a model guess and verifies recovery on the executable path', async (t) => {
  const f = fixture(t, { strategyPreparation: countertrendPlan, decide: () => closing });
  const position = { symbol: 'ETHUSDT', positionIdx: 1, side: 'Buy', size: '2', ownerAgentId: agentId,
    entryPrice: '100', markPrice: '103', openedAtMs: stamp - 60_000, entryPriceDeltaPct: -4 };
  const account = { ready: true, environment: 'mainnet', positions: [position] };
  const args = { context: countertrendContext(stamp, -3), account, accountAsOfMs: stamp, entriesAllowed: false };
  const proofless = { ...account, positions: [{ ...position, entryPriceDeltaPct: undefined }] };
  const skipped = await f.adapter.decide({ ...args, account: proofless });
  assert.equal(skipped.action, 'wait');
  assert.equal(f.calls.length, 1);
  const ready = await f.adapter.decide(args);
  assert.equal(ready.action, 'close');
  assert.deepEqual(ready.profitExit, { targetNetPct: 2.8, roundTripFeePct: 0 });
  assert.equal(f.adapter.revalidateAccountExit(ready, { account, accountAsOfMs: stamp }), true);
  assert.equal(f.calls.length, 1);
});

test('a prepared strategy sends only planned evidence and refuses to use it after a revision change', async (t) => {
  const strategyPreparation = buildStrategyPreparation({ metrics: ['current_price'], historySamples: 0 }, {
    agentId, revision: 2, config,
  });
  const f = fixture(t, { strategyPreparation, decide: () => ({ ...open, action: 'wait', symbol: null,
    screener: null, direction: null, setup: null, requiredMetrics: [] }) });
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  assert.equal((await f.adapter.decide({ context: context(stamp + 10_000), entriesAllowed: true })).action, 'wait');
  assert.equal(f.calls.length, 1);
  const row = f.calls[0].input.screeners[0].rows[0];
  assert.deepEqual(row.metrics, { current_price: 10 });
  assert.deepEqual(row.history, []);
  assert.equal((await f.adapter.decide({ context: context(stamp + 10_000, { revision: 3 }), entriesAllowed: true })).action, 'wait');
  assert.equal(f.calls.length, 1);
});

test('a prepared strategy skips the model with no permitted entries and no positions', async (t) => {
  const strategyPreparation = buildStrategyPreparation({ metrics: ['current_price'], historySamples: 0 }, {
    agentId, revision: 2, config,
  });
  const f = fixture(t, { strategyPreparation });
  assert.equal((await f.adapter.decide({ context: context(stamp), entriesAllowed: false })).action, 'wait');
  assert.equal(f.creates, 0);
  assert.equal(f.calls.length, 0);
});

test('reports usage from the isolated transport and counts only actual decide calls', async (t) => {
  let nowMs = stamp;
  const events = [];
  const meter = (event) => events.push(['usage', event]);
  const usageEvent = { threadId: 'fresh-thread', turnId: 'turn-1', tokenUsage: { total: { totalTokens: 10 } } };
  const adapter = createAdapter({ agentId }, {
    now: () => nowMs, onUsage: meter,
    onModelAttempt: (...args) => { assert.deepEqual(args, []); events.push('attempt'); },
    createModel({ onUsage }) {
      assert.equal(onUsage, meter);
      events.push('create');
      return { async decide() { events.push('decide'); onUsage(usageEvent); return open; }, async close() {} };
    },
  });
  t.after(() => adapter.close());
  assert.equal(adapter.sample({ context: context(stamp) }), true);
  assert.equal((await adapter.decide({ purpose: 'preview', context: context(stamp) })).action, 'wait');
  assert.equal((await adapter.decide({ context: context(stamp), signal: AbortSignal.abort() })).action, 'wait');
  assert.deepEqual(events, []);
  nowMs = stamp + 10_000;
  assert.deepEqual(await adapter.decide({ context: context(nowMs, { price: 10.1, count: 61 }), entriesAllowed: true }), open);
  assert.deepEqual(events, ['create', 'attempt', 'decide', ['usage', usageEvent]]);
});

test('a telemetry observer cannot interfere with decisions or create unhandled rejections', async (t) => {
  for (const fail of [() => { throw new Error('test telemetry failure'); }, async () => { throw new Error('test telemetry rejection'); }]) {
    const steps = [];
    const adapter = createAdapter({ agentId }, {
      now: () => stamp, createModel: () => ({ async decide() { steps.push('decide'); return open; }, async close() {} }),
      onModelAttempt: () => { steps.push('attempt'); return fail(); },
    });
    t.after(() => adapter.close());
    await adapter.decide({ context: context(stamp), entriesAllowed: true });
    assert.deepEqual(steps, ['attempt', 'decide']);
  }
});

test('forwards current turn telemetry without changing the proposal or forcing evidence-free turns', async (t) => {
  const calls = [];
  let nowMs = stamp;
  const telemetry = { onModelStart: () => calls.push('start'), onModelUsage: (count) => calls.push(count) };
  const adapter = createAdapter({ agentId }, {
    now: () => nowMs, createModel: () => ({ async decide(_input, _signal, { onModelStart, onModelUsage }) {
      onModelStart(); onModelUsage(250); return open;
    }, async close() {} }),
  });
  t.after(() => adapter.close());
  warm(adapter);
  assert.equal((await adapter.decide({ ...telemetry, purpose: 'preview', context: context(stamp) })).action, 'wait');
  assert.deepEqual(calls, []);
  nowMs += 10_000;
  assert.deepEqual(await adapter.decide({ ...telemetry, context: context(nowMs, { price: 10.1, count: 61 }), entriesAllowed: true }), open);
  assert.deepEqual(calls, ['start', 250]);
});

test('the model completion time anchors decision freshness even if validation runs later', async (t) => {
  let modelLatency = 21_000;
  const f = fixture(t, { decide: () => { f.setTime(stamp + 10_000 + modelLatency); return open; } });
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const next = context(stamp + 10_000, { price: 10.1, count: 61 });
  next.market.rows[0].sources.frequency_feature = { asOfMs: stamp + 1_000, ageMs: 9_000, status: 'stale' };
  const result = await f.adapter.decide({ context: next, entriesAllowed: true });
  assert.deepEqual(result, open);
  f.setTime(stamp + 45_000);
  assert.equal(f.adapter.revalidateDecision(result), true);

  modelLatency += 1;
  f.setTime(stamp + 10_000);
  const late = await f.adapter.decide({ context: next, entriesAllowed: true });
  assert.deepEqual(late, open);
  const details = [];
  const onRejection = (detail) => { details.push(detail); };
  assert.equal(f.adapter.revalidateDecision(late, { onRejection }), false);
  assert.match(details[0], /моменту решения модели.*Динамика.*30[,.]001.*30/iu);
});

test('a bundled proposal uses only the model input even when a newer same-revision sample reverses', async (t) => {
  const f = fixture(t);
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const proposal = await f.adapter.decide({ context: context(stamp + 10_000, { price: 10.1, count: 61 }), entriesAllowed: true });
  assert.deepEqual(proposal, open);
  f.setTime(stamp + 11_000);
  f.adapter.sample({ context: context(stamp + 11_000, { price: 9.9, count: 1 }) });
  assert.equal(f.adapter.revalidateDecision(proposal), true);
  assert.equal(f.calls.length, 1);
  assert.equal('revalidateEntry' in f.adapter, false, 'the live adapter must not offer a fresh-market confirmation hook');
});

test('a strategy exit requires its cited market evidence at model completion, but not uncited dynamics', async (t) => {
  let delay = 25_001;
  const f = fixture(t, { decide: () => { f.setTime(stamp + delay); return closing; } });
  const position = { symbol: 'ETHUSDT', side: 'Buy', positionIdx: 1, size: '2', ownerAgentId: agentId };
  const data = context(stamp);
  data.market.rows[0].sources.prices = { asOfMs: stamp - 5_000, ageMs: 5_000, status: 'fresh' };
  data.market.rows[0].sources.frequency_feature = { asOfMs: stamp - 30_001, ageMs: 30_001, status: 'stale' };
  const args = { context: data, entriesAllowed: false, account: { ready: true, positions: [position] } };
  assert.equal(f.adapter.revalidateDecision(await f.adapter.decide(args)), false);
  f.setTime(stamp);
  delay--;
  assert.equal(f.adapter.revalidateDecision(await f.adapter.decide(args)), true);
});

test('isolated live adapter projects only core evidence and samples history without constructing the model', async (t) => {
  const f = fixture(t);
  assert.equal(f.adapter.liveDecisions, true);
  warm(f.adapter);
  assert.equal(f.creates, 0);
  f.setTime(stamp + 10_000);
  const result = await f.adapter.decide({ purpose: 'live', context: context(stamp + 10_000, { price: 10.1, count: 61 }),
    entriesAllowed: true, account: { ready: true, positions: [], apiKey: 'do-not-copy' }, signal: new AbortController().signal });
  assert.deepEqual(result, open);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.requiredMetrics), true);
  assert.equal(f.creates, 1);
  assert.equal(f.calls[0].input.entriesAllowed, true);
  assert.equal(f.calls[0].input.screeners[0].rows[0].history.length, 1);
  assert.doesNotMatch(JSON.stringify(f.calls[0].input), /rawSecrets|apiKey|do-not-copy|must-not-go-to-model|agentId/);
  assert.equal(f.adapter.revalidateDecision(result), true);
  assert.equal(f.adapter.revalidateDecision({ ...result }), false);
  f.adapter.sample({ context: context(stamp + 11_000, { revision: 3 }), nowMs: stamp + 11_000 });
  assert.equal(f.adapter.revalidateDecision(result), false);
});

test('never reuses a previously approved candidate after cancellation and never propagates provider errors', async (t) => {
  let fails = false;
  const f = fixture(t, { decide: () => { if (fails) throw new Error('do-not-copy'); return open; } });
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const stop = new AbortController();
  const args = { context: context(stamp + 10_000, { price: 10.1, count: 61 }), entriesAllowed: true, signal: stop.signal };
  const proposal = await f.adapter.decide(args);
  assert.equal(f.adapter.revalidateDecision(proposal), true);
  stop.abort();
  assert.equal(f.adapter.revalidateDecision(proposal), false);
  fails = true;
  const result = await f.adapter.decide({ ...args, signal: undefined });
  assert.equal(result.action, 'wait');
  assert.doesNotMatch(JSON.stringify(result), /do-not-copy/);
});

test('adapter explains failed prepared-decision checks without calling the model again', async (t) => {
  const f = fixture(t);
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const stop = new AbortController();
  const args = { context: context(stamp + 10_000, { price: 10.1, count: 61 }), entriesAllowed: true };
  const proposal = await f.adapter.decide({ ...args, signal: stop.signal });
  const details = [];
  const onRejection = (detail) => details.push(detail);
  const options = { onRejection };
  assert.equal(f.adapter.revalidateDecision(proposal, options), true);
  assert.deepEqual(details, []);
  assert.equal(f.adapter.revalidateDecision({ ...proposal }, options), false);
  stop.abort(new Error('private cancellation reason'));
  assert.equal(f.adapter.revalidateDecision(proposal, options), false);
  assert.equal(f.calls.length, 1);

  const currentProposal = await f.adapter.decide(args);
  f.adapter.sample({ context: context(stamp + 11_000, { revision: 3 }), nowMs: stamp + 11_000 });
  assert.equal(f.adapter.revalidateDecision(currentProposal, options), false);
  assert.equal(f.calls.length, 2);
  assert.equal(details.length, 3);
  assert.match(details[0], /исходн.*предложение/iu);
  assert.match(details[1], /проверка.*отменена/iu);
  assert.match(details[2], /версия стратегии.*изменилась/iu);
  assert.doesNotMatch(details.join(' '), /private cancellation reason|Направление подтверждено/);
});

test('invalid, unverified, preview, timed-out, and paused entries wait rather than becoming executable intents', async (t) => {
  let decision = { ...open, positionIdx: 0 };
  const f = fixture(t, { decide: () => decision });
  f.setTime(stamp + 10_000);
  const stale = context(stamp);
  stale.market.snapshotStatus = 'stale';
  assert.equal((await f.adapter.decide({ context: stale, entriesAllowed: true })).action, 'wait');
  assert.equal((await f.adapter.decide({ purpose: 'preview', context: context(stamp + 10_000), entriesAllowed: true })).action, 'wait');
  assert.equal(f.creates, 0);
  warm({ sample: (input) => f.adapter.sample({ ...input, nowMs: stamp }) });
  const current = context(stamp + 10_000, { price: 10.1, count: 61 });
  assert.equal((await f.adapter.decide({ context: current, entriesAllowed: true })).action, 'wait');
  decision = open;
  assert.equal((await f.adapter.decide({ context: current, entriesAllowed: false })).action, 'wait');
  assert.equal(f.calls.at(-1).input.entriesAllowed, false);
  const aborted = AbortSignal.abort();
  const before = f.calls.length;
  assert.equal((await f.adapter.decide({ context: current, entriesAllowed: true, signal: aborted })).action, 'wait');
  assert.equal(f.calls.length, before);
});

test('model failures keep distinct, safe journal explanations without another model request', async (t) => {
  const failure = (code) => () => { throw Object.assign(new Error('private upstream text'), { code }); };
  let answer;
  const f = fixture(t, { decide: () => answer() });
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const current = context(stamp + 10_000, { price: 10.1, count: 61 });
  const cases = [
    [failure('CODEX_TIMEOUT'), true, 'Модель не ответила за отведённое время.'],
    [failure('CODEX_INVALID_OUTPUT'), true, 'Не удалось прочитать ответ модели в ожидаемом формате.'],
    [failure('CODEX_TURN_FAILED'), true, 'Модель не завершила ответ.'],
    [failure('OTHER'), true, 'Не удалось получить ответ от модели.'],
    [() => undefined, true, 'Не удалось получить ответ от модели.'],
    [() => ({ action: 'open' }), true, 'Ответ модели получен, но не прошёл проверку формата или рыночных условий.'],
    [() => open, false, 'Риск-контроль не разрешил предложенный вход.'],
  ];
  for (const [result, entriesAllowed, reason] of cases) {
    answer = result;
    assert.deepEqual(await f.adapter.decide({ context: current, entriesAllowed }), {
      action: 'wait', symbol: null, screener: null, direction: null, setup: null, requiredMetrics: [], reason,
    });
  }
  assert.equal(f.calls.length, cases.length);
});

test('disconnect recovery uses the next snapshot once and announces the first valid answer', async (t) => {
  let nowMs = stamp;
  let creates = 0;
  const calls = [];
  const closed = [];
  const adapter = createAdapter({ agentId }, {
    now: () => nowMs,
    createModel() {
      const session = ++creates;
      return {
        async decide(input) {
          calls.push([session, input.screeners[0].rows[0].metrics.current_price]);
          if (session === 1) throw Object.assign(new Error('private upstream text'), { code: 'CODEX_SESSION_CLOSED' });
          return calls.length === 2 ? { action: 'open' } : open;
        },
        async close() { closed.push(session); },
      };
    },
  });
  t.after(() => adapter.close());
  warm(adapter);
  const decide = (step) => {
    nowMs = stamp + step * 10_000;
    return adapter.decide({ context: context(nowMs, { price: 10 + step / 10, count: 60 + step }), entriesAllowed: true });
  };

  const failed = await decide(1);
  assert.equal(failed.action, 'wait');
  assert.match(failed.reason, /Связь с Codex прервалась/u);
  assert.doesNotMatch(failed.reason, /private upstream text/);
  assert.deepEqual(calls, [[1, 10.1]]);
  assert.deepEqual(closed, []);
  const invalid = await decide(2);
  assert.equal(invalid.action, 'wait');
  assert.doesNotMatch(invalid.reason, /восстановлена/u);
  const recovered = await decide(3);
  assert.equal(recovered.action, 'open');
  assert.match(recovered.reason, /Связь с Codex восстановлена.*Направление подтверждено/u);
  assert.equal(adapter.revalidateDecision(recovered), true);
  assert.equal((await decide(4)).reason, open.reason);
  assert.deepEqual(calls, [[1, 10.1], [2, 10.2], [2, 10.3], [2, 10.4]]);
  assert.deepEqual(closed, [1]);
});

test('replaces a transport closed by timeout or cancellation on the next live cycle', { timeout: 2_000 }, async (t) => {
  for (const cancelled of [false, true]) await t.test(cancelled ? 'cancellation' : 'timeout', async (t) => {
    let nowMs = stamp;
    let creates = 0;
    let disconnect = false;
    let pineClosed = 0;
    const calls = [];
    const closed = [];
    const started = Promise.withResolvers();
    const stop = new AbortController();
    const readStrategyPine = Object.assign(async () => currentPine(nowMs), {
      clear() { assert.fail('The model reconnect must not clear Pine'); },
      close() { pineClosed++; },
    });
    const adapter = createAdapter({ agentId }, {
      now: () => nowMs,
      readStrategyPine,
      createModel() {
        const session = ++creates;
        return {
          get disconnected() { return session === 1 && disconnect; },
          async decide(input, signal) {
            calls.push([session, input.screeners[0].rows[0].metrics.current_price]);
            assert.equal(input.pine.screeners[0].rows[0].indicators[0].asOfMs, nowMs);
            if (session !== 1) return open;
            if (disconnect) throw Object.assign(new Error('test disconnect'), { code: 'CODEX_SESSION_CLOSED' });
            if (!cancelled) {
              disconnect = true;
              throw Object.assign(new Error('test timeout'), { code: 'CODEX_TIMEOUT' });
            }
            const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
            started.resolve();
            await aborted;
            disconnect = true;
            return open; // A late answer from the cancelled turn must never be accepted.
          },
          async close() { closed.push(session); },
        };
      },
    });
    t.after(() => adapter.close());
    adapter.sample({ context: pineContext(stamp) });
    nowMs += 10_000;
    const first = adapter.decide({ context: pineContext(nowMs, { price: 10.1, count: 61 }), entriesAllowed: true, signal: stop.signal });
    if (cancelled) {
      await started.promise;
      stop.abort();
    }
    const failed = await first;
    assert.equal(failed.action, 'wait');
    assert.equal(adapter.revalidateDecision(failed), false);
    if (!cancelled) assert.match(failed.reason, /отведённое время/u);
    assert.deepEqual(calls, [[1, 10.1]]);
    assert.deepEqual(closed, []);
    await new Promise(setImmediate);
    nowMs += 10_000;
    const recovered = await adapter.decide({ context: pineContext(nowMs, { price: 10.2, count: 62 }), entriesAllowed: true });
    assert.equal(recovered.action, 'open');
    assert.match(recovered.reason, /Связь с Codex восстановлена/u);
    assert.deepEqual(calls, [[1, 10.1], [2, 10.2]]);
    assert.deepEqual(closed, [1]);
    assert.equal(pineClosed, 0);
  });
});

test('closing the adapter while a disconnected model is retiring fences creation of a replacement', { timeout: 2_000 }, async () => {
  const retiring = Promise.withResolvers();
  const release = Promise.withResolvers();
  let creates = 0;
  let closes = 0;
  const adapter = createAdapter({ agentId }, {
    now: () => stamp,
    createModel() {
      creates++;
      return {
        async decide() { throw Object.assign(new Error('test disconnect'), { code: 'CODEX_SESSION_CLOSED' }); },
        async close() { closes++; retiring.resolve(); await release.promise; },
      };
    },
  });
  const args = { context: context(stamp), entriesAllowed: true };
  assert.match((await adapter.decide(args)).reason, /Связь с Codex прервалась/u);
  const next = adapter.decide(args);
  try {
    await retiring.promise;
    let closed = false;
    const stopping = adapter.close().then(() => { closed = true; });
    await new Promise(setImmediate);
    assert.equal(closed, false);
    release.resolve();
    await stopping;
    assert.equal((await next).action, 'wait');
    assert.equal(creates, 1);
    assert.equal(closes, 1);
  } finally {
    release.resolve();
    await adapter.close();
  }
});

test('the adapter preserves a wait explanation with unused trading fields and does not approve it for a trade', async (t) => {
  const answer = { ...open, action: 'wait', reason: ' Цена снизилась, но разворот ещё не подтвердился. ' };
  const f = fixture(t, { decide: () => answer });
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const result = await f.adapter.decide({ context: context(stamp + 10_000, { price: 10.1 }), entriesAllowed: true });
  assert.deepEqual(result, {
    action: 'wait', symbol: null, screener: null, direction: null, setup: null, requiredMetrics: [],
    reason: 'Цена снизилась, но разворот ещё не подтвердился.',
  });
  assert.equal(f.adapter.revalidateDecision(result), false);
  assert.equal(f.calls.length, 1);
});

test('closing is allowed while entries are paused only for a sane snapshot of the exact owned side', async (t) => {
  const strategyPreparation = buildStrategyPreparation({ metrics: ['current_price'], historySamples: 0 }, {
    agentId, revision: 2, config,
  });
  const f = fixture(t, { strategyPreparation, decide: () => ({ ...closing, setup: 'continuation' }) });
  const position = { symbol: 'ETHUSDT', side: 'Buy', positionIdx: 1, size: '2', markPrice: '10',
    ownerAgentId: agentId, entrySetup: 'continuation', apiSecret: 'do-not-copy' };
  const args = { context: context(stamp), entriesAllowed: false, account: { ready: true, positions: [position] } };
  assert.deepEqual(await f.adapter.decide(args), closing);
  assert.equal(f.calls[0].input.positions[0].direction, 'long');
  assert.doesNotMatch(JSON.stringify(f.calls[0].input), /ownerAgentId|apiSecret|do-not-copy/);
  for (const account of [undefined, { ready: false, positions: [position] }, { ready: true, positions: [{ ...position, ownerAgentId: 'other' }] },
    { ready: true, positions: [{ ...position, side: 'Sell', positionIdx: 2 }] }]) {
    assert.equal((await f.adapter.decide({ ...args, account })).action, 'wait');
  }
});

test('forwards cancellation and backgrounds continued sampling without overlapping model calls', async (t) => {
  let resolve;
  const f = fixture(t, { decide: () => new Promise((done) => { resolve = done; }) });
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const stop = new AbortController();
  const next = context(stamp + 10_000, { price: 10.1, count: 61 });
  const result = f.adapter.decide({ context: next, entriesAllowed: true, signal: stop.signal });
  await new Promise(setImmediate);
  assert.equal(f.calls.length, 1);
  f.adapter.sample({ context: context(stamp + 11_000, { price: 10.2, count: 62 }), nowMs: stamp + 11_000 });
  assert.equal((await f.adapter.decide({ context: next, entriesAllowed: true })).action, 'wait');
  assert.equal(f.calls.length, 1);
  stop.abort(new Error('private cancellation reason'));
  assert.equal((await result).action, 'wait');
  assert.equal(f.calls[0].signal.aborted, true);
  resolve(open);
  await new Promise(setImmediate);
  await f.adapter.close();
  assert.equal(f.closed, 1);
  assert.equal((await f.adapter.decide({ context: next, entriesAllowed: true })).action, 'wait');
  await f.adapter.close();
  assert.equal(f.closed, 1);
});

test('a revision change during a model turn fences that old turn even if the transport ignores cancellation', async (t) => {
  let complete;
  const f = fixture(t, { decide: () => new Promise((resolve) => { complete = resolve; }) });
  warm(f.adapter);
  f.setTime(stamp + 10_000);
  const pending = f.adapter.decide({ context: context(stamp + 10_000, { price: 10.1, count: 61 }), entriesAllowed: true });
  await new Promise(setImmediate);
  f.adapter.sample({ context: context(stamp + 11_000, { revision: 3 }), nowMs: stamp + 11_000 });
  assert.equal((await pending).action, 'wait');
  assert.equal(f.calls[0].signal.aborted, true);
  complete(open);
  assert.equal(f.adapter.sample({ context: context(stamp + 11_000), nowMs: stamp + 11_000 }), false);
});

const indicator = { workspaceId: 'c0ffee00-1000-4000-8000-000000000002', indicatorId: 'my-pine' };

function pineContext(at, options) {
  const request = context(at, options);
  return { ...request, config: { ...request.config, customIndicators: [indicator] } };
}

function currentPine(at, { selectionComplete = true, status = 'ready' } = {}) {
  return { screeners: [{ name: 'Скринер', configured: true, selectionComplete, complete: false,
    columns: [{ id: 'my-pine', name: 'Мой индикатор', timeframe: '1m', source: 'private-pine-source' }],
    rows: [{ symbol: 'ETHUSDT', indicators: { 'my-pine': {
      status, value: 0, asOfMs: at, candleOpenTimeMs: at - at % 60_000,
    } } }],
  }] };
}

test('selected Pine values reach the live model and the exact opening evidence stays current until broker validation', async (t) => {
  const at = stamp + 10_000;
  const result = currentPine(at);
  let valid = true;
  const readStrategyPine = async (input) => {
    assert.deepEqual(input, { agentId, revision: 2, references: [indicator], screeners: [{ name: 'Скринер', symbols: ['ETHUSDT'] }] });
    return result;
  };
  readStrategyPine.isCurrent = (receipt) => { assert.equal(receipt, result); return valid; };
  const f = fixture(t, { readStrategyPine });
  f.adapter.sample({ context: pineContext(stamp) });
  f.setTime(at);
  const proposal = await f.adapter.decide({ context: pineContext(at, { price: 10.1, count: 61 }), entriesAllowed: true });
  assert.equal(proposal.action, 'open');
  assert.notEqual(proposal.reason, open.reason, 'free text about local Pine is not published to Cozy');
  const input = f.calls[0].input;
  assert.equal(input.entriesAllowed, true);
  assert.deepEqual(input.pine.screeners[0].rows[0].indicators[0], {
    id: 'my-pine', status: 'ready', value: 0, asOfMs: at, candleOpenTimeMs: at - at % 60_000,
  });
  assert.doesNotMatch(JSON.stringify(input), /private-pine-source|workspaceId|indicatorId/);
  assert.equal(f.adapter.revalidateDecision(proposal), true);
  valid = false;
  assert.equal(f.adapter.revalidateDecision(proposal), false);
  valid = true;
  f.setTime(at + (60_000 - at % 60_000));
  assert.equal(f.adapter.revalidateDecision(proposal), false);
});

test('unavailable or partly loaded selections cannot open but still give the model data for owned positions', async (t) => {
  const at = stamp + 10_000;
  const requested = [];
  let pine = currentPine(at, { selectionComplete: false });
  let decision = open;
  const f = fixture(t, { readStrategyPine: async ({ screeners }) => { requested.push(screeners); return pine; }, decide: () => decision });
  f.adapter.sample({ context: pineContext(stamp) });
  f.setTime(at);
  const trade = { context: pineContext(at, { price: 10.1, count: 61 }), entriesAllowed: true };
  assert.equal((await f.adapter.decide(trade)).action, 'wait');
  assert.equal(f.calls[0].input.entriesAllowed, false);
  decision = closing;
  pine = undefined;
  const position = { symbol: 'ETHUSDT', side: 'Buy', positionIdx: 1, size: '2', ownerAgentId: agentId };
  const unlisted = { ...position, symbol: 'SOLUSDT' };
  const managed = await f.adapter.decide({ ...trade, account: { ready: true, positions: [unlisted, position] } });
  assert.equal(managed.action, 'close');
  assert.deepEqual(requested.at(-1), [{ name: 'Скринер', symbols: ['SOLUSDT', 'ETHUSDT'] }]);
  assert.equal(f.calls.at(-1).input.pine.status, 'unavailable');
  assert.equal(f.adapter.revalidateDecision(managed), true);
});

test('a revision without custom indicators clears the old selection and restores the original decision inputs', async (t) => {
  let clears = 0;
  const at = stamp + 10_000;
  const readStrategyPine = Object.assign(async () => currentPine(at), { clear: () => { clears++; } });
  const f = fixture(t, { readStrategyPine });
  f.adapter.sample({ context: pineContext(stamp) });
  f.setTime(at);
  const withPine = await f.adapter.decide({ context: pineContext(at, { price: 10.1, count: 61 }), entriesAllowed: true });
  assert.equal(withPine.action, 'open');
  f.adapter.sample({ context: context(at + 1_000, { revision: 3 }), nowMs: at + 1_000 });
  f.setTime(at + 10_000);
  const result = await f.adapter.decide({ context: context(at + 10_000, { revision: 3, price: 10.1, count: 61 }), entriesAllowed: true });
  assert.deepEqual(result, open);
  assert.equal(clears, 1);
  assert.equal(f.creates, 2);
  assert.equal(f.closed, 1);
  assert.equal('pine' in f.calls[1].input, false);
});

test('all supported outputs of a strategy reach the model without truncating the opening evidence', async (t) => {
  const at = stamp + 10_000;
  const pine = currentPine(at);
  const scope = pine.screeners[0];
  const plots = Array.from({ length: 64 }, (_, index) => ({
    id: `pine_${String(index).padStart(40, '0')}`,
    name: `Индикатор ${index + 1} · ${'Значение '.repeat(16)}`,
    timeframe: '1m',
  }));
  scope.columns = plots;
  scope.rows[0].indicators = Object.fromEntries(plots.map(({ id }) => [id, scope.rows[0].indicators['my-pine']]));
  const market = pineContext(at, { price: 10.1, count: 61 });
  const named = Array.from({ length: 8 }, (_, index) => `Выборка ${index + 1}`);
  market.config = { ...market.config, screenerConfigs: named.map((name) => ({ name, config: config.screenerConfig })) };
  market.markets = named.map((name) => ({ name, market: market.market }));
  const before = pineContext(stamp);
  before.config = market.config;
  before.markets = named.map((name) => ({ name, market: before.market }));
  const f = fixture(t, { readStrategyPine: async () => ({ screeners: named.map((name) => ({ ...scope, name })) }),
    decide: () => ({ ...open, screener: named[0] }),
  });
  f.adapter.sample({ context: before });
  f.setTime(at);
  const result = await f.adapter.decide({ context: market, entriesAllowed: true });
  assert.equal(f.calls[0].input.pine.columns.length, 64);
  assert.equal('columns' in f.calls[0].input.pine.screeners[0], false);
  assert.equal(result.action, 'open');
});

const scaleIn = { maxAdds: 2, notionalUsdt: 6, cooldownSeconds: 30 };
const addLimits = { maxPositions: 1, maxTotalNotionalUsdt: 60, entryNotionalUsdt: 20, scaleIn };
const addConfig = { ...config, name: 'Позиция', limits: addLimits };
const tracked = { ...restingPosition, openedAtMs: stamp - 120_000, entryPrice: '9.95', markPrice: '10', notionalUsdt: '40',
  scaleIn: { revision: 2, adds: 1, lastFillAtMs: stamp - 30_000, firstEntryPrice: '10' } };
const increase = { ...open, action: 'increase', setup: null, requiredMetrics: ['current_price'] };
const addArgs = { context: restingContext(2, addConfig), account: { ...restingAccount, positions: [tracked] },
  accountAsOfMs: stamp, entriesAllowed: true, openingsAllowed: false };

test('only an opted-in revision can increase a matched slot at capacity and models see no private ledger fields', async (t) => {
  const schemas = [];
  let answer = increase;
  const f = fixture(t, { inspectSchema: (schema) => schemas.push(schema), decide: () => answer });
  const position = { ...tracked, scaleIn: { ...tracked.scaleIn, tradeId: 'private-trade' } };
  const current = { ...addArgs, account: { ...addArgs.account, positions: [position] } };
  const proposal = await f.adapter.decide({ ...current,
    exposure: { reservedNotionalUsdt: '5.1', remainingNotionalUsdt: '14.9', accountId: 'private-account' } });
  assert.equal(proposal.action, 'increase');
  assert.equal(proposal.positionIdx, 1);
  assert.equal(f.adapter.revalidateDecision(proposal, current), true);
  assert.equal(f.adapter.revalidateDecision(proposal, addArgs), false, 'the original trade ID must still match');
  const blocked = { ...position, scaleIn: { ...position.scaleIn, blocked: true } };
  assert.equal(f.adapter.revalidateDecision(proposal, { ...current, account: { ...current.account, positions: [blocked] } }), false);
  assert(schemas[0].properties.action.enum.includes('increase'));
  const { input } = f.calls[0];
  assert.equal(input.entriesAllowed, true);
  assert.equal(input.openingsAllowed, false);
  assert.deepEqual(input.positions[0].scaleIn, tracked.scaleIn);
  assert.deepEqual(input.config.limits.scaleIn, scaleIn);
  assert.deepEqual(input.exposure, { reservedNotionalUsdt: '5.1', remainingNotionalUsdt: '14.9' });
  assert.doesNotMatch(JSON.stringify(input), /private-trade|private-account/);
  answer = { ...increase, action: 'open', direction: 'short' };
  assert.equal((await f.adapter.decide(addArgs)).action, 'wait');
  answer = increase;
  assert.equal((await f.adapter.decide({ ...addArgs, context: restingContext(3, { ...addConfig, limits: {} }) })).action, 'wait');
  assert.deepEqual(schemas.at(-1), decisionOutputSchema);
});

test('increase requires proof for the precise side and revision, a free order slot, available step and cooldown', async (t) => {
  let answer = increase;
  const f = fixture(t, { inspectSchema() {}, decide: () => answer });
  const evaluate = async (positions, extra) => (await f.adapter.decide({ ...addArgs,
    account: { ...addArgs.account, positions }, ...extra })).action;
  assert.equal(await evaluate([tracked]), 'increase');
  const malformed = { ...tracked, positionIdx: 2, size: '0' };
  const exact = await f.adapter.decide({ ...addArgs, account: { ...addArgs.account, positions: [malformed, tracked] } });
  assert.equal(exact.positionIdx, 1, 'a skipped invalid slot cannot supply the position index');
  for (const patch of [{ ownerAgentId: 'foreign' }, { side: 'Sell', positionIdx: 2 }, { size: '0' }, { scaleIn: undefined },
    ...[{ revision: 1 }, { adds: 2 }, { lastFillAtMs: stamp - 29_999 }, { blocked: true }].map((alter) => ({
      scaleIn: { ...tracked.scaleIn, ...alter },
    }))]) assert.equal(await evaluate([{ ...tracked, ...patch }]), 'wait', JSON.stringify(patch));
  assert.equal(await evaluate([tracked, tracked]), 'wait');
  assert.equal(await evaluate([tracked, { ...tracked, positionIdx: 0 }]), 'wait');
  assert.equal(await evaluate([tracked], { manualScopes: [restingPosition] }), 'wait');
  assert.equal(await evaluate([tracked], { accountAsOfMs: stamp - 5_001 }), 'wait');
  assert.equal(await evaluate([tracked], { entriesAllowed: false }), 'wait');
  assert.equal(await evaluate([tracked], { account: { ...addArgs.account, orders: [{ ...restingPosition, open: true }] } }), 'wait');
  assert.equal(await evaluate([tracked], { context: { ...addArgs.context, market: context(stamp, { count: 9 }).market } }), 'wait');
  for (const change of [{ direction: 'short' }, { requiredMetrics: ['market_din'] }, { setup: 'reversal' },
    { requiredMetrics: ['current_price', 'not_a_metric'] }, { positionIdx: 1 }, { action: 'open' }]) {
    answer = { ...increase, ...change };
    assert.equal(await evaluate([tracked], { openingsAllowed: true }), 'wait', JSON.stringify(change));
  }
});

test('resting increases use the configured size and recheck the complete entry evidence', async (t) => {
  const args = { ...addArgs, context: restingContext(2, { ...restingConfig, limits: addLimits }) };
  let answer = { ...increase, limitOrder: { ...passiveEntry.limitOrder, quantity: null }, orderId: null };
  const f = fixture(t, { inspectSchema() {}, decide: () => answer });
  const proposal = await f.adapter.decide(args);
  assert.equal(proposal.action, 'increase');
  assert.deepEqual(proposal.limitOrder, { price: '9.5', timeInForce: 'PostOnly' });
  assert.equal(f.adapter.revalidateDecision(proposal, args), true);
  assert.equal(f.adapter.revalidateDecision(proposal, { ...args, account: { ...args.account, positions: [] } }), false);
  answer = { ...answer, limitOrder: passiveEntry.limitOrder };
  assert.equal((await f.adapter.decide(args)).action, 'wait');
  answer = { ...increase, limitOrder: null, orderId: null };
  const old = structuredClone(args);
  old.context.market.rows[0].sources.frequency_feature = { asOfMs: stamp - 30_000, ageMs: 30_000, status: 'fresh' };
  const delayed = fixture(t, { inspectSchema() {}, decide() { delayed.setTime(stamp + 1); return answer; } });
  const late = await delayed.adapter.decide(old);
  assert.equal(late.action, 'increase');
  assert.equal(delayed.adapter.revalidateDecision(late, old), false);
});

test('countertrend increases require another valid signal and cannot reset the original deviation, stop or clock', async (t) => {
  const active = { ...countertrendConfig, limits: addLimits, customParameters: [
    ...countertrendConfig.customParameters, ...restingConfig.customParameters,
  ] };
  const { metrics, historySamples, countertrendExit } = countertrendPlan;
  const strategyPreparation = buildStrategyPreparation({ metrics, historySamples, countertrendExit },
    { agentId, revision: 2, config: active });
  const position = { ...tracked, entryPriceDeltaPct: -2 };
  let answer = increase;
  const f = fixture(t, { strategyPreparation, inspectSchema() {}, decide: () => answer });
  const args = (patch, deviation = -3) => ({ ...addArgs, context: { ...countertrendContext(stamp, deviation), config: active },
    account: { ...addArgs.account, positions: [{ ...position, ...patch }] } });
  const result = await f.adapter.decide(args());
  assert.equal(result.action, 'increase');
  assert.deepEqual(result.requiredMetrics, ['current_price', 'price_delta_per']);
  assert.equal(result.entryPriceDeltaPct, undefined);
  assert.equal(f.adapter.revalidateDecision(result, args()), true);
  assert.equal(f.adapter.revalidateDecision(result, args({ markPrice: '9.8' })), false);
  assert.equal(f.adapter.revalidateDecision(result, args({ markPrice: '10.1' })), false);
  for (const deviation of [-1.999, 3]) assert.equal((await f.adapter.decide(args({}, deviation))).action, 'wait');
  for (const patch of [{ markPrice: '9.8' }, { entryPriceDeltaPct: undefined }, { openedAtMs: stamp - 86_400_000 }]) {
    assert.equal((await f.adapter.decide(args(patch))).action, 'wait');
  }
  answer = { ...increase, limitOrder: { price: '9.8', quantity: null, timeInForce: 'GTC' } };
  assert.equal((await f.adapter.decide(args())).action, 'wait');
  answer = { ...answer, limitOrder: { ...answer.limitOrder, price: '9.800000000000000001' } };
  assert.equal((await f.adapter.decide(args())).action, 'increase');
  const stop = await f.adapter.decide(args({ markPrice: '9.8', openedAtMs: stamp - 3_600_000 }));
  assert.equal(stop.action, 'close');
  assert.equal(stop.profitExit, undefined);
  assert.equal((await f.adapter.decide(args({ markPrice: '10.1' }))).action, 'close');
});

test('at dispatch an ordinary increase rechecks the age of the signal and its uncited screener filter', async (t) => {
  const f = fixture(t, { inspectSchema() {}, decide: () => increase });
  for (const name of ['prices', 'frequency_feature']) {
    f.setTime(stamp);
    const args = structuredClone(addArgs);
    args.context.market.rows[0].sources[name] = { asOfMs: stamp - 29_000, ageMs: 29_000, status: 'fresh' };
    const proposal = await f.adapter.decide(args);
    assert.equal(proposal.action, 'increase');
    const verify = (delay) => {
      f.setTime(stamp + delay);
      return f.adapter.revalidateDecision(proposal, { ...args, atDispatch: true, accountAsOfMs: stamp + delay });
    };
    assert.equal(verify(1_000), true, name);
    assert.equal(verify(1_001), false, name);
  }
});

test('a newly triggered countertrend exit on another managed slot takes priority over an increase', async (t) => {
  const active = { ...countertrendConfig, limits: { ...addLimits, maxPositions: 2 } };
  const { metrics, historySamples, countertrendExit } = countertrendPlan;
  const strategyPreparation = buildStrategyPreparation({ metrics, historySamples, countertrendExit },
    { agentId, revision: 2, config: active });
  const f = fixture(t, { strategyPreparation, inspectSchema() {}, decide: () => increase });
  const position = { ...tracked, entryPriceDeltaPct: -2 };
  const other = { ...position, symbol: 'BTCUSDT', openedAtMs: stamp - 3_600_000 };
  const account = (patch) => ({ ...addArgs.account, positions: [position, { ...other, ...patch }] });
  const args = { ...addArgs, context: { ...countertrendContext(stamp, -3), config: active }, account: account() };
  const proposal = await f.adapter.decide(args);
  assert.equal(proposal.action, 'increase');
  const verify = (decision, patch) => f.adapter.revalidateDecision(decision, {
    account: account(patch), atDispatch: true, accountAsOfMs: stamp,
  });
  assert.equal(verify(proposal, {}), true);
  assert.equal(verify(proposal, { markPrice: '9.8' }), false);
  assert.equal(verify(proposal, { markPrice: '10.1' }), false);
  assert.equal(verify(proposal, { ownerAgentId: 'other', markPrice: '9.8' }), true);
  const manual = await f.adapter.decide({ ...args, manualScopes: [other] });
  assert.equal(verify(manual, { markPrice: '9.8' }), true);
});
