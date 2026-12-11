const keys = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'];
const zero = () => Object.fromEntries(keys.map((key) => [key, 0]));

export function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil(sorted.length * fraction) - 1] : null;
}

// A fresh thread starts at zero. Never sum cumulative messages directly. If
// totals reset or stop adding up, freeze the known lower bound, not a guess.
export function createUsageMeter({ multipleThreads = false } = {}) {
  const threads = new Map();
  return {
    accept(event) {
      const { threadId, turnId, tokenUsage } = event ?? {};
      if (!threadId || !turnId) return;
      let thread = threads.get(threadId);
      if (!thread) {
        if (!multipleThreads && threads.size) return;
        thread = { turns: new Map(), acceptedSnapshots: new Set(), previous: zero(), precise: true };
        threads.set(threadId, thread);
      }
      if (!thread.precise) return;
      const { turns, acceptedSnapshots, previous } = thread;
      const total = tokenUsage?.total;
      const fingerprint = JSON.stringify([turnId, ...keys.map((key) => total?.[key])]);
      if (acceptedSnapshots.has(fingerprint)) return;
      if (!keys.every((key) => Number.isSafeInteger(total?.[key]) && total[key] >= previous[key]) ||
          total.inputTokens + total.outputTokens !== total.totalTokens || total.cachedInputTokens > total.inputTokens ||
          total.reasoningOutputTokens > total.outputTokens || total.cachedInputTokens - previous.cachedInputTokens > total.inputTokens - previous.inputTokens ||
          total.reasoningOutputTokens - previous.reasoningOutputTokens > total.outputTokens - previous.outputTokens) {
        thread.precise = false;
        return;
      }
      acceptedSnapshots.add(fingerprint);
      turns.set(turnId, (turns.get(turnId) ?? 0) + total.totalTokens - previous.totalTokens);
      thread.previous = Object.fromEntries(keys.map((key) => [key, total[key]]));
    },
    summary(attempts) {
      const total = zero();
      const turnTokens = [];
      let precise = true;
      for (const thread of threads.values()) {
        for (const key of keys) total[key] += thread.previous[key];
        for (const tokens of thread.turns.values()) turnTokens.push(tokens);
        precise &&= thread.precise;
      }
      const countedTurns = turnTokens.length;
      const missingTurns = Math.max(0, attempts - countedTurns);
      return { ...total, uncachedInputTokens: total.inputTokens - total.cachedInputTokens,
        countedTurns, missingTurns, precise: precise && countedTurns === attempts,
        turnTokensP50: percentile(turnTokens, .5), turnTokensP95: percentile(turnTokens, .95) };
    },
  };
}
