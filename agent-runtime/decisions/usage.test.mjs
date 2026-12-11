import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUsageMeter } from './usage.mjs';

const total = (input, cache, out) => ({ totalTokens: input + out, inputTokens: input, cachedInputTokens: cache,
  outputTokens: out, reasoningOutputTokens: 0 });
const notice = (turnId, breakdown, threadId = 'local-thread') => ({ threadId, turnId, tokenUsage: { total: breakdown } });

test('uses cumulative differences, ignoring repeat and foreign events, and reports caches separately', () => {
  const meter = createUsageMeter();
  meter.accept(notice('a', total(100, 50, 20)));
  meter.accept(notice('a', total(100, 50, 20)));
  meter.accept(notice('b', total(210, 80, 35)));
  meter.accept(notice('a', total(100, 50, 20))); // late duplicate from the previous turn
  meter.accept(notice('foreign', total(500, 300, 90), 'other-thread'));
  assert.deepEqual(meter.summary(2), { ...total(210, 80, 35), uncachedInputTokens: 130,
    countedTurns: 2, missingTurns: 0, precise: true, turnTokensP50: 120, turnTokensP95: 125 });
});

test('marks resets, missing turns and invalid counters, without reporting the new cumulative totals as fresh spend', () => {
  const meter = createUsageMeter();
  meter.accept(notice('a', total(100, 30, 20)));
  meter.accept(notice('b', total(10, 0, 1)));
  meter.accept(notice('c', total(50, 70, 5)));
  const result = meter.summary(3);
  assert.equal(result.totalTokens, 120);
  assert.equal(result.precise, false);
  assert.equal(result.countedTurns, 1);
  assert.equal(result.missingTurns, 2);
});

test('aggregates turns across reconnects with independent cumulative totals and duplicate detection', () => {
  const meter = createUsageMeter({ multipleThreads: true });
  meter.accept(notice('a', total(100, 50, 20)));
  meter.accept(notice('a', total(110, 53, 25)));
  meter.accept(notice('b', total(115, 55, 27)));
  meter.accept(notice('a', total(20, 10, 4), 'reconnected'));
  meter.accept(notice('a', total(100, 50, 20)));
  meter.accept(notice('b', total(115, 55, 27)));
  meter.accept(notice('b', total(60, 25, 14), 'reconnected'));
  meter.accept(notice('a', total(20, 10, 4), 'reconnected'));
  assert.deepEqual(meter.summary(4), { ...total(175, 80, 41), uncachedInputTokens: 95,
    countedTurns: 4, missingTurns: 0, precise: true, turnTokensP50: 24, turnTokensP95: 135 });
  assert.equal(meter.summary(5).missingTurns, 1);
  assert.equal(meter.summary(5).precise, false);
});

test('freezes malformed cumulative counts only on the affected thread', () => {
  const meter = createUsageMeter({ multipleThreads: true });
  meter.accept(notice('a', total(100, 30, 20)));
  meter.accept(notice('b', total(10, 0, 1)));
  meter.accept(notice('a', total(10, 0, 2), 'reconnected'));
  meter.accept(notice('b', total(20, 5, 6), 'reconnected'));
  assert.deepEqual(meter.summary(3), { ...total(120, 35, 26), uncachedInputTokens: 85,
    countedTurns: 3, missingTurns: 0, precise: false, turnTokensP50: 14, turnTokensP95: 120 });
});
