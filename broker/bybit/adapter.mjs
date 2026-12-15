import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireBybitAccountLock } from './account-lock.mjs';
import { BybitBrokerError, createBybitBroker, uidOf } from './broker.mjs';
import { createBybitV5 } from './v5-client.mjs';

function releaseOnClose(broker, release) {
  let closing;
  return {
    ...broker,
    close() {
      closing ??= (async () => {
        try { await broker.close(); } finally { await release(); }
      })();
      return closing;
    },
  };
}

/** Host-only factory. `connection` comes from Cozy, never from a strategy. */
export async function createCozyBybitBroker({ agentId, stateDirectory, connection, confirmConnection, connectionCheck = false, strategyTracking = false }, {
  makeClient = createBybitV5, makeBroker = createBybitBroker, acquireAccountLock = acquireBybitAccountLock, fetchImpl,
} = {}) {
  if (connection?.environment !== 'mainnet' || typeof connection.connectionId !== 'string' || !connection.connectionId) {
    throw new BybitBrokerError('Cozy Bybit Mainnet connection is unavailable');
  }
  const { environment, apiKey, apiSecret, origin } = connection;
  let broker;
  try {
    const client = makeClient({ environment, apiKey, apiSecret, origin, fetchImpl });
    const accountUid = uidOf(await client.getKeyInfo());
    broker = await makeBroker({ environment, agentId, stateDirectory, accountUid, exclusive: true, client, confirmConnection,
      ...(strategyTracking && { strategyTracking }) });
    await broker.verifyAccount();
    if (connectionCheck) return broker;
    const release = await acquireAccountLock({ environment, accountUid });
    return releaseOnClose(broker, release);
  } catch (error) {
    try { await broker?.close(); } catch { /* Do not surface sensitive third-party errors. */ }
    if (error?.code === 'accountInUse') throw error;
    throw new BybitBrokerError('Could not verify the Bybit account linked to Cozy');
  }
}

async function loadDecisionModule(path, parameters) {
  const { createAdapter: factory } = await import(pathToFileURL(path).href);
  if (typeof factory !== 'function' || factory === createAdapter) {
    throw new BybitBrokerError('The Cozy strategy module must export a separate createAdapter factory');
  }
  return factory(parameters);
}

/** Entry point for COZY_RUNTIME_ADAPTER. Strategy and broker remain independent. */
export async function createAdapter(parameters, {
  env = process.env, loadStrategy = loadDecisionModule, makeBroker = createBybitBroker, acquireAccountLock = acquireBybitAccountLock,
} = {}) {
  const {
    COZY_DECISION_ADAPTER: path,
    COZY_BYBIT_ENVIRONMENT: environment,
    COZY_BYBIT_API_KEY: apiKey,
    COZY_BYBIT_API_SECRET: apiSecret,
    COZY_BYBIT_ACCOUNT_UID: accountUid,
    COZY_BYBIT_POSITION_MODE: mode,
    COZY_BYBIT_EXCLUSIVE_SUBACCOUNT: exclusive,
    COZY_BYBIT_SLIPPAGE_BPS: bps,
  } = env;
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw new BybitBrokerError('Set COZY_DECISION_ADAPTER to an absolute path for a separate trading strategy');
  }
  if (bps !== undefined && !/^\d{1,4}$/.test(bps)) {
    throw new BybitBrokerError('COZY_BYBIT_SLIPPAGE_BPS must be a whole number');
  }

  // Local strategy modules are trusted user code but do not need the broker
  // credentials in their environment or the environment of their children.
  if (env === process.env) {
    delete env.COZY_BYBIT_API_KEY;
    delete env.COZY_BYBIT_API_SECRET;
  }
  let strategy;
  try { strategy = await loadStrategy(path, parameters); }
  catch { throw new BybitBrokerError('Could not load the configured Cozy trading strategy'); }
  if (typeof strategy?.decide !== 'function' || strategy.observationOnly === true) {
    throw new BybitBrokerError('Select a trading strategy with decide, not an observation-only strategy');
  }
  const broker = await makeBroker({
    ...parameters, apiKey, apiSecret, environment, accountUid,
    exclusive: exclusive === 'true',
    requireSubaccount: true,
    positionMode: mode === 'one-way' ? 'oneWay' : mode,
    ...(bps !== undefined && { slippageBps: Number(bps) }),
  });
  try {
    await broker.verifyAccount();
    const release = await acquireAccountLock({ environment, accountUid });
    return { decide: strategy.decide.bind(strategy), broker: releaseOnClose(broker, release) };
  } catch (error) {
    try { await broker.close(); } catch { /* No sensitive third-party errors. */ }
    if (error?.code === 'accountInUse') throw error;
    throw new BybitBrokerError('Could not verify the configured Bybit subaccount');
  }
}
