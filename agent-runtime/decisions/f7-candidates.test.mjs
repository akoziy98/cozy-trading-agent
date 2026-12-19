import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAdapter } from './live-adapter.mjs';
import { buildStrategyPreparation, loadStrategyPreparation } from './strategy-preparation.mjs';

const agentId = 'c0ffee00-1000-4000-8000-000000000001';
const workspaceId = 'c0ffee00-1000-4000-8000-000000000002';
const nowMs = 1_796_304_889_000;
const references = ['fast', 'slow'].map((indicatorId) => ({ indicatorId, workspaceId }));
const config = { mode: 'trade', environment: 'mainnet', name: 'F7', strategy: 'Signed deviation',
  customIndicators: references, customParameters: [{ name: 'MinEntryDeviationPct', value: 2, description: 'Threshold' },
    { name: 'RecoveryTargetPct', value: 70, description: 'Recovery' }],
  screenerConfigs: [{ name: 'Prices', config: { filters: [{ metric: 'market_din', min: 10 }] } }] };
const target = { agentId, revision: 1, config };
const spec = { metrics: ['current_price', 'price_delta_per', 'market_din'], historySamples: 0,
  countertrendExit: { stopAfterSeconds: 3600, profitableAfterSeconds: 86400,
    minEntryParameter: 'MinEntryDeviationPct', recoveryParameter: 'RecoveryTargetPct' },
  countertrendEntry: { kind: 'f7', fastIndicatorId: 'fast', slowIndicatorId: 'slow' } };
const source = { asOfMs: nowMs, ageMs: 0, status: 'fresh' };
const marketRow = (symbol, delta = -2, activity = 10) => ({ symbol,
  metrics: { current_price: 10, price_delta_per: delta, market_din: activity },
  sources: { prices: source, price_window: source, frequency_feature: source } });
const open = { action: 'open', screener: 'Prices', symbol: 'LATEUSDT', direction: 'long', setup: null,
  requiredMetrics: ['current_price', 'price_delta_per'], reason: 'Confirmed' };
const owned = { symbol: 'OWNUSDT', ownerAgentId: agentId, positionIdx: 1, side: 'Buy', size: '1' };

function fixture(t, { rows = [marketRow(open.symbol)], answer = open, amend, account, active = target } = {}) {
  const market = { schemaVersion: 1, snapshotId: 'generation', asOfMs: nowMs, snapshotStatus: 'fresh',
    page: { offset: 0, total: rows.length, limit: rows.length, nextOffset: null }, rows,
    rowMetricSources: { current_price: 'prices', price_delta_per: 'price_window', market_din: 'frequency_feature' } };
  const context = { ...active, market, markets: [{ name: 'Prices', market }] };
  const calls = [], inputs = [];
  let current = true, time = nowMs;
  const receipts = new Set();
  const readStrategyPine = async ({ screeners }, options) => {
    const scan = options.allowFormingUpdates === true;
    calls.push({ scan, symbols: screeners.flatMap(({ symbols }) => symbols) });
    const output = { screeners: screeners.map(({ name, symbols }) => {
      const columns = references.map((ref, i) => ({ id: ref.indicatorId, name: 'F7', timeframe: i ? '1h' : '5m',
        reference: { ...ref, plotId: 'F7' } }));
      const rows = symbols.map((symbol) => ({ symbol, indicators: Object.fromEntries(columns.map(({ id }, index) => {
        const duration = index ? 3_600_000 : 300_000;
        return [id, { status: 'ready', value: 1, asOfMs: nowMs, candleOpenTimeMs: nowMs - nowMs % duration }];
      })) }));
      const scope = { name, selectionComplete: true, columns, rows, complete: true, configured: true };
      amend?.(scope, scan, options);
      return scope;
    }) };
    if (!scan) receipts.add(output);
    return output;
  };
  readStrategyPine.isCurrent = (response) => current && receipts.has(response);
  readStrategyPine.isColumnCurrent = () => current;
  const adapter = createAdapter({ agentId }, { now: () => time, readStrategyPine,
    strategyPreparation: buildStrategyPreparation(spec, active),
    createModel: () => ({ decide(input) { inputs.push(input); return structuredClone(answer); }, close() {} }) });
  t.after(() => adapter.close());
  const decide = (extra) => adapter.decide({ context, account, accountAsOfMs: nowMs, entriesAllowed: true, ...extra });
  return { decide, adapter, calls, inputs, invalidate() { current = false; }, advance(ms) { time += ms; } };
}

test('F7 requires both configured indicator IDs and the active countertrend parameters on build and load', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'cozy-f7-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const path = join(tmp, 'plan.json');
  const plan = buildStrategyPreparation(spec, target);
  await writeFile(path, JSON.stringify(plan));
  assert(Object.isFrozen((await loadStrategyPreparation(path, target)).countertrendEntry));
  assert.throws(() => buildStrategyPreparation({ ...spec, countertrendExit: undefined }, target), /countertrendExit/u);
  for (const slowIndicatorId of ['fast', 'unknown']) {
    const countertrendEntry = { ...spec.countertrendEntry, slowIndicatorId };
    assert.throws(() => buildStrategyPreparation({ ...spec, countertrendEntry }, target), /indicator/iu);
    await writeFile(path, JSON.stringify({ ...plan, countertrendEntry }));
    await assert.rejects(loadStrategyPreparation(path, target), /indicator/iu);
  }
  assert.throws(() => buildStrategyPreparation(spec, { ...target, config: { ...config,
    customParameters: [...config.customParameters, config.customParameters[0]] } }), /MinEntryDeviationPct/);
});

test('scans all fresh filter matches before bounding the prompt and strictly reconfirms the late match', async (t) => {
  const rows = Array.from({ length: 122 }, (_, i) => marketRow(`X${i}USDT`, -3));
  rows.push(marketRow('SMALLUSDT', -1.99), marketRow('FILTEREDUSDT', -6, 9), marketRow(open.symbol));
  rows[0].sources.price_window = { ...source, asOfMs: nowMs - 30_001 };
  const f = fixture(t, { rows, amend(scope) {
    for (const row of scope.rows) if (row.symbol !== open.symbol) row.indicators.slow.value = -1;
  } });
  const result = await f.decide();
  assert.equal(result.action, 'open');
  assert.equal(result.entryPriceDeltaPct, -2);
  assert.deepEqual(f.calls.filter((call) => call.scan).flatMap(({ symbols }) => symbols),
    [...rows.slice(1, 122), rows.at(-1)].map(({ symbol }) => symbol));
  assert.deepEqual(f.calls.at(-1), { scan: false, symbols: [open.symbol] });
  assert.deepEqual(f.inputs[0].screeners[0].rows.map((row) => row.symbol), [open.symbol]);
  assert.equal(f.adapter.revalidateDecision(result), true);
  f.invalidate();
  assert.equal(f.adapter.revalidateDecision(result), false);
});

test('ranks both sides by absolute deviation after screening and preserves owned rows first', async (t) => {
  const rows = Array.from({ length: 120 }, (_, i) => marketRow(`X${i}USDT`, -2 - i / 100));
  rows.push(marketRow(owned.symbol, 0), marketRow(open.symbol, 5));
  const f = fixture(t, { rows, answer: { ...open, direction: 'short' },
    account: { ready: true, environment: 'mainnet', positions: [owned] }, amend(scope) {
      for (const row of scope.rows) if (row.symbol === open.symbol) row.indicators.slow.value = row.indicators.fast.value = -1;
    } });
  assert.equal((await f.decide()).action, 'open');
  const sent = f.inputs[0].screeners[0].rows.map(({ symbol }) => symbol);
  assert.equal(sent.length, 12);
  assert.deepEqual(sent.slice(0, 3), [owned.symbol, open.symbol, 'X119USDT']);
});

test('missing, ambiguous, stale, misidentified and contradictory Pine cannot pass either stage', async (t) => {
  for (const scanOnly of [true, false]) for (const change of [
    (s) => { s.rows[0].indicators.fast.status = 'waiting-data'; },
    (s) => { s.rows[0].indicators.slow.asOfMs -= 90_001; },
    (s) => { s.rows[0].indicators.fast.candleOpenTimeMs -= 300_000; },
    (s) => { s.rows[0].indicators.fast.value = 0; },
    (s) => { s.rows[0].indicators.slow.value = -1; },
    (s) => { s.rows[0].indicators.slow.value = s.rows[0].indicators.fast.value = -1; },
    (s) => { s.columns[0].reference.plotId = 'other'; },
    (s) => { s.columns[1].reference.workspaceId = agentId; },
    (s) => { s.columns[0].timeframe = '1h'; },
    (s) => { s.columns.pop(); },
    (s) => { s.rows.push(s.rows[0]); },
    (s) => { s.selectionComplete = false; },
  ]) {
    const f = fixture(t, { amend(scope, scan) { if (scan === scanOnly) change(scope); } });
    assert.equal((await f.decide()).action, 'wait', `${scanOnly} ${change}`);
    assert.equal(f.inputs.length, 0);
  }
});

test('strict disagreement rejects an entry even when a different symbol still qualifies', async (t) => {
  const f = fixture(t, { rows: [marketRow(open.symbol), marketRow('OTHERUSDT')], amend(scope, scan) {
    if (!scan) scope.rows.find((row) => row.symbol === open.symbol).indicators.fast.value = -1;
  } });
  assert.equal((await f.decide()).action, 'wait');
  assert.equal(f.inputs.length, 1);
  assert.deepEqual(f.inputs[0].screeners[0].rows.map(({ symbol }) => symbol), ['OTHERUSDT']);
});

test('an active threshold change and expired market data cannot be bypassed by the model', async (t) => {
  const active = structuredClone(target);
  active.config.customParameters[0].value = 2.01;
  const f = fixture(t, { active });
  assert.equal((await f.decide()).action, 'wait');
  assert.equal(f.calls.length, 0);
  const old = fixture(t);
  old.advance(15_001);
  assert.equal((await old.decide()).action, 'wait');
  assert.equal(old.calls.length, 0);
});

test('account rule exits are evaluated before scanning, including when no market is available', async (t) => {
  const f = fixture(t, { account: { ready: true, environment: 'mainnet', positions: [{ ...owned,
    entryPrice: '10', markPrice: '9', entryPriceDeltaPct: -2, openedAtMs: nowMs - 3_601_000 }] } });
  assert.equal((await f.decide({ context: target })).action, 'close');
  assert.equal(f.calls.length, 0);
});

test('does not open from the visible prefix if a scan batch fails', async (t) => {
  const rows = [marketRow(open.symbol), ...Array.from({ length: 32 }, (_, i) => marketRow(`X${i}USDT`))];
  const f = fixture(t, { rows, amend(scope, scan) {
    if (scan && scope.rows.some(({ symbol }) => symbol === 'X31USDT')) throw new Error('test batch unavailable');
  } });
  assert.equal((await f.decide()).action, 'wait');
  assert.equal(f.inputs.length, 0);
});

test('excludes occupied symbols and still considers a free symbol after 100 rejected rows', async (t) => {
  const rows = Array.from({ length: 105 }, (_, i) => marketRow(`X${i}USDT`, -3, 0));
  const f = fixture(t, { rows: [...rows, marketRow('OTHERUSDT', -10), marketRow(open.symbol)],
    account: { ready: true, environment: 'mainnet', positions: [{ ...owned, symbol: 'OTHERUSDT', ownerAgentId: workspaceId }] } });
  assert.equal((await f.decide()).action, 'open');
  assert.deepEqual(f.calls[0].symbols, [open.symbol]);
});

test('refuses the opposite direction and a stale entry receipt even after the model saw ready values', async (t) => {
  const wrongSide = fixture(t, { answer: { ...open, direction: 'short' } });
  assert.equal((await wrongSide.decide()).action, 'wait');
  const stale = fixture(t);
  const decision = await stale.decide();
  stale.advance(90_001);
  assert.equal(stale.adapter.revalidateDecision(decision), false);
});

test('dispatch needs a second strict read of only the selected F7 pair after the model', async (t) => {
  let finalReads = 0;
  const f = fixture(t, { rows: [marketRow(open.symbol), marketRow('OTHERUSDT')], amend(scope, scan, options) {
    if (!options.retainSnapshots) return;
    finalReads++;
    assert.equal(scan, false);
    assert.equal(options.waitForCompletion, true);
    assert.equal(scope.name, open.screener);
    assert.deepEqual(scope.rows.map(row => row.symbol), [open.symbol]);
  } });
  const proposal = await f.decide();
  assert.equal(proposal.action, 'open');
  assert.equal(f.adapter.revalidateDecision(proposal, { atDispatch: true }), false);
  assert.equal(await f.adapter.refreshF7Entry(proposal), true);
  assert.equal(finalReads, 1);
  assert.equal(f.adapter.revalidateDecision(proposal, { atDispatch: true }), true);
  f.invalidate();
  assert.equal(f.adapter.revalidateDecision(proposal, { atDispatch: true }), false);
});

test('an intrabar F7 change, missing final read or expired market evidence blocks dispatch', async (t) => {
  for (const change of [
    scope => { scope.rows[0].indicators.fast.value = -1; },
    scope => { scope.rows[0].indicators.slow.status = 'waiting-data'; },
    () => { throw new Error('test final read failed'); },
  ]) {
    const f = fixture(t, { amend(scope, scan, options) { if (options.retainSnapshots) change(scope); } });
    const proposal = await f.decide();
    assert.equal(proposal.action, 'open');
    assert.equal(await f.adapter.refreshF7Entry(proposal), false);
    assert.equal(f.adapter.revalidateDecision(proposal, { atDispatch: true }), false);
  }
  const row = marketRow(open.symbol);
  row.sources.price_window = { ...source, asOfMs: nowMs - 29_000, ageMs: 29_000 };
  const f = fixture(t, { rows: [row] });
  const proposal = await f.decide();
  assert.equal(await f.adapter.refreshF7Entry(proposal), true);
  f.advance(1_001);
  assert.equal(f.adapter.revalidateDecision(proposal, { atDispatch: true }), false);
});

const scaleTarget = { ...target, config: { ...config, limits: { maxPositions: 20, maxTotalNotionalUsdt: 300,
  entryNotionalUsdt: 10, scaleIn: { maxAdds: 1, cooldownSeconds: 30, notionalUsdt: 6 } } } };
const scalePosition = { ...owned, symbol: open.symbol, entryPrice: '10', markPrice: '9.99', entryPriceDeltaPct: -2,
  openedAtMs: nowMs - 120_000, scaleIn: { adds: 0, lastFillAtMs: nowMs - 120_000, firstEntryPrice: '10', revision: 1 } };
const scaleAccount = { ready: true, environment: 'mainnet', positions: [scalePosition], orders: [] };

test('F7 scans only eligible additions at capacity and strict receipts must reconfirm the same side', async (t) => {
  const options = { active: scaleTarget, rows: [marketRow(open.symbol, -3), marketRow('FREEUSDT', -10)],
    account: scaleAccount, answer: { ...open, action: 'increase' } };
  const full = { openingsAllowed: false };
  const f = fixture(t, options);
  const proposal = await f.decide(full);
  assert.equal(proposal.action, 'increase');
  assert.deepEqual(f.calls[0], { scan: true, symbols: [open.symbol] });
  assert.equal(f.adapter.revalidateDecision(proposal, { atDispatch: true }), false);
  assert.equal(await f.adapter.refreshF7Entry(proposal), true);
  assert.equal(f.adapter.revalidateDecision(proposal, { atDispatch: true, account: scaleAccount, accountAsOfMs: nowMs }), true);
  for (const phase of ['scan', 'strict', 'final']) {
    const changed = fixture(t, { ...options, amend(scope, scan, options) {
      if ((scan ? 'scan' : options.retainSnapshots ? 'final' : 'strict') === phase) scope.rows[0].indicators.fast.value = -1;
    } });
    const result = await changed.decide(full);
    if (phase === 'final') {
      assert.equal(result.action, 'increase');
      assert.equal(await changed.adapter.refreshF7Entry(result), false);
    } else assert.equal(result.action, 'wait');
  }
  const disabled = fixture(t, { ...options, active: target });
  assert.equal((await disabled.decide(full)).action, 'wait');
  assert.equal(disabled.calls.some(({ scan }) => scan), false);
});

test('twenty owned positions cannot crowd out a fresh F7 candidate or a stronger eligible increase', async (t) => {
  const positions = Array.from({ length: 20 }, (_, i) => ({ ...scalePosition, symbol: 'P' + i + 'USDT' }));
  const rows = [...positions.map(({ symbol }, i) => marketRow(symbol, -3 - i / 10)), marketRow(open.symbol, -2)];
  const options = { rows, account: { ...scaleAccount, positions }, active: scaleTarget };
  const f = fixture(t, options);
  assert.equal((await f.decide()).action, 'open');
  assert.equal(f.inputs[0].positions.length, 20);
  assert(f.inputs[0].screeners[0].rows.some(({ symbol }) => symbol === open.symbol));
  const top = fixture(t, { ...options, answer: { ...open, symbol: 'P19USDT', action: 'increase' } });
  assert.equal((await top.decide({ openingsAllowed: false })).action, 'increase');
  assert.equal(top.inputs[0].screeners[0].rows[0].symbol, 'P19USDT');
});

test('unavailable add steps take no space from the twelve signals or their strict Pine readings', async (t) => {
  const positions = Array.from({ length: 20 }, (_, i) => ({ ...scalePosition, symbol: 'P' + i + 'USDT',
    scaleIn: { ...scalePosition.scaleIn, adds: 1 } }));
  const free = Array.from({ length: 12 }, (_, i) => marketRow('F' + i + 'USDT', -3 - i / 10));
  const rows = [...positions.map(({ symbol }) => marketRow(symbol)), ...free];
  const f = fixture(t, { rows, account: { ...scaleAccount, positions }, active: scaleTarget,
    answer: { ...open, symbol: 'F0USDT' } });
  assert.equal((await f.decide()).action, 'open');
  assert.equal(f.inputs[0].positions.length, 20);
  assert.deepEqual(f.inputs[0].screeners[0].rows.map(({ symbol }) => symbol), free.map(({ symbol }) => symbol).reverse());
  for (const { symbols } of f.calls) assert.equal(symbols.length, 12);
});
