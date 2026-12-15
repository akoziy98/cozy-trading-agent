import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { acquireBybitAccountLock } from '../broker/bybit/account-lock.mjs';
import { uidOf } from '../broker/bybit/broker.mjs';
import { createBybitV5 } from '../broker/bybit/v5-client.mjs';
import { readContextBody } from './agent-market-context.mjs';
import { isCozyProfileToken, readCozyOrigin } from './cozy-credentials.mjs';
import { RuntimeLaunchError } from './runtime-launch.mjs';
import { openState, uuid } from './state.mjs';

const symbolPattern = /^[A-Z0-9]{1,32}USDT$/;
const decimal = /^\d{1,24}(?:\.\d{1,18})?$/;
const orderIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const orderLinkPattern = /^[A-Za-z0-9_-]{1,36}$/;
const workingStatuses = new Set(['Created', 'New', 'PartiallyFilled', 'Untriggered', 'Triggered', 'Active']);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

async function request(fetchImpl, endpoint, token, body) {
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new RuntimeLaunchError('Could not reach Cozy to recover Stop.');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new RuntimeLaunchError('Cozy declined Stop recovery. Check that the selected runtime has exited and its Stop is still unresolved.');
  }
  try {
    return await readContextBody(response);
  } catch {
    throw new RuntimeLaunchError('Cozy returned an invalid Stop recovery response.');
  }
}

async function readBinding(directory, agentId, cozyOrigin) {
  try {
    const read = async (name) => JSON.parse(await readFile(join(directory, name + '.json'), 'utf8'));
    const [identity, binding] = await Promise.all([read('identity'), read('strategy-binding')]);
    if (identity?.agentId === agentId && matches(identity.runId, uuid) &&
      binding?.kind === 'block58' && binding.agentId === agentId && binding.cozyOrigin === cozyOrigin &&
      ['mainnet', 'testnet'].includes(binding.environment) && ['oneWay', 'hedge'].includes(binding.positionMode) &&
      matches(binding.accountFingerprint, /^[0-9a-f]{64}$/)) return { runId: identity.runId, binding };
  } catch { /* Treat unavailable and malformed local state as an unverified binding. */ }
  throw new RuntimeLaunchError('Stop recovery needs the existing local runtime state and its verified Bybit account binding.');
}

async function readCensus(client, mode) {
  const [positions, orders] = await Promise.all([client.getPositions(), client.getOpenOrders()]);
  if (!Array.isArray(positions) || !Array.isArray(orders)) throw new Error('Invalid census');
  const validSlot = ({ symbol, positionIdx }) => matches(symbol, symbolPattern) &&
    (mode === 'oneWay' ? positionIdx === 0 : positionIdx === 1 || positionIdx === 2);
  const positionKeys = new Set();
  const openPositions = positions.flatMap((row) => {
    const { symbol, positionIdx, size, side } = row ?? {};
    const key = symbol + ':' + positionIdx;
    if (!validSlot({ symbol, positionIdx }) || !matches(size, decimal) || positionKeys.has(key)) {
      throw new Error('Invalid position');
    }
    positionKeys.add(key);
    if (!/[1-9]/.test(size)) return [];
    if (!['Buy', 'Sell'].includes(side) || (positionIdx === 1 && side !== 'Buy') || (positionIdx === 2 && side !== 'Sell')) {
      throw new Error('Invalid position side');
    }
    return [{ symbol, positionIdx, size }];
  });
  const orderIds = new Set();
  const openOrders = orders.map((row) => {
    const { symbol, positionIdx, orderId, orderLinkId, orderStatus } = row ?? {};
    if (!validSlot({ symbol, positionIdx }) || !matches(orderId, orderIdPattern) || orderIds.has(orderId) ||
      (orderLinkId !== undefined && orderLinkId !== '' && !matches(orderLinkId, orderLinkPattern)) ||
      !workingStatuses.has(orderStatus)) throw new Error('Invalid working order');
    orderIds.add(orderId);
    return { symbol, orderId, ...(orderLinkId && { orderLinkId }), status: orderStatus };
  });
  if (openPositions.length > 100 || openOrders.length > 100) throw new Error('Census exceeds operation size');
  return {
    positions: openPositions.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.positionIdx - b.positionIdx),
    orders: openOrders.sort((a, b) => a.orderId.localeCompare(b.orderId)),
  };
}

export async function recoverInterruptedStop(env = process.env, {
  fetchImpl = fetch, openStore = openState, makeClient = createBybitV5, lockAccount = acquireBybitAccountLock,
} = {}) {
  const { COZY_AGENT_ID: agentId, COZY_API_ORIGIN: origin, COZY_MCP_TOKEN: token, COZY_RUNTIME_STATE_DIR: statePath,
    COZY_MCP_BYBIT_API_KEY: apiKey, COZY_MCP_BYBIT_API_SECRET: apiSecret } = env;
  if (!matches(agentId, uuid) || !isCozyProfileToken(token)) {
    throw new RuntimeLaunchError('Set COZY_AGENT_ID and the Cozy profile token in COZY_MCP_TOKEN to recover Stop.');
  }
  let cozyOrigin;
  try { cozyOrigin = readCozyOrigin(origin); } catch {
    throw new RuntimeLaunchError('Set COZY_API_ORIGIN to the selected Cozy installation.');
  }
  if (!matches(apiKey, /^[A-Za-z0-9_-]{1,128}$/) || !matches(apiSecret, /^[!-~]{1,512}$/)) {
    throw new RuntimeLaunchError('Set COZY_MCP_BYBIT_API_KEY and COZY_MCP_BYBIT_API_SECRET to the matching read-only Bybit key.');
  }
  const directory = statePath ? resolve(statePath) : join(homedir(), '.config/cozy/runtimes', agentId);
  const { runId, binding } = await readBinding(directory, agentId, cozyOrigin);
  const endpoint = cozyOrigin + `/api/agent/v1/agents/${agentId}/stop-recovery`;
  const { operationId, commandVersion, revision, environment } = await request(fetchImpl, endpoint, token, { runId }) ?? {};
  if (!matches(operationId, uuid) || !Number.isSafeInteger(commandVersion) || commandVersion < 1 ||
    !Number.isSafeInteger(revision) || revision < 1 || environment !== binding.environment) {
    throw new RuntimeLaunchError('Cozy did not return a matching Stop recovery operation.');
  }

  let store;
  try { store = await openStore(directory, agentId); } catch {
    throw new RuntimeLaunchError('Could not lock the existing local runtime state. Check that the previous process has stopped.');
  }
  try {
    if (store.runId !== runId || !isDeepStrictEqual(store.strategyBinding, binding)) {
      throw new RuntimeLaunchError('The local runtime state changed while starting Stop recovery.');
    }
    let client, accountUid;
    try {
      client = makeClient({ environment, apiKey, apiSecret, fetchImpl });
      const key = await client.getKeyInfo();
      accountUid = uidOf(key);
      if (key?.readOnly !== 1 || !accountUid ||
        createHash('sha256').update(environment + ':' + accountUid).digest('hex') !== binding.accountFingerprint) {
        throw new Error('Account mismatch');
      }
    } catch {
      throw new RuntimeLaunchError('Stop recovery requires a matching read-only Bybit key for the verified account.');
    }
    let releaseAccount;
    try { releaseAccount = await lockAccount({ environment, accountUid }); } catch {
      throw new RuntimeLaunchError('Could not lock the verified Bybit account for Stop recovery.');
    }
    try {
      let result;
      try {
        result = await readCensus(client, binding.positionMode);
        const verification = await readCensus(client, binding.positionMode);
        if (!isDeepStrictEqual(result, verification)) throw new Error('Census changed');
      } catch {
        throw new RuntimeLaunchError('Stop remains unresolved. A complete and stable Bybit census is unavailable.');
      }
      await store.saveStop(commandVersion);
      const { operation } = await request(fetchImpl, endpoint, token, { runId, operationId, commandVersion, result }) ?? {};
      if (operation?.id !== operationId || operation.type !== 'stop' || operation.status !== 'completed' ||
        !isDeepStrictEqual(operation.result, result)) {
        throw new RuntimeLaunchError('Cozy did not confirm the Stop recovery result.');
      }
      return { operationId, commandVersion, result };
    } finally { await releaseAccount(); }
  } finally { await store.close(); }
}
