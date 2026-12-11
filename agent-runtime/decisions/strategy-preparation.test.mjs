import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildStrategyPreparation, compactPreparedDecision, loadStrategyPreparation, readCountertrendPolicy,
  readReversalEntryCriteria } from './strategy-preparation.mjs';

const agentId = 'c0ffee00-1000-4000-8000-000000000001';
const config = { mode: 'trade', name: 'F7 strategy', customParameters: [{ name: 'MinEntryDeviationPct', value: 2 }] };
const target = { agentId, revision: 109, config };
const spec = { metrics: ['price_delta_per', 'current_price'], historySamples: 1 };

test('binds countertrend thresholds to the active named settings and requires the exit evidence metrics', () => {
  const countertrendExit = { stopAfterSeconds: 3600, profitableAfterSeconds: 86_400,
    minEntryParameter: 'MinEntryDeviationPct', recoveryParameter: 'RecoveryTargetPct' };
  const withProfit = { ...target, config: { ...config, customParameters: [...config.customParameters,
    { name: 'RecoveryTargetPct', value: 70 }] } };
  const plan = buildStrategyPreparation({ ...spec, countertrendExit }, withProfit);
  assert.deepEqual(readCountertrendPolicy(plan, withProfit.config), {
    stopAfterSeconds: 3600, profitableAfterSeconds: 86_400, minEntryDeviationPct: 2, takeProfitRecoveryPct: 70,
  });
  assert.throws(() => buildStrategyPreparation({ ...spec, countertrendExit }, target), /RecoveryTargetPct/u);
  assert.throws(() => buildStrategyPreparation({ ...spec, metrics: ['current_price'], countertrendExit }, withProfit), /price_delta_per/u);
});

test('preparation is tied to one agent, revision and complete strategy configuration', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'cozy-strategy-preparation-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const planPath = join(tmp, 'strategy.json');
  const plan = buildStrategyPreparation(spec, target);
  await writeFile(planPath, JSON.stringify(plan));
  assert.deepEqual(await loadStrategyPreparation(planPath, target), plan);
  assert.deepEqual(await loadStrategyPreparation(planPath, {
    ...target, config: { customParameters: config.customParameters, ...config },
  }), plan);
  await assert.rejects(loadStrategyPreparation(planPath, { ...target, revision: 110 }), /active revision/i);
  await assert.rejects(loadStrategyPreparation(planPath, {
    ...target, config: { ...config, customParameters: [{ name: 'MinEntryDeviationPct', value: 3 }] },
  }), /active revision/i);
  assert.throws(() => buildStrategyPreparation({ ...spec, historySamples: 7 }, target), /historySamples/);
  assert.throws(() => buildStrategyPreparation({ ...spec, metrics: ['current_price', 'current_price'] }, target), /metrics/);
});

test('sends only planned metrics and recent samples while preserving Pine, named parameters and positions', () => {
  const plan = buildStrategyPreparation(spec, target);
  const sample = (value) => ({
    metrics: { price_delta_per: value, current_price: 10, mean_din: 18 },
    metricTimes: { price_delta_per: 100, current_price: 100, mean_din: 110 },
    sourceTimes: { prices: 100, frequency_feature: 110 },
  });
  const position = { symbol: 'ETHUSDT', direction: 'long', entryPrice: 12, size: 2 };
  const pine = { status: 'ready', screeners: [{ name: 'Скринер', coverage: { complete: true } }] };
  const input = { revision: 109, config, positions: [position], pine, entriesAllowed: true,
    screeners: [{ name: 'Скринер', selection: {}, coverage: { total: 14, selected: 1 },
      metricSources: { price_delta_per: 'prices', current_price: 'prices', mean_din: 'frequency_feature' },
      units: { price_delta_per: 'percent_points', current_price: 'USDT', mean_din: 'count' },
      rows: [{ symbol: 'ETHUSDT', ...sample(-2), history: [sample(-1), sample(-1.5)] }],
    }],
  };
  const output = compactPreparedDecision(input, plan);
  assert.deepEqual(output.pine, pine);
  assert.deepEqual(output.positions, [position]);
  assert.deepEqual(output.config.customParameters, config.customParameters);
  assert.deepEqual(output.screeners[0].coverage, input.screeners[0].coverage);
  assert.deepEqual(output.screeners[0].rows[0], {
    symbol: 'ETHUSDT', metrics: { price_delta_per: -2, current_price: 10 },
    metricTimes: { price_delta_per: 100, current_price: 100 }, sourceTimes: { prices: 100 },
    history: [{ metrics: { price_delta_per: -1.5, current_price: 10 },
      metricTimes: { price_delta_per: 100, current_price: 100 }, sourceTimes: { prices: 100 } }],
  });
  assert.equal(output.screeners[0].metricSources.mean_din, undefined);
  assert.equal(output.screeners[0].units.mean_din, undefined);
  assert.equal(input.screeners[0].rows[0].history.length, 2);
  assert.equal(compactPreparedDecision({ ...input, config: { strategy: 'a'.repeat(33_000) } }, plan), undefined);
});

const reversalEntryCriteria = 'Вход на разворот после подтверждения.\nТребуется две закрытые свечи.';
const reversalTarget = { ...target, config: { ...config,
  entryCriteria: ['Обычный вход.', reversalEntryCriteria, 'Проверь актуальность цены.'].join('\n'),
  customParameters: [...config.customParameters, { name: 'AllowReversal', value: 1 }],
} };

test('requires a separate plan opt-in and returns the exact reviewed excerpt', () => {
  const withoutOptIn = buildStrategyPreparation(spec, reversalTarget);
  assert.equal(Object.hasOwn(withoutOptIn, 'reversalEntryCriteria'), false);
  const plan = buildStrategyPreparation({ ...spec, reversalEntryCriteria: ' ' + reversalEntryCriteria + '\n' }, reversalTarget);
  assert.equal(plan.reversalEntryCriteria, reversalEntryCriteria);
  assert.equal(readReversalEntryCriteria(plan, reversalTarget.config), reversalEntryCriteria);
  assert.equal(readReversalEntryCriteria(withoutOptIn, reversalTarget.config), undefined);
  const oneLine = 'Требуется две закрытые свечи.';
  assert.equal(buildStrategyPreparation({ ...spec, reversalEntryCriteria: oneLine }, reversalTarget).reversalEntryCriteria, oneLine);
});

test('rejects unapproved parameters and criteria outside the active entry rules', () => {
  const approvedSpec = { ...spec, reversalEntryCriteria };
  for (const customParameters of [
    undefined, [], [{ name: 'AllowReversal', value: 0 }], [{ name: 'AllowReversal', value: '1' }],
    [{ name: 'AllowReversal', value: true }], [{ name: 'allowReversal', value: 1 }],
    [{ name: 'AllowReversal', value: 1 }, { name: 'AllowReversal', value: 1 }],
  ]) {
    const denied = { ...reversalTarget, config: { ...reversalTarget.config, customParameters } };
    assert.throws(() => buildStrategyPreparation(approvedSpec, denied), /AllowReversal/);
    assert.equal(readReversalEntryCriteria({}, denied.config), undefined);
  }
  for (const excerpt of ['Обычный вход.\nПроверь актуальность цены.', 'Вход на разворот После подтверждения.']) {
    assert.throws(() => buildStrategyPreparation({ ...spec, reversalEntryCriteria: excerpt }, reversalTarget), /entry criteria/i);
  }
  for (const excerpt of [null, '   ', true]) {
    assert.throws(() => buildStrategyPreparation({ ...spec, reversalEntryCriteria: excerpt }, reversalTarget), /reversalEntryCriteria/u);
  }
  assert.throws(() => buildStrategyPreparation(approvedSpec, { ...reversalTarget,
    config: { ...reversalTarget.config, entryCriteria: undefined, exitCriteria: reversalEntryCriteria },
  }), /entry criteria/i);
});

test('validates reversal on load even if a plan was edited without changing its config hash', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'cozy-reversal-preparation-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const path = join(tmp, 'strategy.json');
  const plan = buildStrategyPreparation({ ...spec, reversalEntryCriteria }, reversalTarget);
  await writeFile(path, JSON.stringify(plan));
  assert.equal((await loadStrategyPreparation(path, reversalTarget)).reversalEntryCriteria, reversalEntryCriteria);
  await writeFile(path, JSON.stringify({ ...plan, reversalEntryCriteria: 'Чужой критерий.' }));
  await assert.rejects(loadStrategyPreparation(path, reversalTarget), /entry criteria/i);
  const denied = { ...reversalTarget, config: { ...reversalTarget.config, customParameters: [] } };
  await writeFile(path, JSON.stringify({ ...buildStrategyPreparation(spec, denied), reversalEntryCriteria }));
  await assert.rejects(loadStrategyPreparation(path, denied), /AllowReversal/);
  await writeFile(path, JSON.stringify(buildStrategyPreparation(spec, reversalTarget)));
  assert.equal(readReversalEntryCriteria(await loadStrategyPreparation(path, reversalTarget), reversalTarget.config), undefined);
});
