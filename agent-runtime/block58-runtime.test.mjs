import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessBlock58Recovery, createBlock58Runtime, readClosedBlock58Candles, unchangedRecoveryEvidence } from './block58-runtime.mjs';
import { block58Observation, decideBlock58 } from './block58-strategy.mjs';
import { openStrategyState } from './strategy-state.mjs';
import { buildStrategyPreparation } from './decisions/strategy-preparation.mjs';

const slot = { symbol: 'ETHUSDT', positionIdx: 0 };
const entry = { ...slot, side: 'Buy', size: '0.02', entryPrice: '3000', openedAtMs: 1_800_000_000_000,
  protection: { takeProfit: '0', stopLoss: '0', trailingStop: '0' } };
const empty = { complete: true, positions: [], orders: [], outcomes: [], executions: [] };

test('a same-size close and reopen cannot inherit the original trade', () => {
  const known = [{ action: 'enter', decisionId: 'original', orderId: 'entry' }];
  const evidence = { ...empty, positions: [entry], executions: [
    { orderId: 'manual-close', side: 'Sell', at: entry.openedAtMs + 1 },
    { orderId: 'manual-reopen', side: 'Buy', at: entry.openedAtMs + 2 },
  ] };
  assert.deepEqual(assessBlock58Recovery(slot, evidence, known, { trade: { entryDecisionId: 'original' } }),
    { status: 'manual_hold', reason: 'manual_execution' });
});

test('a proved manual flat close can retire the trade but cannot award a take-profit', () => {
  const evidence = { ...empty, executions: [{ orderId: 'manual-close', side: 'Sell' }] };
  assert.deepEqual(assessBlock58Recovery(slot, evidence, [], { trade: { entryDecisionId: 'original', frozen: { side: 'Buy' } } }),
    { status: 'ready', manualClosed: true });
  assert.deepEqual(assessBlock58Recovery(slot, { ...evidence, complete: false }, [], {}),
    { status: 'manual_hold', reason: 'coverage_gap' });
});

test('final proof detects same-id amended orders and exchange-side protection changes', () => {
  const order = { ...slot, orderId: 'tp', price: '3005', quantity: '0.02' };
  const before = { ...empty, positions: [entry], orders: [order] };
  assert.equal(unchangedRecoveryEvidence(slot, before, structuredClone(before)), true);
  assert.equal(unchangedRecoveryEvidence(slot, before, { ...before, orders: [{ ...order, price: '3010' }] }), false);
  assert.equal(unchangedRecoveryEvidence(slot, before, { ...before, positions: [{ ...entry, protection: { stopLoss: '2900' } }] }), false);
});

test('closed candle recovery pages through the full Block 58 window and reports a hole', async () => {
  const end = 1_800_000_000_000, five = 300_000;
  const start = end - 120 * five;
  const ranges = [];
  const result = await readClosedBlock58Candles({ start, end, readPage: async (before, limit) => {
    ranges.push([before, limit]);
    return { complete: before !== end, candles: Array.from({ length: limit }, (_, index) => ({
      time: before - (limit - index) * five, high: 3050, low: 2950,
    })) };
  } });
  assert.deepEqual(ranges, [[start + 60 * five, 60], [end, 60]]);
  assert.equal(result.complete, false);
  assert.equal(result.candles.length, 60);
  assert.equal(result.candles.at(-1).closeAt, start + 60 * five);
});

test('a lost entry response recovers the same SQLite trade and later manual replacement holds the slot', async (t) => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'strategy-restart-'));
  const agentId = 'c0ffee00-1000-4000-8000-000000000001';
  const runId = 'c0ffee00-1000-4000-8000-000000000002';
  const origin = 'https://cozy.example';
  const identity = { cozyOrigin: origin, agentId, accountFingerprint: 'verified-hash', environment: 'mainnet', positionMode: 'oneWay' };
  const scope = { ...slot, strategyId: 'block58', market: 'linear' };
  let time = 1_800_000_000_001;
  const five = 300_000;
  let observed = { ...empty, positionMode: 'oneWay', accountFingerprint: identity.accountFingerprint };
  const broker = { async strategyEvidence({ intents }) {
    return { ...observed, asOfMs: time, outcomes: intents.flatMap((intent) =>
      observed.outcomes.filter(({ decisionId }) => decisionId === intent.decisionId)) };
  } };
  const config = { mode: 'trade', environment: 'mainnet', customIndicators: [{ workspaceId: agentId, indicatorId: 'block58' }],
    screenerConfigs: [{ name: 'B58 ETHUSDT', config: { exchange: 'bybit', market: 'linear', timeframe: 5, symbols: ['ETHUSDT'] } }],
    customParameters: Object.entries({ OrderQtyEth: 0.02, ZoneLifeBars: 120, TakeInsideAtr: 0.5,
      TakeOutsideAtr: 2, StopAtr: 2.5, MaxEntriesPerSide: 2, AllowRestingLimits: 1 }).map(([name, value]) => ({ name, value })) };
  let mismatchedSignal = false;
  let zoneState = 1;
  let direction = 1;
  const getPine = ({ screeners }) => {
    const now = Math.floor(time / five) * five;
    const plots = Object.entries({ B58_BAR_CLOSE_MS: now, B58_STATE: zoneState, B58_SIGNAL: direction, B58_ZONE_BORN_MS: now,
      B58_TOP_5M: 3000, B58_BOTTOM_5M: 2995, B58_ATR_5M: 5, B58_OUTSIDE: 1 });
    return { screeners: screeners.map(({ name }) => ({ name, configured: true, complete: true, selectionComplete: true,
      columns: plots.map(([plotId]) => ({ id: plotId, name: `BullBear · ${plotId}`, timeframe: '5m',
        reference: { ...config.customIndicators[0], plotId,
          ...(mismatchedSignal && plotId === 'B58_SIGNAL' && { indicatorId: 'another-indicator' }) } })), rows: [{ symbol: 'ETHUSDT',
        indicators: Object.fromEntries(plots.map(([name, value]) => [name, { value, status: 'ready', asOfMs: time, candleOpenTimeMs: now }])) }] })) };
  };
  getPine.fingerprint = () => 'verified-pine-definition';
  getPine.isCurrent = () => true;
  const make = ({ created = false } = {}) => {
    const store = openStrategyState({ runtimeDir, identity, allowInitialize: created, now: () => time });
    const runtime = createBlock58Runtime({ agentId, broker, store, origin,
      plan: buildStrategyPreparation({ metrics: ['current_price'], historySamples: 0, strategyState: { kind: 'block58', version: 1 } },
        { agentId, revision: 1, config }), getPine, mode: 'oneWay', block58Observation, decideBlock58 });
    return { store, runtime };
  };
  let current = make({ created: true });
  t.after(() => { current.runtime.close(); rmSync(runtimeDir, { recursive: true, force: true }); });
  const publications = [];
  const reconcile = (commandVersion) => current.runtime.reconcile({ control: { runId, revision: 1, commandVersion }, config,
    manualScopes: [], valid: () => true, publish: async (status) => publications.push(status) });
  const decide = (entriesAllowed = true) => current.runtime.decide({ config, revision: 1, context: { revision: 1, config }, entriesAllowed,
    sourceAllowed: true, now: () => time, valid: () => true, signal: new AbortController().signal });
  await reconcile(1);
  assert.equal(await decide(), null);
  time += five;
  await reconcile(1);
  mismatchedSignal = true;
  assert.equal(await decide(), null);
  mismatchedSignal = false;
  assert.equal(await decide(false), null);
  zoneState = -1;
  direction = 0;
  assert.equal(await decide(), null);
  zoneState = 1;
  direction = -1;
  assert.equal(await decide(), null);
  direction = 1;
  const plan = await decide();
  assert.equal(plan?.proposal.action, 'enter');
  assert.equal(plan.verifyPine(), true);
  const intent = current.runtime.stage(plan.scope, plan.proposal);
  assert.equal(intent.staged, true);
  assert.equal(plan.verifyPine(), true);
  current.runtime.close();
  current = make();
  observed.outcomes = [{ decisionId: intent.decisionId, status: 'unknown', filledQuantity: '0' }];
  time += 5;
  await reconcile(2);
  assert.equal(await decide(), null);
  assert.equal(current.store.getIntents(scope).length, 1);
  assert.equal(current.store.getIntents(scope)[0].decisionId, intent.decisionId);
  const execution = { execId: 'entry-execution', orderId: 'entry-order', orderLinkId: 'entry-link', side: 'Buy',
    qty: '0.02', price: '2999.99', at: time };
  observed = { ...observed, positions: [{ ...entry, entryPrice: '2999.99', openedAtMs: time }], executions: [execution],
    outcomes: [{ decisionId: intent.decisionId, orderId: 'entry-order', orderLinkId: 'entry-link', status: 'filled',
      accepted: true, filledQuantity: '0.02', executions: [execution] }] };
  await reconcile(2);
  const recovered = current.store.getScope(scope);
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.state.trade.entryDecisionId, intent.decisionId);
  assert.equal(recovered.state.trade.entryAveragePrice, '2999.99');
  assert.equal(recovered.state.zone.sides.Buy.accepted, 1);
  await reconcile(2);
  assert.equal(current.store.getScope(scope).state.zone.sides.Buy.accepted, 1);
  const report = JSON.parse(readFileSync(join(runtimeDir, 'strategy/status/recovery.json'), 'utf8'));
  assert.equal(report.recovery.phase, 'ready');
  observed.orders = [{ ...slot, orderId: 'manual-replacement', price: '3030' }];
  await reconcile(3);
  assert.equal(publications.at(-1).scopes[0].status, 'manual_hold');
  assert.equal(current.store.getScope(scope).state.trade.entryDecisionId, intent.decisionId);
  assert.equal(await decide(), null);
});
