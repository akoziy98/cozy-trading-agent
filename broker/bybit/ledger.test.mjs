import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openBrokerLedger } from './ledger.mjs';

const identity = 'testnet:sub-identity:agent-identity';
const create = {
  kind: 'create', ref: 'decision:1874', symbol: 'BTCUSDT', orderLinkId: 'cozy-entry-1874',
  decisionId: '1874',
  body: {
    category: 'linear', symbol: 'BTCUSDT', orderLinkId: 'cozy-entry-1874',
    side: 'Buy', orderType: 'Market', qty: '0.1', timeInForce: 'IOC', positionIdx: 0, reduceOnly: false,
  },
};
const cancel = {
  kind: 'cancel', ref: 'cancel:0871:cozy-entry-1874', symbol: 'BTCUSDT', orderLinkId: 'cozy-entry-1874',
  operationId: '0871',
};

async function fixture(t) {
  const stateDirectory = await fs.mkdtemp(join(tmpdir(), 'cozy-bybit-ledger-'));
  t.after(() => fs.rm(stateDirectory, { recursive: true, force: true }));
  return {
    stateDirectory, path: join(stateDirectory, 'bybit-broker-ledger.json'),
    open: (owner = identity) => openBrokerLedger({ stateDirectory, identity: owner }),
  };
}

test('retains unresolved writes and compact dedup references across close and restart', async (t) => {
  const f = await fixture(t);
  const first = await f.open();
  assert.equal(await first.put(create), true);
  assert.equal(await first.put(cancel), true);
  assert.deepEqual(first.pending(), [create, cancel]);
  assert.equal(await first.complete(create.ref), true);
  assert.equal(first.has(create.ref), true);
  await first.close();

  const second = await f.open();
  assert.deepEqual(second.pending(), [cancel]);
  assert.equal(second.has(create.ref), true);
  assert.equal(await second.put(create), false);
  assert.equal(await second.put(cancel), false);
  assert.equal(await second.complete(create.ref), false);
  assert.deepEqual(second.pending(), [cancel]);
  const data = await fs.readFile(f.path, 'utf8');
  assert.doesNotMatch(data, /"qty"|testnet:sub-identity:agent-identity/);
  assert.equal((await fs.stat(f.path)).mode & 0o777, 0o600);
  await second.close();
});

test('preserves the opened-time anchor in completed positions and pending closing fingerprints across restarts', async (t) => {
  const f = await fixture(t);
  const time = 1_700_000_000_000;
  const complete = { symbol: create.symbol, positionIdx: 0, side: 'Buy', size: '0.1', seq: '13', openedAtMs: time + 7 };
  const entry = { ...create, preparedAt: time };
  const close = { ...create, ref: 'closing:1874', orderLinkId: 'cozy-close-1874', preparedAt: time + 2_000, priorPosition: complete,
    body: { ...create.body, side: 'Sell', orderLinkId: 'cozy-close-1874', reduceOnly: true } };
  const first = await f.open();
  await first.put(entry);
  await assert.rejects(first.complete(entry.ref, { ...complete, openedAtMs: time - 1 }), /invalid|corrupt/i);
  assert.equal(await first.complete(entry.ref, complete), true);
  assert.equal(await first.put(close), true);
  await first.close();
  const { data } = JSON.parse(await fs.readFile(f.path, 'utf8'));
  const legacyFingerprint = createHash('sha256').update(JSON.stringify(close), 'utf8').digest('hex');
  assert.equal(data.entries[1].fingerprint, legacyFingerprint);

  const second = await f.open();
  assert.deepEqual(second.getPosition(create.symbol, 0), complete);
  assert.deepEqual(second.pending(), [close]);
  assert.equal(await second.put(close), false);
  const remaining = { ...complete, size: '0.05', seq: '14' };
  await assert.rejects(second.complete(close.ref, { ...remaining, openedAtMs: time + 2_001 }), /invalid|corrupt/i);
  assert.equal(await second.complete(close.ref, remaining), true);
  await second.close();

  const third = await f.open();
  assert.deepEqual(third.getPosition(create.symbol, 0), remaining);
  await third.close();
});

test('persists entry setup and price deviation from a staged entry only on its completed position proof', async (t) => {
  const f = await fixture(t);
  const preparedAt = 1_700_000_000_000;
  const entry = { ...create, preparedAt, entrySetup: 'continuation', entryPriceDeltaPct: -6.325 };
  const proof = { symbol: create.symbol, positionIdx: 0, side: 'Buy', size: '0.1', seq: '13', openedAtMs: preparedAt + 7 };
  const dispatch = await f.open();
  assert.equal(await dispatch.put(entry), true);
  assert.equal(await dispatch.noteOrderId(entry.ref, 'bybit-entry-123'), true);
  assert.equal(dispatch.getPosition(create.symbol, 0), undefined);
  await dispatch.close();

  const reconcile = await f.open();
  assert.deepEqual(reconcile.pending(), [{ ...entry, orderId: 'bybit-entry-123' }]);
  assert.equal(await reconcile.put(entry), false);
  await assert.rejects(reconcile.put({ ...entry, entrySetup: 'reversal' }), { code: 'referenceConflict' });
  await assert.rejects(reconcile.put({ ...entry, entryPriceDeltaPct: -4.5 }), { code: 'referenceConflict' });
  await assert.rejects(reconcile.complete(entry.ref, { ...proof, entrySetup: 'reversal' }), { code: 'corrupt' });
  await assert.rejects(reconcile.complete(entry.ref, { ...proof, entryPriceDeltaPct: -4.5 }), { code: 'corrupt' });
  await assert.rejects(reconcile.complete(entry.ref, { ...proof, openedAtMs: preparedAt - 1 }), { code: 'corrupt' });
  assert.equal(reconcile.getPosition(create.symbol, 0), undefined);
  assert.equal(await reconcile.complete(entry.ref, proof), true);
  await reconcile.close();

  const inspect = await f.open();
  assert.deepEqual(inspect.getPosition(create.symbol, 0), { ...proof, entrySetup: 'continuation', entryPriceDeltaPct: -6.325 });
  assert.deepEqual(inspect.pending(), []);
  assert.equal(await inspect.put(entry), false);
  await inspect.close();
});

test('preserves proved entry metadata through a partial reduce-only fill across restarts', async (t) => {
  const f = await fixture(t);
  const preparedAt = 1_700_000_000_000;
  const entry = { ...create, preparedAt, entrySetup: 'reversal', entryPriceDeltaPct: 3.125 };
  const proof = { symbol: create.symbol, positionIdx: 0, side: 'Buy', size: '0.1', seq: '13', openedAtMs: preparedAt + 7 };
  const dispatch = await f.open();
  await dispatch.put(entry);
  await dispatch.complete(entry.ref, proof);
  const close = { ...create, ref: 'closing:1874', orderLinkId: 'cozy-close-1874', preparedAt: preparedAt + 2_000,
    priorPosition: dispatch.getPosition(create.symbol, 0),
    body: { ...create.body, side: 'Sell', orderLinkId: 'cozy-close-1874', reduceOnly: true } };
  await dispatch.put(close);
  await dispatch.close();

  const reconcile = await f.open();
  assert.deepEqual(reconcile.pending()[0].priorPosition, { ...proof, entrySetup: 'reversal', entryPriceDeltaPct: 3.125 });
  assert.equal(await reconcile.put(close), false);
  const remaining = { ...proof, size: '0.05', seq: '14' };
  assert.equal(await reconcile.complete(close.ref, remaining), true);
  await reconcile.close();

  const inspect = await f.open();
  assert.deepEqual(inspect.getPosition(create.symbol, 0), { ...remaining, entrySetup: 'reversal', entryPriceDeltaPct: 3.125 });
  const finalClose = { ...close, ref: 'closing:1875', orderLinkId: 'cozy-close-1875', preparedAt: preparedAt + 4_000,
    priorPosition: inspect.getPosition(create.symbol, 0), body: { ...close.body, orderLinkId: 'cozy-close-1875', qty: '0.05' } };
  await inspect.put(finalClose);
  assert.equal(await inspect.complete(finalClose.ref, null), true);
  assert.equal(inspect.getPosition(create.symbol, 0), undefined);
  await inspect.close();
});

test('rejects entry setup on anything other than a staged non-reducing entry', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const preparedAt = 1_700_000_000_000;
  for (const record of [
    { ...cancel, entrySetup: 'continuation' },
    { ...create, entrySetup: 'continuation' },
    { ...create, preparedAt: 0, entrySetup: 'continuation' },
    { ...create, preparedAt, entrySetup: 'continuation', body: { ...create.body, reduceOnly: true } },
    { ...create, preparedAt, entrySetup: 'continuation', body: { ...create.body, reduceOnly: undefined } },
    { ...create, preparedAt, entrySetup: 'breakout' },
    { ...create, preparedAt, entrySetup: { setup: 'continuation' } },
    { ...create, preparedAt, entrySetup: null },
  ]) await assert.rejects(ledger.put(record), { code: 'invalidRecord' });
  assert.deepEqual(ledger.pending(), []);
  await ledger.close();
});

test('rejects invalid price deviation and prohibits it on a cancelling or reducing record', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const preparedAt = 1_700_000_000_000;
  for (const record of [
    ...[0, Infinity, NaN, 1_000_001, -1_000_001, '6.5', null].map((entryPriceDeltaPct) => ({ ...create, preparedAt, entryPriceDeltaPct })),
    { ...cancel, entryPriceDeltaPct: -6.325 },
    { ...create, entryPriceDeltaPct: -6.325 },
    { ...create, preparedAt, body: { ...create.body, reduceOnly: true }, entryPriceDeltaPct: -6.325 },
  ]) await assert.rejects(ledger.put(record), { code: 'invalidRecord' });
  assert.deepEqual(ledger.pending(), []);
  await ledger.close();
});

test('does not store position setup for rejected or disputed entries', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const entry = { ...create, preparedAt: 1_700_000_000_000, entrySetup: 'continuation' };
  await ledger.put(entry);
  await ledger.complete(entry.ref);
  assert.equal(ledger.getPosition(create.symbol, 0), undefined);

  const disputed = { ...entry, ref: 'decision:1875', orderLinkId: 'cozy-entry-1875',
    body: { ...entry.body, orderLinkId: 'cozy-entry-1875' } };
  await ledger.put(disputed);
  await ledger.complete(disputed.ref, null, true);
  assert.equal(ledger.getPosition(create.symbol, 0), undefined);
  assert.equal(ledger.isDisputed(create.symbol, 0), true);
  await ledger.close();
  assert.doesNotMatch(await fs.readFile(f.path, 'utf8'), /"entrySetup"/);
});

test('rejects reused references with different content before and after completion', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  assert.equal(await ledger.put(create), true);
  assert.equal(await ledger.put({ ...create, body: Object.fromEntries(Object.entries(create.body).reverse()) }), false);
  await assert.rejects(ledger.put({ ...create, body: { ...create.body, qty: '0.2' } }), /reference.*different/i);
  assert.deepEqual(ledger.pending(), [create]);
  await ledger.complete(create.ref);
  await assert.rejects(ledger.put({ ...create, kind: 'cancel' }), /reference.*different/i);
  await assert.rejects(ledger.complete('unknown'), /unknown.*reference/i);
  await ledger.close();
});

test('serializes competing writes, snapshots caller input and isolates read-only snapshots', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const first = structuredClone(create);
  const writes = [ledger.put(first), ledger.put(create), ledger.put(cancel), ledger.complete(create.ref)];
  first.body.qty = '999';
  assert.deepEqual(await Promise.all(writes), [true, false, true, true]);

  const before = await fs.stat(f.path);
  const snapshot = ledger.pending();
  snapshot[0].symbol = 'ETHUSDT';
  snapshot.length = 0;
  assert.equal(ledger.has(cancel.ref), true);
  assert.deepEqual(ledger.pending(), [cancel]);
  assert.equal((await fs.stat(f.path)).mtimeMs, before.mtimeMs);
  await ledger.close();

  const reopened = await f.open();
  assert.deepEqual(reopened.pending(), [cancel]);
  assert.equal(reopened.has(create.ref), true);
  await reopened.close();
});

test('rejects wrong identity, tampered state, and truncated state without rewriting', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  await ledger.put(create);
  await ledger.close();

  const original = await fs.readFile(f.path, 'utf8');
  await assert.rejects(f.open('mainnet:sub-identity:agent-identity'), /identity/i);
  assert.equal(await fs.readFile(f.path, 'utf8'), original);
  const tampered = original.replace('"BTCUSDT"', '"ETHUSDT"');
  for (const invalid of [tampered, original.slice(0, -5)]) {
    await fs.writeFile(f.path, invalid);
    await assert.rejects(f.open(), /invalid|corrupt/i);
    assert.equal(await fs.readFile(f.path, 'utf8'), invalid);
  }
});

test('rejects secret-shaped fields, malformed records and inconsistent identifiers before staging', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  for (const record of [
    { ...create, apiKey: 'fixture-secret' },
    { ...create, body: { ...create.body, headers: { Authorization: 'fixture-secret' } } },
    { ...create, body: { ...create.body, qty: 'fixture-secret' } },
    { ...create, body: { ...create.body, orderLinkId: 'some-other-id' } },
    { ...create, orderLinkId: undefined, body: undefined },
    { ...cancel, orderLinkId: undefined },
    { ...cancel, symbol: 'wrong-symbol' },
  ]) await assert.rejects(ledger.put(record), /invalid.*record/i);
  assert.deepEqual(ledger.pending(), []);
  assert.doesNotMatch(await fs.readFile(f.path, 'utf8'), /fixture-secret/);
  await ledger.close();
});

test('rejects unsafe permissions and symlink journals', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  await ledger.close();
  await fs.chmod(f.path, 0o644);
  await assert.rejects(f.open(), /unsafe|permissions/i);
  const target = join(f.stateDirectory, 'moved.json');
  await fs.rename(f.path, target);
  await fs.chmod(target, 0o600);
  await fs.symlink(target, f.path);
  await assert.rejects(f.open(), /unsafe|journal/i);
  assert.equal((await fs.lstat(f.path)).isSymbolicLink(), true);
});

test('keeps state unchanged and cleans temp files if atomic rename fails', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const original = await fs.readFile(f.path, 'utf8');
  const rename = fs.rename.bind(fs);
  const injected = t.mock.method(fs, 'rename', async (source, target) => {
    if (target === f.path) throw new Error('injected rename failure');
    return rename(source, target);
  });
  await assert.rejects(ledger.put(create), /write/i);
  assert.deepEqual(ledger.pending(), []);
  assert.equal(ledger.has(create.ref), false);
  assert.deepEqual(await fs.readdir(f.stateDirectory), ['bybit-broker-ledger.json']);
  assert.equal(await fs.readFile(f.path, 'utf8'), original);
  injected.mock.restore();

  assert.equal(await ledger.put(create), true);
  await ledger.close();
});

test('waits for both fsyncs and poisons the handle on a failure after rename', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const steps = [];
  const originalOpen = fs.open.bind(fs);
  const originalRename = fs.rename.bind(fs);
  const dirSync = Promise.withResolvers();
  const canFinish = Promise.withResolvers();
  const opens = t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    const originalSync = handle.sync.bind(handle);
    if (args[0] === f.stateDirectory) {
      handle.sync = async () => {
        steps.push('directory');
        dirSync.resolve();
        await canFinish.promise;
        throw new Error('injected directory fsync failure');
      };
    } else {
      handle.sync = async () => {
        steps.push('file');
        return originalSync();
      };
    }
    return handle;
  });
  const renames = t.mock.method(fs, 'rename', async (...args) => {
    steps.push('rename');
    return originalRename(...args);
  });
  let settled = false;
  const staging = ledger.put(create);
  void staging.then(() => { settled = true; }, () => { settled = true; });
  try {
    await dirSync.promise;
    assert.equal(settled, false);
    assert.deepEqual(steps, ['file', 'rename', 'directory']);
  } finally { canFinish.resolve(); }
  await assert.rejects(staging, /uncertain|durability/i);
  assert.throws(() => ledger.pending(), /uncertain|reopen/i);
  await assert.rejects(ledger.put(cancel), /uncertain|reopen/i);
  opens.mock.restore();
  renames.mock.restore();
  await ledger.close();

  const reopened = await f.open();
  assert.deepEqual(reopened.pending(), [create]);
  assert.equal(await reopened.put(create), false);
  await reopened.close();
});


test('allows only one live handle per directory and drains admitted writes before release', async (t) => {
  const f = await fixture(t);
  const opens = await Promise.allSettled([f.open(), f.open()]);
  const opened = opens.find(({ status }) => status === 'fulfilled').value;
  const rejected = opens.find(({ status }) => status === 'rejected').reason;
  assert.match(rejected.message, /already open/i);

  const staging = opened.put(create);
  const closing = opened.close();
  await assert.rejects(opened.put(cancel), /closed/i);
  assert.equal(await staging, true);
  await closing;
  const ledger = await f.open();
  assert.deepEqual(ledger.pending(), [create]);
  await ledger.close();
});

test('rejects new references at capacity without evicting pending work or completed refs', async (t) => {
  const f = await fixture(t);
  const first = await f.open();
  await first.put(create);
  await first.put(cancel);
  await first.complete(cancel.ref);
  await first.close();

  // Seed the durable file directly to exercise capacity without 16,000 fsyncs.
  const { data } = JSON.parse(await fs.readFile(f.path, 'utf8'));
  const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
  for (let n = data.entries.length; n < 16_384; n++) {
    const ref = 'prior:' + n;
    data.entries.push({ ref, fingerprint: digest(JSON.stringify({ kind: 'cancel', ref, symbol: 'BTCUSDT', orderId: 'old-order' })) });
  }
  await fs.writeFile(f.path, JSON.stringify({ data, checksum: digest(JSON.stringify(data)) }));
  const ledger = await f.open();
  const next = { ...create, ref: 'next' };
  await assert.rejects(ledger.put(next), /capacity/i);
  assert.equal(ledger.has(next.ref), false);
  assert.deepEqual(ledger.pending(), [create]);
  assert.equal(ledger.has(cancel.ref), true);
  assert.equal(await ledger.put(cancel), false);
  assert.equal(await ledger.complete(create.ref), true);
  assert.deepEqual(ledger.pending(), []);
  assert.equal(ledger.has(create.ref), true);
  await ledger.close();
});

test('does not move the live journal into a replaced state directory', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  await ledger.put(create);
  const displaced = f.stateDirectory + '-displaced';
  t.after(() => fs.rm(displaced, { recursive: true, force: true }));
  await fs.rename(f.stateDirectory, displaced);
  await fs.mkdir(f.stateDirectory, { mode: 0o700 });
  await assert.rejects(ledger.put(cancel), /write|directory/i);
  assert.deepEqual(await fs.readdir(f.stateDirectory), []);
  await ledger.close();
});

test('persists an acknowledged order ID without changing the staged create fingerprint', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const exchangeOrderId = 'bybit-order-a123';
  assert.equal(await ledger.put(create), true);
  assert.equal(await ledger.noteOrderId(create.ref, exchangeOrderId), true);
  assert.equal(await ledger.noteOrderId(create.ref, exchangeOrderId), false);
  assert.deepEqual(ledger.pending(), [{ ...create, orderId: exchangeOrderId }]);
  assert.equal(await ledger.put(create), false);
  await ledger.close();

  const reopened = await f.open();
  assert.deepEqual(reopened.pending(), [{ ...create, orderId: exchangeOrderId }]);
  assert.equal(await reopened.put(create), false);
  assert.equal(await reopened.noteOrderId(create.ref, exchangeOrderId), false);
  await assert.rejects(reopened.noteOrderId(create.ref, 'bybit-order-b456'), /different.*order ID|order ID.*already/i);
  assert.deepEqual(reopened.pending(), [{ ...create, orderId: exchangeOrderId }]);
  assert.equal(await reopened.complete(create.ref), true);
  assert.equal(await reopened.put(create), false);
  await reopened.close();
});

test('accepts only a valid exchange ID on a pending create and cannot override a staged ID', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  const id = 'x'.repeat(64);
  await ledger.put({ ...create, orderId: id });
  await ledger.put(cancel);

  for (const invalid of ['', 'bad id', 'x'.repeat(65), 42]) {
    await assert.rejects(ledger.noteOrderId(create.ref, invalid), /invalid.*order ID/i);
  }
  await assert.rejects(ledger.noteOrderId(cancel.ref, id), /pending create/i);
  await assert.rejects(ledger.noteOrderId('unknown', id), /unknown.*reference/i);
  await assert.rejects(ledger.noteOrderId(create.ref, 'conflicting-id'), /different.*order ID|order ID.*already/i);
  assert.equal(await ledger.noteOrderId(create.ref, id), false);
  await ledger.complete(create.ref);
  await assert.rejects(ledger.noteOrderId(create.ref, id), /pending create/i);
  await ledger.close();
});

test('rejects invalid acknowledged IDs even in a journal with a valid envelope checksum', async (t) => {
  const f = await fixture(t);
  const ledger = await f.open();
  await ledger.put(create);
  await ledger.close();

  const { data } = JSON.parse(await fs.readFile(f.path, 'utf8'));
  data.entries[0].ackOrderId = 'x'.repeat(65);
  const checksum = createHash('sha256').update(JSON.stringify(data), 'utf8').digest('hex');
  await fs.writeFile(f.path, JSON.stringify({ data, checksum }));
  await assert.rejects(f.open(), /invalid|corrupt/i);
});
