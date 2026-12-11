import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPositionRiskLimits, assessPositionRisk } from './position-risk.mjs';

const nowMs = 1800000000000;
const config = { mode: 'trade', environment: 'mainnet', limits: { maxLossUsdt: 2, maxHoldSeconds: 30 } };
const owned = { symbol: 'BTCUSDT', positionIdx: 0, ownerAgentId: 'owner', size: '2', unrealizedPnlUsdt: '-1.5', openedAtMs: nowMs - 20_000 };
const account = (...positions) => ({ ready: true, environment: 'mainnet', positions, orders: [] });
const assess = (positions, patch = {}) => assessPositionRisk({ account: account(...positions), config, agentId: 'owner', nowMs, ...patch });

test('requires both explicit risk limits and rejects malformed values', () => {
  assert.deepEqual(readPositionRiskLimits(config), { maxLossUsdt: 2, maxHoldSeconds: 30 });
  for (const limits of [{}, { maxLossUsdt: 2 }, { maxLossUsdt: '2', maxHoldSeconds: 30 }, { maxLossUsdt: 0, maxHoldSeconds: 30 },
    { maxLossUsdt: Infinity, maxHoldSeconds: 30 }, { maxLossUsdt: 2, maxHoldSeconds: .5 }, { maxLossUsdt: 2, maxHoldSeconds: 2_592_001 },
    { maxLossUsdt: null, maxHoldSeconds: 'unlimited' }, { maxLossUsdt: 'disabled', maxHoldSeconds: null },
    { maxLossUsdt: 'unlimited', maxHoldSeconds: 'disabled' }]) {
    assert.equal(readPositionRiskLimits({ ...config, limits }), undefined);
  }
});

test('triggers at each inclusive boundary and only for the agent’s verified positions', () => {
  assert.deepEqual(assess([owned]), { canOpen: true, exits: [] });
  const loss = { ...owned, unrealizedPnlUsdt: '-2.0' };
  const expired = { ...owned, symbol: 'ETHUSDT', openedAtMs: nowMs - 30_000, unrealizedPnlUsdt: '+1.0' };
  const foreign = { ...loss, symbol: 'SOLUSDT', ownerAgentId: 'another' };
  assert.deepEqual(assess([loss, expired, foreign]), { canOpen: false, exits: [
    { symbol: 'BTCUSDT', positionIdx: 0, reason: 'riskLossLimit' }, { symbol: 'ETHUSDT', positionIdx: 0, reason: 'riskHoldLimit' },
  ] });
});

test('a five-minute target does not close an unprofitable position until the stop or 24-hour limit', () => {
  const strategy = { ...config, targetHoldSeconds: 300, limits: { maxLossUsdt: 1, maxHoldSeconds: 86_400 } };
  const position = { ...owned, unrealizedPnlUsdt: '-0.25', openedAtMs: nowMs - 300_000 };
  assert.deepEqual(assess([position], { config: strategy }), { canOpen: true, exits: [] });
  assert.equal(assess([{ ...position, unrealizedPnlUsdt: '-1' }], { config: strategy }).exits[0].reason, 'riskLossLimit');
  assert.equal(assess([{ ...position, openedAtMs: nowMs - 86_400_000 }], { config: strategy }).exits[0].reason, 'riskHoldLimit');
});

test('disabling the loss limit keeps the 30-day hold boundary without requiring PnL', () => {
  const strategy = { ...config, limits: { maxLossUsdt: 'disabled', maxHoldSeconds: 2_592_000 } };
  const position = { ...owned, unrealizedPnlUsdt: undefined, openedAtMs: nowMs - 2_591_999_000 };
  assert.deepEqual(assess([position], { config: strategy }), { canOpen: true, exits: [] });
  assert.deepEqual(assess([{ ...position, openedAtMs: position.openedAtMs - 1_000 }], { config: strategy }), {
    canOpen: false, exits: [{ symbol: 'BTCUSDT', positionIdx: 0, reason: 'riskHoldLimit' }],
  });
});

test('unlimited holding leaves the loss limit active without requiring an opening time', () => {
  const strategy = { ...config, limits: { maxLossUsdt: 2, maxHoldSeconds: 'unlimited' } };
  const position = { ...owned, openedAtMs: undefined };
  assert.deepEqual(assess([position], { config: strategy }), { canOpen: true, exits: [] });
  assert.deepEqual(assess([{ ...position, unrealizedPnlUsdt: '-2' }], { config: strategy }), {
    canOpen: false, exits: [{ symbol: 'BTCUSDT', positionIdx: 0, reason: 'riskLossLimit' }],
  });
});

test('disabling both limits preserves account checks without forced exits', () => {
  const strategy = { ...config, limits: { maxLossUsdt: 'disabled', maxHoldSeconds: 'unlimited' } };
  const position = { ...owned, unrealizedPnlUsdt: '-2000', openedAtMs: nowMs - 2_592_001_000 };
  assert.deepEqual(readPositionRiskLimits(strategy), strategy.limits);
  assert.deepEqual(assess([position], { config: strategy }), { canOpen: true, exits: [] });
  assert.deepEqual(assess([owned, owned], { config: strategy }), { canOpen: false, exits: [] });
});

test('blocks entries on missing or inconsistent account data without inventing a loss; a confirmed threshold alone is sufficient', () => {
  const incomplete = { ...owned, unrealizedPnlUsdt: undefined };
  assert.deepEqual(assess([incomplete]), { canOpen: false, exits: [] });
  assert.deepEqual(assess([{ ...incomplete, openedAtMs: nowMs - 31_000 }]),
    { canOpen: false, exits: [{ symbol: 'BTCUSDT', positionIdx: 0, reason: 'riskHoldLimit' }] });
  assert.equal(assess([owned, owned]).canOpen, false);
  assert.deepEqual(assess([{ ...owned, unrealizedPnlUsdt: '-100' }], { account: { ...account(owned), ready: false } }),
    { canOpen: false, exits: [] });
  assert.deepEqual(assess([{ ...owned, unrealizedPnlUsdt: '-100' }], { manualScopes: [{ symbol: 'BTCUSDT', positionIdx: 0 }] }),
    { canOpen: true, exits: [] });
});
