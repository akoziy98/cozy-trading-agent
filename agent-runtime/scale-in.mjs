// The policy is opt-in. Older revisions and malformed partial drafts confer no permission.
const positive = (n) => Number.isSafeInteger(n) && n > 0;
export function readScaleIn(config) {
  const { scaleIn, maxTotalNotionalUsdt } = config?.limits ?? {};
  const { maxAdds, notionalUsdt, cooldownSeconds } = scaleIn ?? {};
  if (scaleIn && Object.keys(scaleIn).length === 3 && positive(maxAdds) && maxAdds <= 3 && positive(cooldownSeconds) && cooldownSeconds <= 2_592_000 &&
      Number.isFinite(notionalUsdt) && notionalUsdt > 0 && notionalUsdt <= Number.MAX_SAFE_INTEGER &&
      Number.isFinite(maxTotalNotionalUsdt) && notionalUsdt <= maxTotalNotionalUsdt)
    return { maxAdds, notionalUsdt, cooldownSeconds };
}

export function canIncrease(position, config, revision, nowMs) {
  const policy = readScaleIn(config);
  const proof = position?.scaleIn;
  return Boolean(policy && proof && !proof.blocked && positive(revision) && proof.revision === revision &&
    Number.isSafeInteger(proof.adds) && proof.adds >= 0 && proof.adds < policy.maxAdds &&
    positive(position.openedAtMs) && positive(proof.lastFillAtMs) && proof.lastFillAtMs >= position.openedAtMs &&
    positive(nowMs) && nowMs - proof.lastFillAtMs >= policy.cooldownSeconds * 1000 &&
    typeof proof.firstEntryPrice === 'string' && /^\d{1,24}(?:\.\d{1,18})?$/.test(proof.firstEntryPrice) &&
    Number(proof.firstEntryPrice) > 0);
}
