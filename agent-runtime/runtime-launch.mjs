import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { stat } from 'node:fs/promises';
import { readContextBody } from './agent-market-context.mjs';
import { isCozyProfileToken, isCozyScopedToken, readCozyOrigin } from './cozy-credentials.mjs';
import { CozyRateLimitError, readCozyRateLimit, retryDelay } from './cozy-rate-limit.mjs';
import { openState, uuid } from './state.mjs';
import { readPositionRiskLimits } from './decisions/position-risk.mjs';
import { readExecutionSettings } from './execution-settings.mjs';
import { createStrategyPineReader } from '../pine-local/strategy-pine.mjs';
import { createBlock58Runtime, readBlock58Policy } from './block58-runtime.mjs';

export class RuntimeLaunchError extends Error {}

export function readRuntimeArguments(args) {
  if (args.length === 1 && args[0] === '--recover-stop') return { recoverStop: true };
  if (args.includes('--disable-strategy-state')) {
    const remaining = args.filter((arg) => arg !== '--disable-strategy-state');
    if (args.length !== 3 || remaining[0] !== '--strategy-plan' || !isAbsolute(remaining[1] ?? ''))
      throw new RuntimeLaunchError('Use --disable-strategy-state with the current absolute --strategy-plan path.');
    return { ...readRuntimeArguments(remaining), disableStrategyState: true };
  }
  const dynamicsCount = args.filter((arg) => arg === '--dynamics-rules').length;
  const flatCount = args.filter((arg) => arg === '--require-flat').length;
  const dynamicsRules = dynamicsCount > 0;
  const requireFlat = flatCount > 0;
  const planIndex = args.indexOf('--strategy-plan');
  const planSpecified = planIndex !== -1;
  const strategyPlanPath = planSpecified ? args[planIndex + 1] : undefined;
  if (planSpecified && (args.lastIndexOf('--strategy-plan') !== planIndex ||
      typeof strategyPlanPath !== 'string' || !isAbsolute(strategyPlanPath))) {
    throw new RuntimeLaunchError('Use --strategy-plan once with an absolute path.');
  }
  const ordinaryArgs = planSpecified ? args.slice(0, planIndex).concat(args.slice(planIndex + 2)) : args;
  const remaining = ordinaryArgs.filter((arg) => !['--dynamics-rules', '--require-flat'].includes(arg));
  const connectionCheck = remaining.length === 1 && remaining[0] === '--check-connection';
  const minutes = remaining.length === 2 && remaining[0] === '--entry-minutes' && /^\d{1,4}$/.test(remaining[1]) ?
    Number(remaining[1]) : undefined;
  if (planSpecified && (connectionCheck || dynamicsRules)) {
    throw new RuntimeLaunchError('Use --strategy-plan separately from --check-connection and --dynamics-rules.');
  }
  if (flatCount > 1 || (requireFlat && (!dynamicsRules || connectionCheck))) {
    throw new RuntimeLaunchError('Use --require-flat once with --dynamics-rules.');
  }
  if (dynamicsCount > 1 || (dynamicsRules && connectionCheck) ||
      (remaining.length && !connectionCheck && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1_440))) {
    throw new RuntimeLaunchError('Use --check-connection separately, or use --strategy-plan /absolute/path or --dynamics-rules with optional --entry-minutes 1–1440.');
  }
  return { connectionCheck, dynamicsRules, minutes, ...(requireFlat && { requireFlat: true }),
    ...(planSpecified && { strategyPlanPath }) };
}

const accountInUse = 'Another runtime is already using this Bybit account. Use a separate Bybit subaccount for parallel trading.';
const waitAdapter = fileURLToPath(new URL('../broker/bybit/examples/wait.mjs', import.meta.url));
const liveAdapter = fileURLToPath(new URL('./decisions/live-adapter.mjs', import.meta.url));
const defaultBroker = fileURLToPath(new URL('../broker/bybit/adapter.mjs', import.meta.url));
const maxLeaseWaitMs = 16_000;
const maxHeartbeatRequests = 18;

async function loadLocalAdapter(path, config, options) {
  const { createAdapter } = await import(pathToFileURL(path).href);
  return createAdapter(config, options);
}

async function loadLocalDynamicsAdapter(config, options) {
  const { createDynamicsLiveAdapter } = await import('./decisions/dynamics-live-adapter.mjs');
  return createDynamicsLiveAdapter(config, options);
}

async function loadLocalPreparation(path, target) {
  const { loadStrategyPreparation } = await import('./decisions/strategy-preparation.mjs');
  return loadStrategyPreparation(path, target);
}

async function loadLocalBroker(path, config) {
  const { createCozyBybitBroker } = await import(pathToFileURL(path).href);
  return createCozyBybitBroker(config);
}

async function request(fetchImpl, url, token, body, { bybit = false } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
        ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(bybit ? 2_500 : 8_000),
    });
  } catch {
    throw new RuntimeLaunchError('Could not reach Cozy. Check the API origin and the connection.');
  }
  if (response.status === 429 && url.endsWith('/heartbeat')) throw await readCozyRateLimit(response, 'control');
  if (!response.ok) {
    if (!bybit && response.status === 409 && url.endsWith('/worker-access')) {
      const body = await readContextBody(response).catch(() => undefined);
      if (body?.error?.code === 'AGENT_TRADE_ACCOUNT_IN_USE') throw new RuntimeLaunchError(accountInUse);
    }
    await response.body?.cancel().catch(() => undefined);
    if (bybit) {
      if (response.status === 401 || response.status === 403) throw new RuntimeLaunchError('Cozy declined this runtime’s Bybit access. Check trading permission and the current launch.');
      if (response.status === 409) throw new RuntimeLaunchError('The Bybit connection is missing or changed. Connect Bybit in Cozy and restart the agent.');
      throw new RuntimeLaunchError('Cozy could not load the saved Bybit connection.');
    }
    if (response.status === 401 || response.status === 403) throw new RuntimeLaunchError('Cozy declined account access or launch permission.');
    if (response.status === 404) throw new RuntimeLaunchError('The selected agent is not accessible in this Cozy account.');
    if (response.status === 409) throw new RuntimeLaunchError('Cozy could not claim the current launch command. Check the agent status and try again.');
    throw new RuntimeLaunchError('Cozy runtime launch is temporarily unavailable.');
  }
  try { return await readContextBody(response); } catch {
    throw new RuntimeLaunchError(bybit ? 'Cozy returned an invalid Bybit connection.' : 'Cozy returned an invalid runtime launch response.');
  }
}

function readLaunchTarget(agent, id) {
  if (agent?.id !== id || !Number.isSafeInteger(agent.command?.version) || agent.command.version < 1 ||
      !Number.isSafeInteger(agent.active?.revision) || agent.active.revision < 1 ||
      !['trade', 'observe'].includes(agent.active.config?.mode) ||
      !['mainnet', 'testnet'].includes(agent.active.config.environment)) {
    throw new RuntimeLaunchError('Select an agent with an active revision and a current launch command in Cozy.');
  }
  return { commandVersion: agent.command.version, revision: agent.active.revision,
    mode: agent.active.config.mode, environment: agent.active.config.environment, approved: agent.tradeAllowed === true,
    strategyPineRequired: Boolean(agent.active.config.customIndicators?.length),
    pauseVersion: agent.globalPause?.version, runId: agent.runtime?.runId, riskLimits: readPositionRiskLimits(agent.active.config) };
}

function requireTradeSetup(target, broker) {
  if (broker?.environment !== target.environment || typeof broker.snapshot !== 'function' || typeof broker.submit !== 'function') {
    throw new RuntimeLaunchError('Trade mode requires a broker adapter with a matching environment, account snapshot and order submission.');
  }
}

function selectAgent(body) {
  const eligible = Array.isArray(body?.agents) ? body.agents.filter((agent) =>
    uuid.test(agent?.id ?? '') && agent.active && agent.command?.enabled === true && !agent.command.stopped &&
    !agent.globalPause?.paused) : [];
  if (eligible.length !== 1) {
    throw new RuntimeLaunchError('Enable exactly one algorithm in Cozy, or select the intended one for this runtime.');
  }
  return eligible[0];
}

async function waitForTradeLease(fetchImpl, endpoint, token, { runId, accepted, restarting, sleep, strategyPine }) {
  const acknowledgement = {
    commandVersion: accepted.commandVersion, globalPauseVersion: accepted.pauseVersion, revision: accepted.revision,
  };
  if (!Number.isSafeInteger(acknowledgement.globalPauseVersion) || acknowledgement.globalPauseVersion < 0) {
    throw new RuntimeLaunchError('Cozy returned an invalid trade lease acknowledgement.');
  }
  const deadline = performance.now() + maxLeaseWaitMs;
  for (let attempt = 0; attempt < maxHeartbeatRequests; attempt++) {
    const sentAt = performance.now();
    let response;
    try {
      response = await request(fetchImpl, `${endpoint}/heartbeat`, token, {
        runId, acknowledgement, ...(accepted.strategyPineRequired && strategyPine && { strategyPine: true }),
      });
    } catch (error) {
      if (!(error instanceof CozyRateLimitError)) throw error;
      const delay = retryDelay(error);
      if (performance.now() + delay >= deadline) break;
      await sleep(delay);
      continue;
    }
    const serverTime = Date.parse(response?.serverTime);
    if (!Number.isFinite(serverTime) || response.command?.version !== acknowledgement.commandVersion ||
        response.command.enabled !== true || response.command.stopped !== false ||
        response.globalPause?.version !== acknowledgement.globalPauseVersion || response.globalPause.paused !== false ||
        response.revision !== acknowledgement.revision ||
        !Object.keys(acknowledgement).every((key) => response.acknowledgement?.[key] === acknowledgement[key])) break;
    const lease = response.lease;
    if (Number.isSafeInteger(lease?.durationMs) && Math.min(lease.durationMs, Date.parse(lease.expiresAt) - serverTime, 15_000) >
        performance.now() - sentAt) return readExecutionSettings(response.executionSettings);
    // Same-run restart is fenced by Cozy until the previous process's lease expires.
    if (!restarting || response.lease !== null || performance.now() >= deadline) break;
    const requested = response.controlSchedule?.heartbeatIntervalMs;
    const interval = Number.isSafeInteger(requested) && requested >= 1000 && requested <= 3000 ? requested : 3000;
    await sleep(Math.min(interval, Math.max(0, deadline - performance.now())));
  }
  throw new RuntimeLaunchError('Cozy did not grant this launch a confirmed trading lease. Check the algorithm status and try again.');
}

function readBybitConnection(value) {
  const { environment, connectionId, apiKey, apiSecret, origin } = value ?? {};
  if (environment !== 'mainnet' || typeof connectionId !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(connectionId) ||
      typeof apiKey !== 'string' || typeof apiSecret !== 'string' ||
      !/^[!-~]{8,256}$/.test(apiKey) || !/^[!-~]{8,256}$/.test(apiSecret) ||
      (origin !== undefined && (typeof origin !== 'string' || !/^https:\/\/[a-z0-9.-]{1,253}$/.test(origin)))) {
    throw new RuntimeLaunchError('Cozy returned an invalid Bybit connection.');
  }
  return { environment, connectionId, apiKey, apiSecret, ...(origin !== undefined && { origin }) };
}

/** Prepare the scoped handshake and bind the local signer, without starting the strategy or submitting orders. */
export async function prepareRuntimeLaunch(env = process.env, {
  fetchImpl = fetch, openStore = openState, loadAdapter = loadLocalAdapter, loadBroker = loadLocalBroker, sleep = sleepFor,
  connectionCheck = false, dynamicsRules = false, requireFlat = false, decisionOptions, loadDynamicsAdapter = loadLocalDynamicsAdapter,
  openStrategyPine = createStrategyPineReader, strategyPlanPath, loadPreparation = loadLocalPreparation, disableStrategyState = false,
} = {}) {
  const { COZY_AGENT_ID: selectedAgentId, COZY_MCP_TOKEN: profileToken, COZY_AGENT_TOKEN: legacyToken,
    COZY_RUNTIME_ADAPTER: adapterPath, COZY_RUNTIME_STATE_DIR: statePath } = env;
  const useProfile = isCozyProfileToken(profileToken);
  if (requireFlat && (!dynamicsRules || connectionCheck)) throw new RuntimeLaunchError('Use --require-flat with --dynamics-rules.');
  if (dynamicsRules && (!useProfile || adapterPath || connectionCheck)) {
    throw new RuntimeLaunchError('Dynamics rules require a profile token and the built-in adapter, outside the connection check.');
  }
  if (useProfile && legacyToken !== undefined) throw new RuntimeLaunchError('Set only one of COZY_MCP_TOKEN and COZY_AGENT_TOKEN for the runtime.');
  if ((selectedAgentId !== undefined && (typeof selectedAgentId !== 'string' || !uuid.test(selectedAgentId))) ||
      (!useProfile && (!isCozyScopedToken(legacyToken) || !selectedAgentId || !adapterPath || !statePath))) {
    throw new RuntimeLaunchError('Set COZY_MCP_TOKEN to the Cozy profile token. A legacy runtime token also needs an explicit agent, adapter and state directory.');
  }
  let apiOrigin;
  try { apiOrigin = readCozyOrigin(env.COZY_API_ORIGIN ?? (useProfile ? 'http://localhost:8080' : undefined)); }
  catch { throw new RuntimeLaunchError('Set COZY_API_ORIGIN to an HTTPS origin or local HTTP origin, without a path.'); }

  // The account credential is only for the launch handshake. Never give it
  // to the adapter (including via process.env) or to a strategy/model process.
  if (useProfile) delete env.COZY_MCP_TOKEN;
  if (dynamicsRules) delete env.COZY_CODEX_THREAD_ID;
  const root = `${apiOrigin}/api/agent/v1/agents`;
  const agent = useProfile ? (selectedAgentId ? (await request(fetchImpl, `${root}/${selectedAgentId}`, profileToken))?.agent :
    selectAgent(await request(fetchImpl, root, profileToken))) : undefined;
  const agentId = selectedAgentId ?? agent.id;
  const endpoint = `${root}/${agentId}`;
  const target = useProfile ? readLaunchTarget(agent, agentId) : undefined;
  if (target?.mode === 'trade') {
    if (!target.approved) throw new RuntimeLaunchError('Trade mode requires owner trading approval in Cozy.');
    if (target.environment !== 'mainnet') throw new RuntimeLaunchError('The saved Cozy Bybit account uses Mainnet. A Testnet algorithm cannot use those keys.');
    if (!connectionCheck && !target.riskLimits) {
      throw new RuntimeLaunchError('Set maximum position loss and maximum holding time in Cozy or explicitly turn each limit off, then apply the new revision.');
    }
  }
  if (connectionCheck && (target?.mode !== 'trade' || adapterPath))
    throw new RuntimeLaunchError('The connection check needs a profile token and a trading algorithm. Do not select a custom adapter.');
  if (dynamicsRules && (target.mode !== 'trade' || agent.command.enabled !== true || agent.command.stopped !== false ||
      agent.globalPause?.paused !== false)) {
    throw new RuntimeLaunchError('Dynamics rules require enabled Mainnet trading with no active pause.');
  }
  if (dynamicsRules && target.strategyPineRequired) {
    throw new RuntimeLaunchError('Dynamics rules require a strategy without Pine attachments.');
  }

  const builtinTrading = target?.mode === 'trade' && !connectionCheck && !dynamicsRules && !adapterPath;
  if (strategyPlanPath !== undefined && !builtinTrading) {
    throw new RuntimeLaunchError('Use --strategy-plan only for ordinary built-in trading.');
  }
  let strategyPreparation;
  if (builtinTrading) {
    if (strategyPlanPath === undefined) {
      throw new RuntimeLaunchError(`Built-in trading requires --strategy-plan /absolute/path for active revision ${target.revision}. Run prepare-strategy.mjs first.`);
    }
    if (typeof strategyPlanPath !== 'string' || !isAbsolute(strategyPlanPath)) {
      throw new RuntimeLaunchError('Use --strategy-plan with an absolute path.');
    }
    try {
      strategyPreparation = await loadPreparation(strategyPlanPath, { agentId, revision: target.revision, config: agent.active.config });
    } catch { /* Report only the safe startup diagnostic below. */ }
    if (!strategyPreparation) {
      throw new RuntimeLaunchError(`The strategy plan is unreadable, invalid, or does not match active revision ${target.revision}. Run prepare-strategy.mjs again.`);
    }
  }

  let store, adapter, broker, strategyPine, strategyStore;
  try {
    const stateDirectory = statePath ? resolve(statePath) : join(homedir(), '.config/cozy/runtimes', agentId);
    store = await openStore(stateDirectory, agentId);
    const stateful = strategyPreparation?.strategyState?.kind === 'block58';
    if (store.strategyBinding?.kind && store.strategyBinding.disabled !== true && !stateful && !connectionCheck)
      throw new RuntimeLaunchError('This agent has persistent strategy state. Launch it with its stateful Block 58 plan.');
    if (disableStrategyState && (!stateful || !store.strategyBinding || store.strategyBinding.disabled === true))
      throw new RuntimeLaunchError('Disabling state requires the active Block 58 state and its current prepared plan.');
    if (stateful && (!strategyPreparation.metrics.includes('current_price') || !readBlock58Policy(agent.active.config) ||
      typeof store.saveStrategyBinding !== 'function')) {
      throw new RuntimeLaunchError('Block 58 needs one ETHUSDT 5m Bybit screener, its Pine indicator and its numeric trade parameters.');
    }
    if (stateful && store.strategyBinding && !(await stat(join(stateDirectory, 'bybit-broker-ledger.json')).catch(() => undefined))?.isFile())
      throw new RuntimeLaunchError('The existing Bybit ledger is missing. Restore and reconcile the agent state before trading.');
    const defaultPath = target?.mode === 'trade' && !connectionCheck ? liveAdapter : waitAdapter;
    const readStrategyPine = (...args) => strategyPine?.(...args);
    readStrategyPine.isCurrent = (...args) => strategyPine?.isCurrent(...args) === true;
    readStrategyPine.isColumnCurrent = (...args) => strategyPine?.isColumnCurrent?.(...args) === true;
    readStrategyPine.fingerprint = (...args) => strategyPine?.fingerprint?.(...args);
    readStrategyPine.clear = () => strategyPine?.clear();
    readStrategyPine.close = () => strategyPine?.close();
    const localConfig = { agentId, stateDirectory };
    adapter = dynamicsRules ? await loadDynamicsAdapter({ ...localConfig, apiOrigin }, decisionOptions) :
      await loadAdapter(adapterPath ? resolve(adapterPath) : defaultPath, localConfig,
        builtinTrading ? { ...decisionOptions, readStrategyPine, strategyPreparation, apiOrigin, marketFetch: fetchImpl } : undefined);
    if (typeof adapter?.decide !== 'function') throw new RuntimeLaunchError('The runtime adapter must provide a decide function.');
    const f7 = builtinTrading && strategyPreparation?.countertrendEntry?.kind === 'f7';
    if (f7 && (adapter.liveDecisions !== true || adapter.accountRuleExits !== true ||
        typeof adapter.refreshF7Entry !== 'function' || typeof adapter.revalidateDecision !== 'function' ||
        typeof adapter.revalidateAccountExit !== 'function')) {
      throw new RuntimeLaunchError('F7 requires final entry confirmation and account exit checks.');
    }
    let token = legacyToken;
    if (target) {
      if (target.mode === 'trade' && adapter.observationOnly === true) {
        throw new RuntimeLaunchError('This is an observation-only strategy. Use --check-connection or an execution strategy.');
      }
      if (target.mode === 'trade' && adapter.broker) {
        throw new RuntimeLaunchError('Use a strategy without a bundled broker. Cozy supplies the saved Bybit connection to the local broker.');
      }
      if (!uuid.test(store.runId)) throw new RuntimeLaunchError('Invalid local Cozy runtime identity.');
      if (dynamicsRules) {
        if (adapter.liveDecisions !== true || adapter.fullScreener !== true || adapter.accountRuleExits !== true ||
            typeof adapter.prepare !== 'function' || typeof adapter.revalidateDecision !== 'function' ||
            typeof adapter.revalidateAccountExit !== 'function') {
          throw new RuntimeLaunchError('The Dynamics rules adapter is missing required decision and evidence checks.');
        }
        const signal = AbortSignal.timeout(60_000);
        try {
          await adapter.prepare({ config: agent.active.config, revision: target.revision, signal,
            onModelStart: decisionOptions?.onCompileAttempt, onUsage: decisionOptions?.onCompileUsage });
          signal.throwIfAborted();
        } catch {
          throw new RuntimeLaunchError('Could not prepare Dynamics rules for the active revision. Trading was not started.');
        }
      }
      const claim = await request(fetchImpl, `${endpoint}/worker-access`, profileToken, {
        runId: store.runId, expectedCommandVersion: target.commandVersion,
      });
      const accepted = readLaunchTarget(claim?.agent, agentId);
      if (!isCozyScopedToken(claim.token) || accepted.commandVersion !== target.commandVersion ||
          accepted.revision !== target.revision || accepted.mode !== target.mode || accepted.environment !== target.environment ||
          accepted.strategyPineRequired !== target.strategyPineRequired ||
          (target.mode === 'trade' && (!accepted.approved || (!connectionCheck && (!accepted.riskLimits ||
            target.riskLimits.maxLossUsdt !== accepted.riskLimits.maxLossUsdt || target.riskLimits.maxHoldSeconds !== accepted.riskLimits.maxHoldSeconds))))) {
        throw new RuntimeLaunchError('Cozy returned an invalid runtime launch response.');
      }
      if ((dynamicsRules || builtinTrading) && !isDeepStrictEqual(claim.agent.active.config, agent.active.config)) {
        throw new RuntimeLaunchError(builtinTrading
          ? 'The active strategy configuration changed during launch. Run prepare-strategy.mjs again.'
          : 'Cozy returned an invalid runtime launch response.');
      }
      token = claim.token;
      if (accepted.mode === 'trade') {
        if (builtinTrading) strategyPine = openStrategyPine({ origin: apiOrigin, token, agentId, fetchImpl });
        const { runId } = store;
        const executionSettings = await waitForTradeLease(fetchImpl, endpoint, token,
          { runId, accepted, restarting: target.runId === runId, sleep, strategyPine: builtinTrading || connectionCheck });
        const route = `${endpoint}/bybit-credentials`;
        const connection = readBybitConnection(await request(fetchImpl, route, token, { runId }, { bybit: true }));
        const { connectionId } = connection;
        // The broker can recheck the account binding before exchange access without receiving another copy of the key.
        const confirmConnection = async () => {
          try {
            const result = await request(fetchImpl, route, token, { runId, connectionId }, { bybit: true });
            return result?.environment === 'mainnet' && result.connectionId === connectionId && Object.keys(result).length === 2;
          } catch { return false; }
        };
        try {
          broker = await loadBroker(defaultBroker, { agentId, stateDirectory, connection, confirmConnection,
            ...(stateful && { strategyTracking: true }),
            ...(connectionCheck && { connectionCheck: true }) });
        } catch (error) {
          if (error?.code === 'accountInUse') throw new RuntimeLaunchError(accountInUse);
          throw new RuntimeLaunchError('Could not verify the saved Bybit account for this runtime.');
        }
        requireTradeSetup(accepted, broker);
        if (executionSettings) broker.setExecutionSettings?.(executionSettings);
        let recovery;
        if (stateful) {
          const evidence = await broker.strategyEvidence?.({ config: agent.active.config, symbol: 'ETHUSDT' });
          if (!evidence || evidence.accountFingerprint !== broker.accountFingerprint ||
              !['oneWay', 'hedge'].includes(evidence.positionMode))
            throw new RuntimeLaunchError('Could not verify the account and position mode for strategy recovery.');
          const identity = { cozyOrigin: apiOrigin, agentId, accountFingerprint: evidence.accountFingerprint,
            environment: accepted.environment, positionMode: evidence.positionMode };
          const binding = { kind: 'block58', ...identity };
          const { storeId: expectedStoreId, disabled, ...existing } = store.strategyBinding ?? {};
          if (store.strategyBinding && !isDeepStrictEqual(existing, binding))
            throw new RuntimeLaunchError('The Bybit account or position mode changed. Recover the previous strategy state first.');
          try {
            const [{ openStrategyState }, { block58Observation, decideBlock58 }] = await Promise.all([
              import('./strategy-state.mjs'), import('./block58-strategy.mjs'),
            ]);
            strategyStore = await openStrategyState({ runtimeDir: stateDirectory, identity, allowInitialize: !store.strategyBinding, expectedStoreId });
            if (!store.strategyBinding) await store.saveStrategyBinding({ ...binding, storeId: strategyStore.storeId });
            if (disabled === true) {
              for (const scope of strategyStore.listScopes()) {
                strategyStore.applyEvents(scope, [{ type: 'recovered', at: evidence.asOfMs, newBaseline: true }]);
              }
              await store.saveStrategyBinding({ ...binding, storeId: strategyStore.storeId });
            }
            recovery = createBlock58Runtime({ agentId, broker, store: strategyStore, plan: strategyPreparation, getPine: readStrategyPine,
              origin: apiOrigin, fetchImpl, mode: evidence.positionMode, block58Observation, decideBlock58 });
          } catch {
            throw new RuntimeLaunchError('The local SQLite strategy state cannot be opened. Restore it and reconcile before trading.');
          }
          if (disableStrategyState) {
            if (!await recovery.verifyDisable(agent.active.config))
              throw new RuntimeLaunchError('Resolve manual holds and verify all strategy slots without positions or working orders before disabling.');
            await store.saveStrategyBinding({ ...binding, storeId: strategyStore.storeId, disabled: true });
            return { apiOrigin, agentId, token, store, disabledStrategyState: true, adapter: { broker, close: async () => {
              strategyStore.close();
              await Promise.allSettled([adapter?.close?.(), strategyPine?.close?.()]);
            } } };
          }
        }
        if (requireFlat) {
          let account;
          try { account = await broker.snapshot({ config: claim.agent.active.config }); } catch { /* Use the safe startup diagnostic below. */ }
          if (account?.ready !== true || account.environment !== accepted.environment ||
              !Array.isArray(account.positions) || !Array.isArray(account.orders)) {
            throw new RuntimeLaunchError('Could not confirm a flat Bybit account. Trading was not started.');
          }
          if (account.positions.length || account.orders.length) {
            throw new RuntimeLaunchError(`Bybit account has ${account.positions.length} open positions and ${account.orders.length} active orders. Trading was not started.`);
          }
        }
        if (connectionCheck) {
          adapter = { decide: async () => ({ action: 'wait' }), broker: { environment: broker.environment,
            snapshot: broker.snapshot.bind(broker), close: broker.close?.bind(broker) } };
        } else {
          const decisionAdapter = adapter;
          if (decisionAdapter.liveDecisions === true && (typeof broker.resolveScope !== 'function' || typeof decisionAdapter.revalidateDecision !== 'function')) {
            throw new RuntimeLaunchError('The trading runtime needs exact position scope and decision evidence validation.');
          }
          const accountRuleExits = dynamicsRules || (builtinTrading && decisionAdapter.accountRuleExits === true);
          if (accountRuleExits && (decisionAdapter.liveDecisions !== true || typeof decisionAdapter.revalidateAccountExit !== 'function')) {
            throw new RuntimeLaunchError('The trading runtime needs explicit account-rule exit validation.');
          }
          adapter = { decide: decisionAdapter.decide.bind(decisionAdapter), broker, enforceRisk: true,
            ...(recovery && { recovery }),
            ...(builtinTrading && { strategyPine: true }),
            ...(dynamicsRules && { fullScreener: true }),
            ...(f7 && { fullScreener: true, strategyScreeners: true,
              refreshF7Entry: decisionAdapter.refreshF7Entry.bind(decisionAdapter) }),
            ...(accountRuleExits && { accountRuleExits: true,
              revalidateAccountExit: decisionAdapter.revalidateAccountExit.bind(decisionAdapter) }),
            ...(decisionAdapter.liveDecisions === true && { liveDecisions: true,
              revalidateDecision: decisionAdapter.revalidateDecision.bind(decisionAdapter),
              sample: decisionAdapter.sample?.bind(decisionAdapter) }),
            close: decisionAdapter.close?.bind(decisionAdapter) };
        }
      }
    } else if (adapter.broker) {
      // Older explicit broker adapters stay configurable, but cannot bypass stop supervision.
      adapter = Object.assign(Object.create(adapter), { enforceRisk: true });
    }
    return { apiOrigin, agentId, token, store, adapter, ...(connectionCheck && { connectionCheck: true }),
      ...(requireFlat && { flatStartVerified: true }),
      ...(dynamicsRules && { dynamicsRules: true, dynamicsRuleRevision: target.revision }) };
  } catch (error) {
    try { await strategyStore?.close(); } catch { /* Preserve the original launch diagnostic. */ }
    try { await (broker ?? adapter?.broker)?.close?.(); } catch { /* Do not expose a third-party error. */ }
    try { await adapter?.close?.(); } catch { /* Do not expose a third-party error. */ }
    try { await strategyPine?.close?.(); } catch { /* Preserve the original launch diagnostic. */ }
    try { await store?.close(); } catch { /* Preserve the original launch diagnostic. */ }
    throw error;
  }
}
