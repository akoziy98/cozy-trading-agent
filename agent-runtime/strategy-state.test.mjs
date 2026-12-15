import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { backup, DatabaseSync } from 'node:sqlite';
import { decideBlock58 } from './block58-strategy.mjs';
import { openStrategyState } from './strategy-state.mjs';

const identity = { cozyOrigin: 'https://cozy.example', agentId: 'agent-one', accountFingerprint: 'verified-hash',
  environment: 'mainnet', positionMode: 'oneWay' };
const scope = { strategyId: 'block58', market: 'linear', symbol: 'ETHUSDT', positionIdx: 0 };
const definition = 'pine-input-hash';
const born = 120 * 300_000;
const signalTime = born + 600_000;

function fixture(t) {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'strategy-state-test-'));
  let clock = born - 1;
  let store;
  t.after(() => { store?.close(); rmSync(runtimeDir, { recursive: true, force: true }); });
  return {
    runtimeDir,
    advance: (now) => { clock = now; },
    open: (overrides = {}) => {
      store?.close();
      store = openStrategyState({ runtimeDir, identity, allowInitialize: true, now: () => clock, ...overrides });
      return store;
    },
  };
}

function recover(store, commandVersion = 1) {
  return store.beginRecovery({ runId: 'runtime-run', revision: 1, commandVersion });
}

function setupEntry(t) {
  const files = fixture(t);
  const store = files.open();
  const recovery = recover(store);
  store.setScopeStatus(scope, { status: 'ready' }, { recoveryId: recovery.id });
  store.completeRecovery(recovery.id);
  files.advance(signalTime + 1);
  const row = store.applyEvents(scope, [{ type: 'observation', definition, observation: {
    at: signalTime, zoneState: 1, signal: 1, zoneBornAt: born, top: 2000, bottom: 1990, atr: 20, outside: true,
  } }]);
  const draft = decideBlock58(row.state, { now: signalTime + 1, revision: 1, definition, position: null,
    intents: [], policy: { quantity: '0.02' } });
  return { files, store, draft };
}

test('missing, corrupt and wrong identity SQLite stores cannot initialize over their prior state', (t) => {
  const files = fixture(t);
  assert.throws(() => files.open({ allowInitialize: false }), { code: 'missingStore' });
  files.open().close();
  assert.throws(() => files.open({ identity: { ...identity, accountFingerprint: 'other' } }), { code: 'identityMismatch' });
  assert.throws(() => files.open({ identity: { ...identity, positionMode: 'hedge' } }), { code: 'identityMismatch' });
  const path = join(files.runtimeDir, 'strategy', 'state.sqlite');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  writeFileSync(path, 'not a database');
  assert.throws(() => files.open({ allowInitialize: false }), { code: 'corruptStore' });
  assert.equal(readFileSync(path, 'utf8'), 'not a database');
});

test('new recovery fences stale work and atomically stages one stable decision per scope', (t) => {
  const { files, store, draft } = setupEntry(t);
  const first = store.stageIntent(scope, draft);
  assert.equal(first.status, 'staged');
  const reopened = files.open({ allowInitialize: false });
  const prior = reopened.getRecovery();
  const next = recover(reopened, 2);
  assert.equal(reopened.getScope(scope).status, 'reconciling');
  assert.throws(() => reopened.setScopeStatus(scope, { status: 'ready' }, { recoveryId: prior.id }), { code: 'staleRecovery' });
  assert.equal(reopened.getIntents(scope, { pendingOnly: true })[0].decisionId, first.decisionId);
  assert.equal(reopened.stageIntent(scope, draft).decisionId, first.decisionId);
  assert.throws(() => reopened.stageIntent(scope, { ...draft, request: { ...draft.request, price: 1 } }), { code: 'intentMismatch' });
  assert.throws(() => reopened.stageIntent(scope, { ...draft, decisionKey: 'next' }), { code: 'scopeUnavailable' });
  assert.equal(reopened.getRecovery().id, next.id);
});

test('lost response and duplicate executions converge across reopen with a late fill on cancellation', (t) => {
  const { files, store, draft } = setupEntry(t);
  const entry = store.stageIntent(scope, draft);
  store.applyEvidence(scope, { decisionId: entry.decisionId, status: 'unknown' });
  const reopened = files.open({ allowInitialize: false });
  const rec = recover(reopened, 2);
  const exec = { execId: 'partial', qty: '0.01', price: '2000', at: signalTime + 2 };
  const filled = { decisionId: entry.decisionId, orderId: 'bybit-entry', orderLinkId: 'managed-link', status: 'partial',
    filledQuantity: '0.01', executions: [exec] };
  reopened.applyEvidence(scope, filled, { recoveryId: rec.id });
  reopened.applyEvidence(scope, filled, { recoveryId: rec.id });
  let state = reopened.getScope(scope).state;
  assert.equal(state.trade.entryQty, '0.01');
  assert.equal(state.zone.sides.Buy.accepted, 1);
  reopened.applyEvidence(scope, { ...filled, status: 'cancelled', filledQuantity: '0.02', executions: [exec,
    { ...exec, execId: 'late-fill', at: signalTime + 3 }] }, { recoveryId: rec.id });
  state = reopened.getScope(scope).state;
  assert.equal(state.trade.entryQty, '0.02');
  assert.equal(state.trade.frozen.takeProfitPrice, 2040);
  assert.equal(reopened.getIntents(scope, { pendingOnly: true }).length, 0);
  reopened.applyEvidence(scope, filled, { recoveryId: rec.id });
  assert.equal(reopened.getIntents(scope)[0].status, 'cancelled');
  assert.equal(reopened.getScope(scope).state.trade.entryQty, '0.02');
});

test('zero-fill terminal acceptance is counted only with evidence and pending uncertainty is retained', (t) => {
  const { store, draft } = setupEntry(t);
  const intent = store.stageIntent(scope, draft);
  const evidence = { decisionId: intent.decisionId, orderId: 'real-order', orderLinkId: 'same-link', status: 'cancelled',
    filledQuantity: '0' };
  store.applyEvidence(scope, evidence);
  assert.equal(store.getScope(scope).state.zone.sides.Buy.accepted, 0);
  assert.equal(store.getIntents(scope, { pendingOnly: true }).length, 1);
  store.applyEvidence(scope, { ...evidence, accepted: true });
  assert.equal(store.getScope(scope).state.zone.sides.Buy.accepted, 1);
  assert.equal(store.getIntents(scope, { pendingOnly: true }).length, 0);
});

test('a stale finding or an uncleared slot cannot commit an owner acknowledgement', (t) => {
  const { files, store } = setupEntry(t);
  const hold = store.setScopeStatus(scope, { status: 'manual_hold', reason: 'amendedOrder' });
  const ack = { operationId: 'owner-operation', findingId: hold.findingId, version: hold.version };
  store.stageAcknowledgement(scope, ack);
  const reopened = files.open({ allowInitialize: false });
  recover(reopened, 2);
  assert.equal(reopened.getScope(scope).findingId, hold.findingId);
  assert.throws(() => reopened.completeAcknowledgement(scope, ack, { confirmed: true, flat: true, workingOrders: 1,
    unresolved: false, complete: true }), { code: 'unclearScope' });
  const changed = reopened.setScopeStatus(scope, { status: 'manual_hold', reason: 'changedProtection' });
  const clear = { confirmed: true, flat: true, workingOrders: 0, unresolved: false, complete: true };
  assert.throws(() => reopened.completeAcknowledgement(scope, ack, clear), { code: 'staleFinding' });
  const currentAck = { operationId: 'current-owner-operation', findingId: changed.findingId, version: changed.version };
  reopened.stageAcknowledgement(scope, currentAck);
  assert.equal(reopened.completeAcknowledgement(scope, currentAck, clear).status, 'reconciling');
  assert.equal(reopened.completeAcknowledgement(scope, currentAck, clear).status, 'reconciling');
});

test('status export and model projection include bounded current recovery and no order requests', (t) => {
  const { files, store, draft } = setupEntry(t);
  store.stageIntent(scope, { ...draft, request: { ...draft.request, quantity: '0.23' } });
  store.setScopeStatus(scope, { status: 'manual_hold', reason: 'changedProtection', finding: { expected: { price: 2010 },
    actual: { price: 2015 } } });
  store.exportStatus();
  const statusDir = join(files.runtimeDir, 'strategy', 'status');
  const recovery = JSON.parse(readFileSync(join(statusDir, 'recovery.json'), 'utf8'));
  const symbol = JSON.parse(readFileSync(join(statusDir, 'linear', 'ETHUSDT.json'), 'utf8'));
  assert.equal(recovery.scopes[0].status, 'manual_hold');
  assert.equal(symbol.scopes[0].reason, 'changedProtection');
  assert.equal(symbol.scopes[0].finding.actual.price, 2015);
  assert.equal(JSON.stringify(symbol).includes('0.23'), false);
  assert.equal(store.project({ limit: 1 })[0].findingId, recovery.scopes[0].findingId);
});

test('reconciliation rolls back watermark and fills together when one receipt conflicts', (t) => {
  const { store, draft } = setupEntry(t);
  const intent = store.stageIntent(scope, draft);
  assert.match(intent.decisionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
  const execution = { execId: 'entry-execution', qty: '0.02', price: '2000', at: signalTime + 2 };
  const outcome = { decisionId: intent.decisionId, orderId: 'position-order', status: 'filled', filledQuantity: '0.02', executions: [execution] };
  assert.throws(() => store.applyReconciliation(scope, { evidence: [outcome, { ...outcome, orderId: 'wrong-order' }],
    events: [{ type: 'exchange_checkpoint', at: signalTime + 3 }], status: { status: 'ready' } }), { code: 'evidenceMismatch' });
  assert.equal(store.getScope(scope).exchangeAsOfMs, null);
  assert.equal(store.getIntents(scope)[0].status, 'staged');
  assert.equal(store.getScope(scope).state.trade, null);
  store.applyReconciliation(scope, { evidence: [outcome], position: { side: 'Buy', size: '0.02' },
    coverage: { complete: true, asOfMs: signalTime + 3 }, status: { status: 'ready' } });
  const row = store.getScope(scope);
  assert.equal(row.exchangeAsOfMs, signalTime + 3);
  assert.equal(row.state.trade.entryQty, '0.02');
  assert.equal(row.state.trade.openedAtMs, signalTime + 2);
});

test('unknown receipt with verified fill keeps the execution available after outcome resolution', (t) => {
  const { store, draft } = setupEntry(t);
  const intent = store.stageIntent(scope, draft);
  const fill = { decisionId: intent.decisionId, orderId: 'original', filledQuantity: '0.02',
    executions: [{ execId: 'found-fill', qty: '0.02', price: '2000', at: signalTime + 2 }] };
  store.applyEvidence(scope, { ...fill, status: 'unknown' });
  assert.equal(store.getScope(scope).status, 'reconciling');
  store.applyEvidence(scope, { ...fill, status: 'filled' });
  assert.equal(store.getScope(scope).state.trade.entryQty, '0.02');
});

test('owner acknowledgement retains its exact operation and resolves a terminal entry receipt during handback', (t) => {
  const { files, store, draft } = setupEntry(t);
  const intent = store.stageIntent(scope, draft);
  store.applyEvidence(scope, { decisionId: intent.decisionId, orderId: 'original', status: 'working', filledQuantity: '0' });
  const hold = store.setScopeStatus(scope, { status: 'manual_hold', reason: 'manualOrder' });
  const ack = { operationId: 'owner-operation', findingId: hold.findingId, version: hold.version, revision: 1 };
  store.stageAcknowledgement(scope, ack);
  const reopened = files.open({ allowInitialize: false });
  assert.deepEqual(reopened.pendingAcknowledgements(), [{ scope, ...ack }]);
  const proof = { confirmed: true, flat: true, workingOrders: 0, unresolved: false, complete: true,
    evidence: [{ decisionId: intent.decisionId, orderId: 'original', status: 'cancelled', accepted: true, filledQuantity: '0' }],
    coverage: { complete: true, asOfMs: signalTime + 2 } };
  const result = reopened.completeAcknowledgement(scope, ack, proof);
  assert.equal(result.status, 'reconciling');
  assert.equal(result.exchangeAsOfMs, signalTime + 2);
  assert.equal(reopened.getIntents(scope, { pendingOnly: true }).length, 0);
  assert.equal(reopened.getScope(scope).state.zone.sides.Buy.accepted, 1);
  assert.deepEqual(reopened.pendingAcknowledgements(), []);
});

test('reconciliation cannot grant readiness to flat scope without evidence explaining the full exit', (t) => {
  const { store, draft } = setupEntry(t);
  const intent = store.stageIntent(scope, draft);
  const outcome = { decisionId: intent.decisionId, orderId: 'original', status: 'filled', filledQuantity: '0.02',
    executions: [{ execId: 'full-fill', qty: '0.02', price: '2000', at: signalTime + 2 }] };
  const row = store.applyReconciliation(scope, { evidence: [outcome], position: null,
    coverage: { complete: true, asOfMs: signalTime + 3 }, status: { status: 'ready' } });
  assert.equal(row.status, 'reconciling');
  assert.equal(row.exchangeAsOfMs, null);
  assert.equal(row.state.trade.entryQty, '0.02');
});

test('handback can retire an authenticated manually amended terminal order and require a new zone', (t) => {
  const { store, draft } = setupEntry(t);
  const intent = store.stageIntent(scope, draft);
  store.applyEvidence(scope, { decisionId: intent.decisionId, orderId: 'amended', orderLinkId: 'original-link', status: 'working',
    filledQuantity: '0' });
  const hold = store.setScopeStatus(scope, { status: 'manual_hold', reason: 'amended_order', finding: {
    expected: { price: 2000 }, actual: { price: 2005 },
  } });
  const ack = { operationId: 'owner-amendment-return', findingId: hold.findingId, version: hold.version };
  store.stageAcknowledgement(scope, ack);
  const result = store.completeAcknowledgement(scope, ack, { confirmed: true, flat: true, workingOrders: 0, unresolved: false,
    complete: true, newBaseline: true, retiredOrders: [{ decisionId: intent.decisionId, orderId: 'amended',
      orderLinkId: 'original-link', accepted: true, filledQuantity: '0.01', actual: { price: 2005 } }] });
  assert.equal(result.status, 'reconciling');
  assert.equal(result.state.baselineAfter, signalTime + 1);
  assert.equal(result.state.zone.sides.Buy.accepted, 1);
  assert.equal(result.state.trade, null);
  const [retired] = store.getIntents(scope);
  assert.equal(retired.status, 'cancelled');
  assert.equal(retired.filledQuantity, '0.01');
  assert.equal(retired.actual.price, 2005);
  assert.equal(retired.request.price, 2000);
});

test('a verified position opening timestamp binds the episode independently of the exact execution timestamp', (t) => {
  const { store, draft } = setupEntry(t);
  const intent = store.stageIntent(scope, draft);
  const receipt = { decisionId: intent.decisionId, orderId: 'original', status: 'filled', filledQuantity: '0.02',
    executions: [{ execId: 'position-first-fill', qty: '0.02', price: '2000', at: signalTime + 3 }] };
  const position = { side: 'Buy', size: '0.02', openedAtMs: signalTime + 2 };
  const result = store.applyReconciliation(scope, { evidence: [receipt], position, coverage: { complete: true, asOfMs: signalTime + 4 },
    status: { status: 'ready' } });
  assert.equal(result.state.trade.firstFillAt, signalTime + 3);
  assert.equal(result.state.trade.position.openedAtMs, signalTime + 2);
  const changed = store.applyReconciliation(scope, { position: { ...position, openedAtMs: signalTime + 5 },
    coverage: { complete: true, asOfMs: signalTime + 6 }, status: { status: 'ready' } });
  assert.equal(changed.status, 'manual_hold');
  assert.equal(changed.exchangeAsOfMs, signalTime + 4);
});

test('a staged owner clearance is fenced by a later command even if the exact finding remains current', (t) => {
  const { files, store } = setupEntry(t);
  const hold = store.setScopeStatus(scope, { status: 'manual_hold', reason: 'amended_order' });
  const ack = { operationId: 'old-command-clearance', findingId: hold.findingId, version: hold.version, revision: 1, commandVersion: 1 };
  store.stageAcknowledgement(scope, ack);
  assert.deepEqual(store.pendingAcknowledgements(), [{ scope, ...ack }]);
  const reopened = files.open({ allowInitialize: false });
  recover(reopened, 2);
  assert.equal(reopened.getScope(scope).findingId, hold.findingId);
  assert.deepEqual(reopened.pendingAcknowledgements(), []);
  const proof = { confirmed: true, flat: true, workingOrders: 0, unresolved: false, complete: true };
  assert.throws(() => reopened.completeAcknowledgement(scope, ack, proof), { code: 'staleRecovery' });
  assert.equal(reopened.getScope(scope).status, 'manual_hold');
});

test('one physical exchange order cannot advance acceptance for two unrelated decisions', (t) => {
  const { files, store, draft } = setupEntry(t);
  const first = store.stageIntent(scope, draft);
  assert.equal(first.staged, true);
  assert.equal(store.stageIntent(scope, draft).staged, false);
  store.applyEvidence(scope, { decisionId: first.decisionId, orderId: 'original', orderLinkId: 'one-link', status: 'cancelled',
    accepted: true, filledQuantity: '0' });
  const at = signalTime + 300_000;
  files.advance(at + 1);
  const row = store.applyEvents(scope, [{ type: 'observation', definition, observation: {
    at, zoneState: 1, signal: -1, zoneBornAt: born, top: 2000, bottom: 1990, atr: 20, outside: true,
  } }]);
  const next = decideBlock58(row.state, { now: at + 1, revision: 1, definition, position: null,
    intents: store.getIntents(scope), policy: { quantity: '0.02' } });
  const second = store.stageIntent(scope, next);
  assert.throws(() => store.applyEvidence(scope, { decisionId: second.decisionId, orderId: 'original', orderLinkId: 'other-link',
    status: 'working', filledQuantity: '0' }), { code: 'evidenceMismatch' });
  assert.equal(store.getScope(scope).state.zone.sides.Sell.accepted, 0);
  assert.equal(store.getIntents(scope, { pendingOnly: true })[0].status, 'staged');
});

test('a restored SQLite backup keeps its identity and historic exchange watermark for reconciliation', async (t) => {
  const { files, store, draft } = setupEntry(t);
  store.applyEvents(scope, [{ type: 'exchange_checkpoint', at: signalTime }]);
  const sqlite = join(files.runtimeDir, 'strategy', 'state.sqlite');
  const snapshot = join(files.runtimeDir, 'strategy-backup.sqlite');
  writeFileSync(snapshot, '', { flag: 'wx', mode: 0o600 });
  const reader = new DatabaseSync(sqlite, { readOnly: true });
  try { await backup(reader, snapshot); }
  finally { reader.close(); }
  const stableId = store.stageIntent(scope, draft).decisionId;
  store.applyEvents(scope, [{ type: 'exchange_checkpoint', at: signalTime + 1 }]);
  const { storeId } = store;
  store.close();
  renameSync(snapshot, sqlite);
  const restored = files.open({ allowInitialize: false, expectedStoreId: storeId });
  recover(restored, 2);
  assert.equal(restored.getScope(scope).status, 'reconciling');
  assert.equal(restored.getScope(scope).exchangeAsOfMs, signalTime);
  assert.equal(restored.getIntents(scope).length, 0);
  assert.throws(() => restored.stageIntent(scope, draft), { code: 'scopeUnavailable' });
  assert.match(stableId, /^[0-9a-f-]{36}$/u);
});
