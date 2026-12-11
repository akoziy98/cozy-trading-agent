import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmDynamicsContext, dynamicsChoiceSchema, prepareDynamicsDecision, resolveDynamicsChoice,
  withDynamicsContextReason } from './dynamics-shortlist.mjs';

const nowMs = 1_798_900_000_000;
const point = (direction = 'long', activity = 80, expiresAtMs = nowMs + 28_000) => ({
  direction, lastMovePct: direction === 'long' ? 0.81 : -0.81, priceStepsPct: [0.45, 0.81],
  activity, deviation: 0.53, impulse: direction === 'long' ? 0.83 : -0.83,
  priceAtMs: nowMs - 1_000, activityAtMs: nowMs - 2_000, expiresAtMs,
});
const row = (symbol, entry) => ({ symbol, points: [entry] });
const position = (symbol, action, netPct = 2.5) => ({
  symbol, positionIdx: 0, direction: 'long',
  result: { action, code: action === 'close' ? 'netTarget' : 'belowFee', ageSeconds: 310,
    grossPct: netPct + 0.2, netPct },
});
const compiled = {
  entry(points) { return points.at(-1); },
  exit(value) { return value.result; },
};

function prepare(rows = [], more = {}) {
  return prepareDynamicsDecision(compiled, { nowMs, screener: 'Скринер', rows,
    coverage: { complete: true, examined: rows.length, total: rows.length },
    positions: [], entriesAllowed: true, accountStatus: 'ready', ...more });
}

test('a fresh scan reports wait with exact coverage and opens a lone qualifying candidate with checked evidence', () => {
  const rows = [row('BTCUSDT'), row('XCNUSDT'), row('ETHUSDT', point())];
  const skipped = prepare(rows.slice(0, 2));
  assert.equal(skipped.action, 'wait');
  assert.equal(skipped.code, 'noCandidates');
  assert.deepEqual(skipped.counts, { examined: 2, total: 2, eligible: 0, shortlisted: 0 });
  const answer = prepare(rows);
  assert.equal(answer.action, 'open');
  assert.equal(answer.source, 'rules');
  assert.equal(answer.symbol, 'ETHUSDT');
  assert.equal(answer.direction, 'long');
  assert.equal(answer.screener, 'Скринер');
  assert.equal(answer.candidate.expiresAtMs, nowMs + 28_000);
  assert.match(answer.reason, /ETHUSDT.*0[,.]81.*80.*0[,.]53/u);
});

test('ranks eligible symbols before capping the shortlist and offers only verified facts and ids to the model', () => {
  const rows = [row('ONEUSDT', point('long', 55)), row('TWOUSDT', point('long', 60)), row('THREEUSDT', point('long', 65)),
    row('FOURUSDT', point('long', 75)), row('ZETAUSDT', point('long', 100)), row('AVAAIUSDT', point('short', 100))];
  const prepared = prepare(rows);
  assert.equal(prepared.action, 'choose');
  assert.deepEqual(prepared.shortlist.map(({ id }) => id),
    ['AVAAIUSDT:short', 'ZETAUSDT:long', 'FOURUSDT:long', 'THREEUSDT:long', 'TWOUSDT:long']);
  assert.deepEqual(prepared.counts, { examined: 6, total: 6, eligible: 6, shortlisted: 5 });
  assert.deepEqual(dynamicsChoiceSchema.required, ['candidateId']);
  assert.equal(dynamicsChoiceSchema.additionalProperties, false);

  const decided = resolveDynamicsChoice(prepared, { candidateId: 'AVAAIUSDT:short' }, nowMs + 2_000);
  assert.equal(decided.action, 'open');
  assert.equal(decided.source, 'model');
  assert.match(decided.reason, /AVAAIUSDT.+шорт/u);
  assert.equal(decided.candidate, prepared.shortlist[0]);
  assert.equal(resolveDynamicsChoice(prepared, { candidateId: null }, nowMs).code, 'modelVeto');
  assert.equal(resolveDynamicsChoice(prepared, { candidateId: 'ONEUSDT:long' }, nowMs).code, 'invalidChoice');
  assert.equal(resolveDynamicsChoice(prepared, { candidateId: 'AVAAIUSDT:short', reason: 'fabricated' }, nowMs).code, 'invalidChoice');
});

test('does not use a model selection from the future or beyond the evidence expiry', () => {
  const prepared = prepare([row('BTCUSDT', point('long', 90, nowMs + 1_000)), row('XCNUSDT', point())]);
  const choose = (at) => resolveDynamicsChoice(prepared, { candidateId: 'BTCUSDT:long' }, at);
  assert.equal(choose(nowMs - 1).code, 'invalidChoice');
  assert.equal(choose(nowMs + 1_000).action, 'open');
  assert.equal(choose(nowMs + 1_001).code, 'staleCandidate');
});

test('refuses partial and duplicate-symbol pages without mistaking missing rows for a flat proven candidate set', () => {
  const rows = [row('BTCUSDT', point())];
  const partial = { complete: false, examined: 20, total: 141 };
  const missing = { complete: true, examined: 20, total: 20 };
  for (const coverage of [partial, missing]) {
    const result = prepare(rows, { coverage });
    assert.equal(result.action, 'wait');
    assert.equal(result.code, 'incompleteCoverage');
    assert.match(result.reason, /неполн/u);
  }
  const duplicate = prepare([row('BTCUSDT', point()), row('BTCUSDT', point())]);
  assert.equal(duplicate.code, 'incompleteCoverage');
});

test('full pagination reports market rows that still need distinct fresh samples', () => {
  const result = prepare([row('BTCUSDT'), row('XCNUSDT')], {
    coverage: { complete: true, examined: 2, total: 2, warmingUp: 1, repeated: 1, unassessed: 0 },
  });
  assert.equal(result.coverage.complete, true);
  assert.equal(result.action, 'wait');
  assert.match(result.reason, /история собирается по 1.*повтор замера по 1/iu);
});

test('a verified position close takes precedence over entry and still works with a paused or incomplete market', () => {
  const rows = [row('BTCUSDT', point())];
  const result = prepare(rows, { positions: [position('BTCUSDT', 'hold', -1), position('ZETAUSDT', 'close', 2.01),
    position('AVAAIUSDT', 'close', 2.6)], entriesAllowed: false, coverage: { complete: false, examined: 1, total: 12 } });
  assert.equal(result.action, 'close');
  assert.equal(result.source, 'rules');
  assert.equal(result.symbol, 'AVAAIUSDT');
  assert.equal(result.positionIdx, 0);
  assert.match(result.reason, /310.*2[,.]8.*2[,.]6/u);
});

test('no new position on a ticker with verified exposure and account or position errors never claim flatness', () => {
  const rows = [row('BTCUSDT', point('short'))];
  const result = prepare(rows, { positions: [position('BTCUSDT', 'hold', -1)] });
  assert.equal(result.action, 'hold');
  assert.equal(result.symbol, 'BTCUSDT');
  assert.equal(result.counts.eligible, 0);
  assert.equal(prepare(rows, { accountStatus: 'unknown' }).code, 'accountUnavailable');
  assert.equal(prepare(rows, { positions: undefined }).code, 'invalidPositions');
  assert.equal(prepare(rows, { positions: [position('BTCUSDT', 'hold', -1), position('BTCUSDT', 'close')] }).code, 'invalidPositions');
  assert.equal(prepare(rows, { positions: [position('BTCUSDT', 'wait', -1)] }).action, 'wait');
});

test('market-only emits hypothetical unverified-account proposals and preserves an entry pause', () => {
  const rows = [row('ETHUSDT', point())];
  const proposal = prepare(rows, { accountStatus: 'market-only', positions: undefined });
  assert.equal(proposal.action, 'open');
  assert.equal(proposal.simulationOnly, true);
  assert.equal(proposal.accountStatus, 'market-only');
  assert.match(proposal.reason, /сч[её]т.*не проверялся/iu);
  assert.doesNotMatch(proposal.reason, /позиций нет/iu);
  assert.equal(prepare(rows, { accountStatus: 'market-only', entriesAllowed: false }).code, 'entriesPaused');
});

test('retains specific bounded candle rejection details for a ranked entry and a model veto', async () => {
  const rules = {
    ...compiled, program: { version: 2 },
    classifyEntry(entry, [{ symbol }], onReject) {
      if (symbol === 'BTCUSDT') return onReject?.({ code: 'bounceTooSmall', evidence: { bouncePct: 0.1, minBouncePct: 0.2,
        raw: 'private candle evidence' } });
      return { direction: entry.direction, setup: 'continuation', marketContext: { candleEndMs: nowMs - 20_000,
        trend15Pct: 1, trend60Pct: 2, atrPct: 0.2, level: 100, levelDistanceAtr: -1, bouncePct: null } };
    },
  };
  const rows = [row('BTCUSDT', point()), row('ETHUSDT', point()), row('LITUSDT', point('short'))];
  const input = { nowMs, screener: 'Скринер', rows, coverage: { complete: true, examined: 3, total: 3 },
    positions: [], entriesAllowed: true, accountStatus: 'ready' };
  const prepared = await confirmDynamicsContext(rules, prepareDynamicsDecision(rules, input), {
    readCandles: ({ symbol }) => [{ symbol }], signal: new AbortController().signal, now: () => nowMs,
  });
  assert.equal(prepared.action, 'choose');
  const expected = [{ symbol: 'BTCUSDT', direction: 'long', code: 'bounceTooSmall', evidence: { bouncePct: 0.1, minBouncePct: 0.2 } }];
  for (const id of ['ETHUSDT:long', null]) {
    const decision = resolveDynamicsChoice(prepared, { candidateId: id }, nowMs);
    assert.deepEqual(decision.contextRejections, expected);
    assert.match(decision.reason, /BTCUSDT лонг.*отскок.*0,1%.*0,2%/u);
    assert.doesNotMatch(JSON.stringify(decision), /private candle evidence/u);
    assert.ok(decision.reason.length <= 500);
  }
});

test('reports missing and expired candle signals while retaining the managed hold decision', async () => {
  const rules = { ...compiled, program: { version: 2 } };
  const positions = [position('EVAAUSDT', 'hold', -1)];
  const rows = [row('BTCUSDT', point()), row('ARBUSDT', point('short', 80, nowMs))];
  const prepared = prepareDynamicsDecision(rules, { nowMs, screener: 'Скринер', rows, positions, entriesAllowed: true,
    accountStatus: 'ready', coverage: { complete: true, examined: 2, total: 2 } });
  const decision = await confirmDynamicsContext(rules, prepared, { signal: new AbortController().signal,
    readCandles: () => { throw new Error('private response body'); }, now: () => nowMs + 1_000 });
  assert.equal(decision.action, 'hold');
  assert.doesNotMatch(JSON.stringify(decision), /private response body/u);
  assert.deepEqual(decision.contextRejections.map(({ symbol, direction, code }) => [symbol, direction, code]), [
    ['ARBUSDT', 'short', 'signalExpired'], ['BTCUSDT', 'long', 'historyUnavailable'],
  ]);
  assert.match(decision.reason, /EVAAUSDT.*ARBUSDT шорт.*устарел.*BTCUSDT лонг.*нет свечей/u);
});

test('preserves a complete concrete rejection and counts omitted entries within the journal limit', () => {
  const contextRejections = Array.from({ length: 8 }, (_, index) => ({
    symbol: `${'A'.repeat(31)}${index}USDT`, direction: 'short', code: 'bounceTooSmall',
    evidence: { bouncePct: 0.19999, minBouncePct: 0.2 },
  }));
  const reason = withDynamicsContextReason('Длинное пояснение принятого решения. '.repeat(16), { contextRejections });
  assert.ok(reason.length <= 500);
  assert.ok(reason.includes(`${contextRejections[0].symbol} шорт — отскок 0,19999% меньше 0,2%.`));
  assert.match(reason, /Ещё 7\.$/u);
});
