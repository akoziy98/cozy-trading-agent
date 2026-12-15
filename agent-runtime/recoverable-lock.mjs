import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const conflict = () => Object.assign(new Error('Runtime lock is held'), { code: 'EEXIST' });

async function deadOwner(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 2 || info.size > 12 || (process.getuid && info.uid !== process.getuid())) return false;
    const pid = Number((await file.readFile('utf8')).match(/^([1-9]\d{0,9})\n$/)?.[1]);
    if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) return false;
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return { ino: info.ino, dev: info.dev };
    }
    return false;
  } finally { await file.close(); }
}

export async function acquireRecoverableLock(path) {
  const leasePath = `${path}.sqlite`;
  try { await (await open(leasePath, 'wx', 0o600)).close(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const guard = await lstat(leasePath);
  if (!guard.isFile() || (guard.mode & 0o077) || (process.getuid && guard.uid !== process.getuid())) throw conflict();
  const database = new DatabaseSync(leasePath, { timeout: 0, allowExtension: false });
  try { database.exec('BEGIN EXCLUSIVE'); }
  catch (error) {
    database.close();
    if (error.errcode === 5 || error.errcode === 6) throw conflict();
    throw error;
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  let published = false;
  try {
    const owner = await lstat(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (owner) {
      const dead = await deadOwner(path).catch(() => undefined);
      if (!dead || dead.ino !== owner.ino || dead.dev !== owner.dev) throw conflict();
      await unlink(path);
    }
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(`${process.pid}\n`); await handle.sync(); }
    finally { await handle.close(); }
    await link(temp, path);
    published = true;
  } finally {
    try { await unlink(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    finally { if (!published) database.close(); }
  }
  let release;
  return () => release ??= (async () => {
    try { await unlink(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    finally { database.close(); }
  })();
}
