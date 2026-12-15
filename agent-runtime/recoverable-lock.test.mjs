import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireRecoverableLock } from './recoverable-lock.mjs';

test('one contender can recover a dead PID and a live owner remains protected', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lock-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'runtime.lock');
  await writeFile(path, '999999999\n', { mode: 0o600 });
  const attempts = await Promise.allSettled([acquireRecoverableLock(path), acquireRecoverableLock(path)]);
  const holders = attempts.filter(({ status }) => status === 'fulfilled');
  assert.equal(holders.length, 1);
  await assert.rejects(acquireRecoverableLock(path), (error) => error.code === 'EEXIST');
  await holders[0].value();
});

test('an unfinished or invalid owner record cannot be stolen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lock-preserve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'runtime.lock');
  await writeFile(path, '', { mode: 0o600 });
  await assert.rejects(acquireRecoverableLock(path), (error) => error.code === 'EEXIST');
});

test('a process crash releases the staging lock before and after PID publication', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lock-process-crash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'runtime.lock');
  const moduleUrl = new URL('./recoverable-lock.mjs', import.meta.url).href;
  const sources = [
    `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1] + '.sqlite'); db.exec('BEGIN EXCLUSIVE');`,
    `import { acquireRecoverableLock } from ${JSON.stringify(moduleUrl)}; await acquireRecoverableLock(process.argv[1]);`,
  ];
  // Initialize the private lock inode, then fill it using a separate process.
  await (await acquireRecoverableLock(path))();
  for (const source of sources) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `${source} console.log('locked'); setInterval(() => {}, 100);`, path],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    await Promise.race([once(child.stdout, 'data'), exited.then(() => assert.fail('Child exited before acquiring the lock'))]);
    await assert.rejects(acquireRecoverableLock(path), { code: 'EEXIST' });
    child.kill('SIGKILL');
    await exited;
    await (await acquireRecoverableLock(path))();
  }
});
