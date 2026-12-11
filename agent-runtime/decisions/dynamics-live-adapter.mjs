import { isDeepStrictEqual } from 'node:util';
import { createCodexDecisionTransport } from '../codex-session-observer.mjs';
import { uuid } from '../state.mjs';
import { rejectEntryRecheck } from './decision-core.mjs';
import { createDynamicsCandleReader } from './dynamics-candles.mjs';
import { createDynamicsStats, decideDynamicsFrame, prepareDynamicsProgram } from './dynamics-experiment.mjs';
import { createDynamicsHistory } from './dynamics-market.mjs';
import { POSITION_AGE_MS } from './dynamics-rules.mjs';
import { hasFreshMarketSnapshot } from './market-freshness.mjs';

const entryMetrics = Object.freeze(['current_price', 'market_din', 'dev_din', 'delta_mp']);
const noMetrics = Object.freeze([]);
const timestamp = (value) => Number.isSafeInteger(value) && value > 0;
const sameScope = (left, right) => left?.symbol === right.symbol && left?.positionIdx === right.positionIdx;
const environmentSupported = (value) => ['mainnet', 'testnet'].includes(value);
const normalizedSide = (value) => typeof value === 'string' ? value.toLowerCase() : undefined;

function defaultModel({ phase, ...options }) {
  const { COZY_CODEX_COMMAND: codexCommand, COZY_CODEX_MODEL: model, COZY_CODEX_EFFORT: effort } = process.env;
  return createCodexDecisionTransport({ ...options, codexCommand, model, effort, ephemeral: true,
    timeoutMs: phase === 'compile' ? 45_000 : 15_000 });
}

function projectPosition(row, asOfMs) {
  const { symbol, positionIdx, side, size, entryPrice, openedAtMs, unrealizedPnlUsdt } = row;
  const direction = { buy: 'long', sell: 'short' }[normalizedSide(side)];
  return { symbol, positionIdx, direction, size, entryPrice, openedAtMs, unrealizedPnlUsdt, asOfMs };
}

function readyAccount(account, config, accountAsOfMs, nowMs) {
  return account?.ready === true && account.environment === config.environment && timestamp(accountAsOfMs) &&
    timestamp(nowMs) && accountAsOfMs <= nowMs && Array.isArray(account.positions) &&
    account.positions.every((row) => row && typeof row === 'object' && !Array.isArray(row));
}

function wait(reason) {
  return Object.freeze({ action: 'wait', symbol: null, screener: null, direction: null, setup: null, requiredMetrics: noMetrics, reason });
}

// Semantic proposals only. The runtime still owns risk limits, authorization, sizing and broker writes.
export function createDynamicsLiveAdapter({ agentId, apiOrigin } = {}, {
  createModel = defaultModel, history = createDynamicsHistory(), now = Date.now, onUsage, onModelAttempt,
  readCandles = apiOrigin === undefined ? undefined : createDynamicsCandleReader({ origin: apiOrigin }),
} = {}) {
  if (!uuid.test(agentId ?? '') || typeof createModel !== 'function' || typeof history?.push !== 'function' ||
      typeof now !== 'function' || (onUsage !== undefined && typeof onUsage !== 'function') ||
      (onModelAttempt !== undefined && typeof onModelAttempt !== 'function') ||
      (readCandles !== undefined && typeof readCandles !== 'function')) {
    throw new TypeError('Invalid Dynamics live adapter configuration');
  }
  const shutdown = new AbortController();
  const frames = new WeakMap();
  const proposals = new WeakMap();
  let pinned, pending;
  const signalWithShutdown = (signal) => signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;

  function verified(context) {
    if (!pinned?.compiled || pinned.disabled || shutdown.signal.aborted || context?.agentId !== agentId) return false;
    if (context.revision !== pinned.revision || !isDeepStrictEqual(context.config, pinned.config)) {
      pinned.disabled = true;
      return false;
    }
    return true;
  }

  function sampledFrame(context, at) {
    if (!verified(context) || !hasFreshMarketSnapshot(context.market, at)) return undefined;
    if (!frames.has(context)) {
      try { frames.set(context, history.push(context, at)); }
      catch { return undefined; }
    }
    return frames.get(context);
  }

  function verifyProposal(decision, onRejection) {
    const original = proposals.get(decision);
    if (shutdown.signal.aborted || original?.signal.aborted) return rejectEntryRecheck(onRejection, 'cancelled');
    if (!original) return rejectEntryRecheck(onRejection, 'unknownProposal');
    if (pinned.disabled) return rejectEntryRecheck(onRejection, 'revisionChanged');
    return original;
  }

  return {
    liveDecisions: true,
    fullScreener: true,
    accountRuleExits: true,
    async prepare({ config, revision, signal, onUsage, onModelStart, onModelUsage } = {}) {
      if (!timestamp(revision) || config?.mode !== 'trade' || config.name !== 'Динамика 2' ||
          !environmentSupported(config.environment)) throw new TypeError('Expected the published Dynamics 2 trading strategy');
      const turnSignal = signalWithShutdown(signal);
      turnSignal.throwIfAborted();
      if (pinned) {
        if (pinned.disabled || pinned.revision !== revision || !isDeepStrictEqual(pinned.config, config)) {
          pinned.disabled = true;
          throw new Error('The active Dynamics revision changed');
        }
        await pinned.preparation;
        turnSignal.throwIfAborted();
        return;
      }
      const planned = { revision, config: structuredClone(config), stats: createDynamicsStats(revision) };
      pinned = planned;
      planned.preparation = prepareDynamicsProgram({ config: planned.config, revision, stats: planned.stats, signal: turnSignal,
        createModel, onUsage, onModelStart, onModelUsage }).then((compiled) => { planned.compiled = compiled; });
      await planned.preparation;
      turnSignal.throwIfAborted();
      if (planned.disabled) throw new Error('The active Dynamics revision changed');
    },
    sample({ context, nowMs = now() } = {}) {
      return sampledFrame(context, nowMs)?.coverage.complete === true;
    },
    async decide({ purpose = 'live', context, account, accountAsOfMs, manualScopes = [], entriesAllowed, signal,
      onModelStart, onModelUsage } = {}) {
      if (purpose !== 'live' || !verified(context) || signal?.aborted || pending) {
        return wait('Торговое предложение сейчас не запрашивается.');
      }
      const turnSignal = signalWithShutdown(signal);
      const at = now();
      const market = sampledFrame(context, at);
      const screener = market?.screener ?? pinned.config.screenerConfigs?.[0]?.name ?? 'Скринер';
      const accountReady = readyAccount(account, pinned.config, accountAsOfMs, at) && Array.isArray(manualScopes);
      const managed = accountReady ? account.positions.filter((row) =>
        row.ownerAgentId === agentId && !manualScopes.some((scope) => sameScope(scope, row))) : [];
      const excluded = new Set(accountReady ? account.positions.filter((row) => !managed.includes(row)).map(({ symbol }) => symbol) : []);
      const frame = {
        ...market, screener,
        rows: market?.rows?.map((row) => excluded.has(row.symbol) ? { symbol: row.symbol, points: [] } : row),
        positions: managed.map((row) => projectPosition(row, accountAsOfMs)),
        entriesAllowed: entriesAllowed === true && market?.coverage.complete === true,
        accountStatus: accountReady ? 'ready' : 'unknown',
      };
      const task = decideDynamicsFrame({ compiled: pinned.compiled, frame, stats: pinned.stats, now, createModel,
        readCandles, signal: turnSignal, onUsage, onModelAttempt, onModelStart, onModelUsage });
      pending = task;
      try {
        const answer = await task;
        if (turnSignal.aborted || pinned.disabled) return wait('Торговое предложение было отменено.');
        if (answer.action === 'wait') return wait(answer.reason);
        const { action, symbol, direction, reason, positionIdx } = answer;
        const open = action === 'open';
        const close = action === 'close';
        const setup = open ? (pinned.compiled.program.version === 1 ? 'continuation' : answer.setup) : null;
        if (open && setup !== 'continuation' && setup !== 'reversal') return wait('Не подтверждён сценарий входа.');
        const exposedSide = direction === 'long' ? 'Buy' : 'Sell';
        const position = close ? frame.positions.find((row) => sameScope(row, answer)) : undefined;
        if (close && !position) return wait('Позиция для выхода больше не подтверждается.');
        let profitExit;
        if (position) {
          const { targetNetPct, roundTripFeePct, relaxAfterSeconds } = pinned.compiled.program.exit;
          const relaxed = timestamp(position.openedAtMs) && accountAsOfMs - position.openedAtMs >= relaxAfterSeconds * 1_000;
          profitExit = Object.freeze({ targetNetPct: relaxed ? 0 : targetNetPct, roundTripFeePct });
        }
        const result = Object.freeze({ action, symbol, screener, direction, reason, setup,
          requiredMetrics: open ? entryMetrics : noMetrics, ...(close && { positionIdx, exposedSide, profitExit }) });
        if (open || close) {
          proposals.set(result, { signal: turnSignal, candidate: answer.candidate, position });
        }
        return result;
      } catch {
        return wait(turnSignal.aborted ? 'Торговое предложение было отменено.' : 'Не удалось проверить условия стратегии.');
      } finally {
        if (pending === task) pending = undefined;
      }
    },
    revalidateDecision(decision, { nowMs = now(), onRejection } = {}) {
      const original = verifyProposal(decision, onRejection);
      if (!original) return false;
      if (decision.action === 'close') return true;
      const { priceAtMs, activityAtMs, expiresAtMs } = original.candidate ?? {};
      if (timestamp(nowMs) && nowMs >= Math.max(priceAtMs, activityAtMs) && nowMs <= expiresAtMs) return true;
      return rejectEntryRecheck(onRejection, 'unverified', 'Подтверждённый сигнал по тикеру устарел.');
    },
    revalidateAccountExit(decision, { account, accountAsOfMs, nowMs = now(), manualScopes = [], onRejection } = {}) {
      const original = verifyProposal(decision, onRejection);
      if (!original) return false;
      if (decision.action !== 'close' || !original.position || !Array.isArray(manualScopes) ||
          manualScopes.some((scope) => sameScope(scope, decision)) || !readyAccount(account, pinned.config, accountAsOfMs, nowMs)) {
        return rejectEntryRecheck(onRejection, 'unverified', 'Не подтверждён снимок для закрытия позиции.');
      }
      if (accountAsOfMs < original.position.asOfMs || nowMs - accountAsOfMs > POSITION_AGE_MS) {
        return rejectEntryRecheck(onRejection, 'unverified', 'Снимок позиции устарел.');
      }
      const matches = account.positions.filter((row) => sameScope(row, decision));
      const [row] = matches;
      if (matches.length !== 1 || row.ownerAgentId !== agentId ||
          normalizedSide(row.side) !== normalizedSide(decision.exposedSide) ||
          row.openedAtMs !== original.position.openedAtMs || row.size !== original.position.size ||
          row.entryPrice !== original.position.entryPrice) {
        return rejectEntryRecheck(onRejection, 'unverified', 'Размер, сторона, цена или время открытия позиции изменились.');
      }
      // The broker checks profitability against the executable book and the final IOC limit.
      return true;
    },
    async close() {
      shutdown.abort();
      await Promise.allSettled([pinned?.preparation, pending]);
    },
  };
}

export default createDynamicsLiveAdapter;
