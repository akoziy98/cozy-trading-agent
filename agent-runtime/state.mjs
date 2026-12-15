import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireRecoverableLock } from './recoverable-lock.mjs';

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function openState(directory, agentId) {
  if (!uuid.test(agentId)) throw new Error('Cozy agent ID must be a UUID');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, 'runtime.lock');
  const release = await acquireRecoverableLock(lockPath);
  let closed = false;

  async function read(name) {
    try {
      return JSON.parse(await readFile(join(directory, `${name}.json`), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  async function write(name, value) {
    if (closed) throw new Error('Runtime state is closed');
    const temp = join(directory, `${name}.${randomUUID()}.tmp`);
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, join(directory, `${name}.json`));
    const dir = await open(directory);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    await release();
  }

  function operationKey(id) {
    if (!uuid.test(id)) throw new Error('Cozy operation ID must be a UUID');
    return `operation-${id}`;
  }

  try {
    const identity = await read('identity') ?? { agentId, runId: randomUUID() };
    if (identity.agentId !== agentId || !uuid.test(identity.runId)) throw new Error('Runtime state belongs to another agent');
    const stop = await read('stop');
    const strategyBinding = await read('strategy-binding');
    if (stop && !Number.isInteger(stop.version)) throw new Error('Invalid stop marker');
    await write('identity', identity);
    return {
      runId: identity.runId,
      stop,
      strategyBinding,
      load: (id) => read(operationKey(id)),
      save: (id, value) => write(operationKey(id), value),
      saveStop: (version) => write('stop', { version }),
      saveStrategyBinding: (binding) => write('strategy-binding', binding),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
