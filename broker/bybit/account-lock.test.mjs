import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireBybitAccountLock } from './account-lock.mjs';

test('only one writer can claim an account UID and release allows the next writer', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cozy-account-lock-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const account = { directory, environment: 'mainnet', accountUid: '456' };
  const both = await Promise.allSettled([acquireBybitAccountLock(account), acquireBybitAccountLock(account)]);
  const acquired = both.filter(({ status }) => status === 'fulfilled');
  const failed = both.filter(({ status }) => status === 'rejected');
  assert.equal(acquired.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'accountInUse');
  const [name] = await readdir(directory);
  assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);

  const releaseOther = await acquireBybitAccountLock({ ...account, accountUid: '123' });
  const releaseTestnet = await acquireBybitAccountLock({ ...account, environment: 'testnet' });
  await Promise.all([acquired[0].value(), acquired[0].value()]);
  const releaseNext = await acquireBybitAccountLock(account);
  await Promise.all([releaseOther(), releaseTestnet(), releaseNext()]);
  assert.deepEqual((await readdir(directory)).filter((entry) => !entry.endsWith('.lock.sqlite')), []);
});
