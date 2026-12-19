import test from 'node:test';
import assert from 'node:assert/strict';
import { canIncrease, readScaleIn } from './scale-in.mjs';

const now = 1_700_000_000_000;
const policy = { maxAdds: 3, notionalUsdt: 6, cooldownSeconds: 1800 };
const config = { limits: { scaleIn: policy, maxTotalNotionalUsdt: 100 } };
const state = { adds: 2, revision: 1, lastFillAtMs: now - 1_800_000, firstEntryPrice: '10' };
const position = { scaleIn: state, openedAtMs: now - 2_000_000, size: '1', side: 'Buy' };

test('only explicit and complete scale-in settings can enable increases', () => {
  assert.deepEqual(readScaleIn(config), policy);
  assert.equal(readScaleIn({ limits: {} }), undefined);
  for (const patch of [{ enabled: false }, { maxAdds: 0 }, { maxAdds: 4 }, { cooldownSeconds: 0 }, { cooldownSeconds: 0.1 },
    { cooldownSeconds: 2_592_001 }, { notionalUsdt: 101 }, { notionalUsdt: '1' }, { notionalUsdt: 0 }]) {
    assert.equal(readScaleIn({ limits: { ...config.limits, scaleIn: { ...policy, ...patch } } }), undefined);
  }
});

test('increase requires proof for this revision, remaining depth and cooldown from last fill', () => {
  assert.equal(canIncrease(position, config, 1, now), true);
  assert.equal(canIncrease(position, config, 1, now - 1), false);
  assert.equal(canIncrease(position, config, 2, now), false);
  assert.equal(canIncrease({ ...position, scaleIn: undefined }, config, 1, now), false);
  for (const patch of [{ blocked: true }, { lastFillAtMs: now - 2_000_001 }, { firstEntryPrice: '0' }, { adds: 3 }, { adds: -1 }]) {
    assert.equal(canIncrease({ ...position, scaleIn: { ...state, ...patch } }, config, 1, now), false);
  }
});
