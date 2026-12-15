import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acquireRecoverableLock } from '../../agent-runtime/recoverable-lock.mjs';

const accountLocksDirectory = join(homedir(), '.config/cozy/runtimes/.bybit-accounts');

export async function acquireBybitAccountLock({ environment, accountUid, directory = accountLocksDirectory }) {
  if (!['mainnet', 'testnet'].includes(environment) || typeof accountUid !== 'string' || !/^[1-9][0-9]{0,19}$/.test(accountUid)) {
    throw new Error('Bybit account lock requires a verified account identity');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${environment}-${accountUid}.lock`);
  try {
    return await acquireRecoverableLock(path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const conflict = new Error('Another local Cozy runtime already holds this Bybit account. Stop that runtime or use a different Bybit subaccount.');
    conflict.code = 'accountInUse';
    throw conflict;
  }

}
