const SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const NUMBER = /^[+-]?\d{1,24}(?:\.\d{1,18})?$/;

export function readPositionRiskLimits(config) {
  const { maxLossUsdt, maxHoldSeconds } = config?.limits ?? {};
  const validLoss = maxLossUsdt === 'disabled' ||
    (Number.isFinite(maxLossUsdt) && maxLossUsdt > 0 && maxLossUsdt <= Number.MAX_SAFE_INTEGER);
  const validHold = maxHoldSeconds === 'unlimited' ||
    (Number.isSafeInteger(maxHoldSeconds) && maxHoldSeconds >= 1 && maxHoldSeconds <= 2_592_000);
  if (!validLoss || !validHold) return undefined;
  return { maxLossUsdt, maxHoldSeconds };
}

function decimal(value) {
  if (typeof value === 'string' && NUMBER.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

// A stop reason may use one confirmed boundary even when the other input is missing.
// Missing data for an enabled stop is never substituted with zero or used to permit an entry.
export function assessPositionRisk({ account, config, agentId, nowMs, manualScopes = [] } = {}) {
  const policy = readPositionRiskLimits(config);
  if (!policy || config?.mode !== 'trade' || account?.ready !== true || account.environment !== config.environment ||
      !Array.isArray(account.positions) || !Array.isArray(manualScopes) || !Number.isSafeInteger(nowMs) || nowMs <= 0)
    return { canOpen: false, exits: [] };
  const { maxLossUsdt, maxHoldSeconds } = policy;
  const checksLoss = typeof maxLossUsdt === 'number';
  const checksHold = typeof maxHoldSeconds === 'number';
  const seen = new Set(), exits = [];
  let complete = true;
  for (const row of account.positions) {
    if (!row || typeof row !== 'object') return { canOpen: false, exits: [] };
    if (row.ownerAgentId !== agentId) continue;
    const { symbol, positionIdx, openedAtMs } = row;
    if (!SYMBOL.test(symbol ?? '') || ![0, 1, 2].includes(positionIdx) || !(decimal(row.size) > 0) ||
        seen.has(`${symbol}:${positionIdx}`)) return { canOpen: false, exits: [] };
    seen.add(`${symbol}:${positionIdx}`);
    if (manualScopes.some((scope) => scope?.symbol === symbol && scope.positionIdx === positionIdx)) continue;
    const pnl = checksLoss ? decimal(row.unrealizedPnlUsdt) : undefined;
    const elapsed = checksHold && Number.isSafeInteger(openedAtMs) && openedAtMs > 0 && openedAtMs <= nowMs ?
      nowMs - openedAtMs : undefined;
    if ((checksLoss && pnl === undefined) || (checksHold && elapsed === undefined)) complete = false;
    const reason = pnl !== undefined && pnl <= -maxLossUsdt ? 'riskLossLimit' :
      elapsed !== undefined && elapsed >= maxHoldSeconds * 1_000 ? 'riskHoldLimit' : undefined;
    if (reason) exits.push({ symbol, positionIdx, reason });
  }
  return { canOpen: complete && exits.length === 0, exits };
}
