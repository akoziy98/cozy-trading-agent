const DECIMAL = /^([+-]?)(\d{1,24})(?:\.(\d{1,18}))?(?:e([+-]?\d{1,3}))?$/u;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

function decimal(value) {
  if (!Number.isFinite(value) && (typeof value !== 'string' || value.includes('e'))) return undefined;
  const text = String(value);
  const match = DECIMAL.exec(text);
  if (!match || match[0] !== text) return undefined;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const places = Number(exponent) - fraction.length;
  const units = BigInt(whole + fraction) * (sign === '-' ? -1n : 1n);
  return {
    units: places > 0 ? units * 10n ** BigInt(places) : units,
    scale: places < 0 ? 10n ** BigInt(-places) : 1n,
  };
}

export function countertrendExit(position, nowMs, policy) {
  const { stopAfterSeconds, takeProfitRecoveryPct, profitableAfterSeconds } = policy ?? {};
  const { side, openedAtMs, entryPrice, markPrice, entryPriceDeltaPct, unrealizedPnlUsdt } = position ?? {};
  if (!positiveInteger(nowMs) || !positiveInteger(openedAtMs) || openedAtMs > nowMs ||
      !positiveInteger(stopAfterSeconds) || !positiveInteger(profitableAfterSeconds) ||
      !Number.isFinite(takeProfitRecoveryPct) || takeProfitRecoveryPct <= 0 || takeProfitRecoveryPct > 100 ||
      (side !== 'Buy' && side !== 'Sell')) return undefined;

  const direction = side === 'Buy' ? 1n : -1n;
  const deviation = decimal(entryPriceDeltaPct);
  if (entryPriceDeltaPct != null && (!deviation || deviation.units * direction >= 0n)) return undefined;

  const ageSeconds = (nowMs - openedAtMs) / 1_000;
  const entry = decimal(entryPrice);
  const mark = decimal(markPrice);
  const recovery = decimal(takeProfitRecoveryPct);
  if (deviation && entry?.units > 0n && mark?.units > 0n && recovery) {
    const magnitude = -deviation.units * direction;
    // Keep exchange decimals exact when comparing moves at the inclusive thresholds.
    const move = direction * (mark.units * entry.scale - entry.units * mark.scale) * 100n;
    const scale = entry.units * mark.scale;
    const adverse = ageSeconds >= stopAfterSeconds && -move * deviation.scale >= magnitude * scale;
    const recovered = move * deviation.scale * recovery.scale * 100n >= magnitude * recovery.units * scale;
    const movePct = Number(move) / Number(scale);
    if ((adverse || recovered) && Number.isFinite(movePct)) {
      const entryDeviationPct = Math.abs(Number(entryPriceDeltaPct));
      const targetMovePct = adverse ? entryDeviationPct : entryDeviationPct * (takeProfitRecoveryPct / 100);
      return { kind: adverse ? 'adverseMove' : 'recovery', movePct, entryDeviationPct, targetMovePct, ageSeconds };
    }
  }

  if (ageSeconds >= profitableAfterSeconds && decimal(unrealizedPnlUsdt)?.units > 0n) {
    return { kind: 'timeProfit', ageSeconds };
  }
}
