import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addBlock58Quantity, compareBlock58Quantity, block58RemainingQuantity, createBlock58State, reduceBlock58 } from './block58-strategy.mjs';

const schemaVersion = 1;
const scopeLimit = 50;
const recoveryLimit = 32;
const retentionMs = 30 * 24 * 60 * 60 * 1_000;
const statuses = ['reconciling', 'ready', 'manual_hold'];
const actions = ['enter', 'take_profit', 'exit', 'cancel'];
const orderStatuses = ['unknown', 'working', 'partial', 'filled', 'cancelled', 'rejected', 'not_dispatched'];
const terminalStatuses = ['filled', 'cancelled', 'rejected', 'not_dispatched'];
const orderReference = /^[A-Za-z0-9_.:-]{1,128}$/u;
const amount = /^\d{1,40}(?:\.\d{1,40})?$/u;
const timestamp = (value) => Number.isSafeInteger(value) && value > 0;
const integer = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const hash = (value) => createHash('sha256').update(value).digest('hex');

function stableDecisionId(storeId, key, decisionKey) {
  const hex = hash(JSON.stringify([storeId, key, decisionKey]));
  const variant = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

class StrategyStateError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.name = 'StrategyStateError';
    this.code = code;
  }
}

const fail = (code, message, cause) => new StrategyStateError(code, message, cause);
const corrupt = (error) => fail('corruptStore', 'Strategy database is corrupt or has an unsupported schema', error);
const unsafe = (error) => fail('unsafeStorePath', 'Strategy database path or permissions are unsafe', error);
const mismatch = () => fail('identityMismatch', 'Strategy database belongs to another account, agent, or position mode');
const staleFinding = () => fail('staleFinding', 'Manual recovery finding changed');
const intentMismatch = () => fail('intentMismatch', 'Decision key already has different staged terms');

function optionalStat(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw unsafe(error); }
}

function owns(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function ensureDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw unsafe(error); }
  const stat = optionalStat(path);
  if (!stat?.isDirectory() || !owns(stat) || (stat.mode & 0o7777) !== 0o700) throw unsafe();
}

function checkFile(path) {
  const stat = optionalStat(path);
  if (stat && (!stat.isFile() || !owns(stat) || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600)) throw unsafe();
  return stat !== null;
}

function identityHash(identity) {
  const { cozyOrigin, agentId, accountFingerprint, environment, positionMode } = identity ?? {};
  if (![cozyOrigin, agentId, accountFingerprint, environment, positionMode].every((field) =>
    typeof field === 'string' && field.length > 0 && field.length <= 256)) throw mismatch();
  let origin;
  try { origin = new URL(cozyOrigin); } catch { throw mismatch(); }
  if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password) throw mismatch();
  return hash(JSON.stringify([origin.origin, agentId, accountFingerprint, environment, positionMode]));
}

function scopeKey(scope) {
  const { strategyId, market, symbol, positionIdx } = scope ?? {};
  if (strategyId !== 'block58' || market !== 'linear' || !/^[A-Z0-9]{1,32}USDT$/u.test(symbol ?? '') ||
      ![0, 1, 2].includes(positionIdx)) throw fail('invalidScope', 'Invalid strategy scope');
  return JSON.stringify([strategyId, market, symbol, positionIdx]);
}

function transaction(database, run) {
  if (database.isTransaction) return run();
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function initialize(database, identity) {
  transaction(database, () => {
    database.exec(`
      CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE recoveries (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, runId TEXT NOT NULL, revision INTEGER NOT NULL,
        commandVersion INTEGER NOT NULL, phase TEXT NOT NULL, startedAt INTEGER NOT NULL, completedAt INTEGER
      ) STRICT;
      CREATE TABLE scopes (
        key TEXT PRIMARY KEY, strategyId TEXT NOT NULL, market TEXT NOT NULL, symbol TEXT NOT NULL, positionIdx INTEGER NOT NULL,
        status TEXT NOT NULL, version INTEGER NOT NULL, reason TEXT, findingId TEXT, finding TEXT,
        state TEXT NOT NULL, exchangeAsOfMs INTEGER, updatedAt INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE intents (
        decisionId TEXT PRIMARY KEY, scopeKey TEXT NOT NULL REFERENCES scopes(key), decisionKey TEXT NOT NULL,
        action TEXT NOT NULL, draft TEXT NOT NULL, tradeId TEXT, status TEXT NOT NULL, orderId TEXT, orderLinkId TEXT,
        filledQuantity TEXT, accepted INTEGER NOT NULL, needsReconciliation INTEGER NOT NULL, actual TEXT,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, UNIQUE (scopeKey, decisionKey)
      ) STRICT;
      CREATE UNIQUE INDEX strategy_order_id ON intents(orderId) WHERE action <> 'cancel' AND orderId IS NOT NULL;
      CREATE UNIQUE INDEX strategy_order_link_id ON intents(orderLinkId) WHERE action <> 'cancel' AND orderLinkId IS NOT NULL;
      CREATE TABLE executions (
        execId TEXT PRIMARY KEY, decisionId TEXT NOT NULL REFERENCES intents(decisionId) ON DELETE CASCADE,
        quantity TEXT NOT NULL, price TEXT NOT NULL, at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX executions_order ON executions(decisionId);
      CREATE TABLE acknowledgements (
        operationId TEXT PRIMARY KEY, scopeKey TEXT NOT NULL REFERENCES scopes(key), findingId TEXT NOT NULL,
        version INTEGER NOT NULL, revision INTEGER, commandVersion INTEGER, stagedAt INTEGER NOT NULL, completedAt INTEGER
      ) STRICT;
      PRAGMA user_version = ${schemaVersion};
    `);
    const insert = database.prepare('INSERT INTO metadata VALUES (?, ?)');
    insert.run('identity', identity);
    insert.run('storeId', randomUUID());
  });
}

function verifyDatabase(database, identity, expectedStoreId) {
  if (database.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
      database.prepare('PRAGMA user_version').get()?.user_version !== schemaVersion) throw corrupt();
  const meta = database.prepare('SELECT value FROM metadata WHERE name = ?');
  const storeId = meta.get('storeId')?.value;
  if (!storeId) throw corrupt();
  if (meta.get('identity')?.value !== identity || (expectedStoreId && expectedStoreId !== storeId)) throw mismatch();
  return storeId;
}

function json(value) {
  if (value === undefined || value === null) return null;
  const encoded = JSON.stringify(value, (_, nested) => nested && typeof nested === 'object' && !Array.isArray(nested)
    ? Object.fromEntries(Object.keys(nested).sort().map((key) => [key, nested[key]])) : nested);
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > 16_384) throw fail('invalidState', 'Strategy record is too large');
  return encoded;
}

function decodeScope(row) {
  if (!row) return null;
  const { key, finding, state, ...rest } = row;
  return { ...rest, finding: finding === null ? null : JSON.parse(finding), state: JSON.parse(state) };
}

function decodeIntent(row) {
  if (!row) return null;
  const { draft, actual, scopeKey: _scope, accepted, needsReconciliation, ...rest } = row;
  return { ...JSON.parse(draft), ...rest, accepted: Boolean(accepted), needsReconciliation: Boolean(needsReconciliation),
    actual: actual === null ? null : JSON.parse(actual) };
}

function normalizedDraft(draft) {
  const { decisionKey, action, request, cause, signal, frozen } = draft ?? {};
  if (typeof decisionKey !== 'string' || decisionKey.length < 1 || decisionKey.length > 512 || !actions.includes(action) ||
      !request || typeof request !== 'object' || Array.isArray(request)) throw fail('invalidIntent', 'Invalid strategy intent');
  if (action === 'enter' && (!frozen || !signal || !['Buy', 'Sell'].includes(frozen.side) || !timestamp(frozen.signalAt) ||
      !timestamp(frozen.deadline))) throw fail('invalidIntent', 'Entry intent has no verified signal or frozen levels');
  if (action === 'cancel' && !orderReference.test(request.targetDecisionId ?? '')) throw fail('invalidIntent', 'Cancellation has no matching intent');
  return { decisionKey, action, request, ...(cause && { cause }), ...(signal && { signal }), ...(frozen && { frozen }) };
}

function normalizeExecution(value) {
  const { execId, qty, price, at } = value ?? {};
  if (!orderReference.test(execId ?? '') || !amount.test(String(qty)) || compareBlock58Quantity(qty, '0') <= 0 ||
      !amount.test(String(price)) || compareBlock58Quantity(price, '0') <= 0 || !timestamp(at)) {
    throw fail('invalidEvidence', 'Invalid strategy execution evidence');
  }
  return { execId, qty: String(qty), price: String(price), at };
}

function orderTerms(terms) {
  if (!terms || typeof terms !== 'object') return null;
  const fields = ['orderId', 'orderLinkId', 'side', 'price', 'qty', 'quantity', 'size', 'timeInForce', 'stopLoss', 'takeProfit',
    'trailingStop', 'reduceOnly', 'positionIdx', 'orderType', 'openedAtMs'];
  return Object.fromEntries(fields.flatMap((field) => {
    const value = terms[field];
    if (typeof value === 'string' && value.length <= 128 || Number.isFinite(value) || typeof value === 'boolean') return [[field, value]];
    return [];
  }));
}

function findingTerms(finding) {
  if (!finding || typeof finding !== 'object') return null;
  return { expected: orderTerms(finding.expected), actual: orderTerms(finding.actual) };
}

function syncDirectory(directory) {
  const descriptor = openSync(directory, 'r');
  try { fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
}

function atomicJson(path, data) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const descriptor = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(descriptor, JSON.stringify(data));
      fsyncSync(descriptor);
    } finally { closeSync(descriptor); }
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally { rmSync(temp, { force: true }); }
}

export function openStrategyState({ runtimeDir, identity, allowInitialize = false, expectedStoreId, now = Date.now }) {
  const fingerprint = identityHash(identity);
  const strategyDir = resolve(runtimeDir, 'strategy');
  const path = join(strategyDir, 'state.sqlite');
  if (!optionalStat(strategyDir) && !allowInitialize) throw fail('missingStore', 'Provisioned strategy database is missing');
  ensureDirectory(strategyDir);
  let exists = checkFile(path);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (checkFile(`${path}${suffix}`) && !exists) throw corrupt();
  }
  if (!exists) {
    if (!allowInitialize || expectedStoreId) throw fail('missingStore', 'Provisioned strategy database is missing');
    try { closeSync(openSync(path, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw unsafe(error); exists = true; }
  }
  let database;
  let storeId;
  try {
    database = new DatabaseSync(path, { allowExtension: false, timeout: 5_000 });
    database.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF');
    if (!exists) initialize(database, fingerprint);
    storeId = verifyDatabase(database, fingerprint, expectedStoreId);
    if (!exists) syncDirectory(strategyDir);
  } catch (error) {
    database?.close();
    throw error instanceof StrategyStateError ? error : corrupt(error);
  }

  const scopeQuery = database.prepare('SELECT * FROM scopes WHERE key = ?');
  const scopeRows = database.prepare('SELECT * FROM scopes ORDER BY symbol, positionIdx, strategyId');
  const intByKey = database.prepare('SELECT * FROM intents WHERE scopeKey = ? AND decisionKey = ?');
  const intById = database.prepare('SELECT * FROM intents WHERE scopeKey = ? AND decisionId = ?');
  const intRows = database.prepare('SELECT * FROM intents WHERE scopeKey = ? ORDER BY createdAt, rowid');
  const recoveryQuery = database.prepare('SELECT * FROM recoveries ORDER BY sequence DESC LIMIT 1');
  const getRecovery = () => {
    const recovery = recoveryQuery.get();
    return recovery ? { ...recovery } : null;
  };
  const getScope = (scope) => decodeScope(scopeQuery.get(scopeKey(scope)));
  const listScopes = () => scopeRows.all().map(decodeScope);
  const getIntents = (scope, { pendingOnly = false } = {}) => intRows.all(scopeKey(scope)).map(decodeIntent)
    .filter((intent) => !pendingOnly || intent.needsReconciliation || !terminalStatuses.includes(intent.status));
  function guardRecovery(recoveryId) {
    const recovery = getRecovery();
    if (recoveryId !== undefined && recovery?.id !== recoveryId) throw fail('staleRecovery', 'Strategy recovery session changed');
    return recovery;
  }

  function ensureScope(key, scope) {
    const previous = decodeScope(scopeQuery.get(key));
    if (previous) return previous;
    const { strategyId, market, symbol, positionIdx } = scope;
    database.prepare('INSERT INTO scopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(key,
      strategyId, market, symbol, positionIdx, 'reconciling', 1, 'baselineRequired', null, null, json(createBlock58State()), null, now());
    return decodeScope(scopeQuery.get(key));
  }

  function guardScope(row, expectedVersion) {
    if (expectedVersion !== undefined && row.version !== expectedVersion) throw fail('staleScope', 'Strategy scope version changed');
  }

  function saveScope(key, previous, next) {
    const state = json(next.state);
    const finding = json(next.finding);
    const changedStatus = ['status', 'reason', 'findingId'].some((field) => next[field] !== previous[field]) || finding !== json(previous.finding);
    if (!changedStatus && state === json(previous.state) && next.exchangeAsOfMs === previous.exchangeAsOfMs) return previous;
    const version = previous.version + (previous.status === 'manual_hold' && !changedStatus ? 0 : 1);
    database.prepare(`UPDATE scopes SET status = ?, version = ?, reason = ?, findingId = ?, finding = ?, state = ?,
      exchangeAsOfMs = ?, updatedAt = ? WHERE key = ?`).run(next.status, version, next.reason, next.findingId,
      finding, state, next.exchangeAsOfMs, now(), key);
    return decodeScope(scopeQuery.get(key));
  }

  function prune() {
    const cutoff = now() - retentionMs;
    database.prepare('DELETE FROM acknowledgements WHERE completedAt < ?').run(cutoff);
    database.prepare(`DELETE FROM intents WHERE updatedAt < ? AND needsReconciliation = 0
      AND status IN ('filled', 'cancelled', 'rejected', 'not_dispatched')
      AND scopeKey IN (SELECT key FROM scopes WHERE exchangeAsOfMs >= ? AND json_extract(state, '$.trade') IS NULL)`)
      .run(cutoff, cutoff);
  }

  function beginRecovery({ runId, revision, commandVersion }) {
    if (!orderReference.test(runId ?? '') || !integer(revision, 1) || !integer(commandVersion)) {
      throw fail('invalidRecovery', 'Invalid strategy recovery identity');
    }
    return transaction(database, () => {
      const previous = getRecovery();
      if (previous && commandVersion < previous.commandVersion) throw fail('staleRecovery', 'Recovery command is older than its durable predecessor');
      const nowMs = now();
      database.prepare(`UPDATE recoveries SET phase = 'superseded', completedAt = ? WHERE phase = 'reconciling'`).run(nowMs);
      database.prepare(`UPDATE scopes SET status = 'reconciling', version = version + 1, reason = 'recoveryStarted',
        updatedAt = ? WHERE status = 'ready'`).run(nowMs);
      database.prepare(`INSERT INTO recoveries (id, runId, revision, commandVersion, phase, startedAt)
        VALUES (?, ?, ?, ?, 'reconciling', ?)`).run(randomUUID(), runId, revision, commandVersion, nowMs);
      database.prepare('DELETE FROM recoveries WHERE sequence <= (SELECT max(sequence) FROM recoveries) - ?').run(recoveryLimit);
      prune();
      return getRecovery();
    });
  }

  function completeRecovery(recoveryId) {
    return transaction(database, () => {
      const recovery = guardRecovery(recoveryId);
      if (!recovery) throw fail('staleRecovery', 'Strategy recovery has not started');
      if (recovery.phase === 'ready') return recovery;
      const at = now();
      for (const previous of listScopes()) {
        if (previous.status !== 'ready') continue;
        const state = reduceBlock58(previous.state, { type: 'recovered', at, newBaseline: previous.state.entryAfter === null });
        saveScope(scopeKey(previous), previous, { ...previous, state });
      }
      database.prepare(`UPDATE recoveries SET phase = 'ready', completedAt = ? WHERE id = ?`).run(at, recoveryId);
      return getRecovery();
    });
  }

  function setScopeStatus(scope, { status, reason = null, finding, newBaseline = false }, { recoveryId, expectedVersion } = {}) {
    if (!statuses.includes(status) || reason !== null && (typeof reason !== 'string' || reason.length > 128)) {
      throw fail('invalidScope', 'Invalid recovery scope status');
    }
    return transaction(database, () => {
      const recovery = guardRecovery(recoveryId);
      const key = scopeKey(scope);
      const previous = ensureScope(key, scope);
      guardScope(previous, expectedVersion);
      if (previous.status === 'manual_hold' && status !== 'manual_hold') return previous;
      if (status === 'ready' && getIntents(scope, { pendingOnly: true }).some((intent) => intent.needsReconciliation)) return previous;
      const details = status === 'manual_hold' ? findingTerms(finding) : null;
      const sameFinding = previous.status === 'manual_hold' && previous.reason === reason && json(details) === json(previous.finding);
      const findingId = status === 'manual_hold' ? sameFinding ? previous.findingId : randomUUID() : null;
      let state = previous.state;
      if (status === 'ready' && (newBaseline || previous.status !== 'ready' && recovery?.phase === 'ready')) {
        state = reduceBlock58(state, { type: 'recovered', at: now(), newBaseline: newBaseline || state.entryAfter === null });
      }
      return saveScope(key, previous, { ...previous, status, reason, finding: details, findingId, state });
    });
  }

  function applyEvents(scope, events, { recoveryId, expectedVersion } = {}) {
    return transaction(database, () => {
      guardRecovery(recoveryId);
      const key = scopeKey(scope);
      const previous = ensureScope(key, scope);
      guardScope(previous, expectedVersion);
      let next = { ...previous };
      for (const event of events) {
        if (event.type === 'exchange_checkpoint') {
          if (!timestamp(event.at)) throw fail('invalidEvidence', 'Invalid exchange coverage timestamp');
          next.exchangeAsOfMs = Math.max(next.exchangeAsOfMs ?? 0, event.at);
        } else {
          if (['orderEvidence', 'intentStaged'].includes(event.type)) throw fail('invalidEvidence', 'Use durable order evidence for strategy executions');
          next.state = reduceBlock58(next.state, event);
        }
      }
      return saveScope(key, previous, next);
    });
  }

  function stageIntent(scope, raw, { expectedVersion, recoveryId } = {}) {
    const draft = normalizedDraft(raw);
    const body = json(draft);
    return transaction(database, () => {
      const recovery = guardRecovery(recoveryId);
      const key = scopeKey(scope);
      const existing = intByKey.get(key, draft.decisionKey);
      if (existing) {
        if (existing.draft !== body) throw intentMismatch();
        return { ...decodeIntent(existing), staged: false };
      }
      const previous = ensureScope(key, scope);
      guardScope(previous, expectedVersion);
      if (recovery?.phase !== 'ready' || previous.status !== 'ready') throw fail('scopeUnavailable', 'Strategy scope is unavailable for new intents');
      const pending = getIntents(scope, { pendingOnly: true });
      if (pending.some((intent) => intent.needsReconciliation)) throw fail('scopeUnavailable', 'Strategy has a pending unresolved intent');
      if (draft.action === 'cancel') {
        const target = pending.find((intent) => intent.decisionId === draft.request.targetDecisionId);
        if (!target || !['working', 'partial'].includes(target.status) ||
            (draft.request.orderId && draft.request.orderId !== target.orderId) ||
            (draft.request.orderLinkId && draft.request.orderLinkId !== target.orderLinkId)) throw intentMismatch();
      } else if (pending.length) throw fail('scopeUnavailable', 'Strategy has another open order');
      if (draft.action === 'enter' && (previous.state.trade || previous.state.observation?.at !== draft.frozen.signalAt ||
          previous.state.definition !== draft.frozen.definition || draft.frozen.signalAt <= previous.state.entryAfter ||
          (previous.state.zone?.sides[draft.frozen.side]?.spentSignalAt ?? 0) >= draft.frozen.signalAt)) throw intentMismatch();
      const decisionId = stableDecisionId(storeId, key, draft.decisionKey);
      const at = now();
      const tradeId = previous.state.trade?.entryDecisionId ?? null;
      database.prepare(`INSERT INTO intents (decisionId, scopeKey, decisionKey, action, draft, tradeId, status,
        accepted, needsReconciliation, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, 'staged', 0, 1, ?, ?)`)
        .run(decisionId, key, draft.decisionKey, draft.action, body, tradeId, at, at);
      const intent = decodeIntent(intById.get(key, decisionId));
      const state = reduceBlock58(previous.state, { type: 'intentStaged', intent });
      saveScope(key, previous, { ...previous, state });
      return { ...intent, staged: true };
    });
  }

  function guardExchangeOrder(intent, orderId, orderLinkId) {
    if (intent.action === 'cancel') return;
    if (database.prepare(`SELECT decisionId FROM intents WHERE action <> 'cancel' AND decisionId <> ?
      AND (orderId = ? OR orderLinkId = ?) LIMIT 1`).get(intent.decisionId, orderId, orderLinkId)) {
      throw fail('evidenceMismatch', 'Exchange order identity is already assigned to another strategy intent');
    }
  }

  function saveExecutions(intent, evidence, orderId) {
    const executions = (evidence.executions ?? []).map(normalizeExecution);
    if (executions.length && (!orderId || intent.action === 'cancel')) throw fail('invalidEvidence', 'Execution does not belong to a verified create order');
    const recorded = database.prepare('SELECT * FROM executions WHERE execId = ?');
    const insert = database.prepare('INSERT INTO executions VALUES (?, ?, ?, ?, ?)');
    const fresh = [];
    for (const execution of executions) {
      const previous = recorded.get(execution.execId);
      if (previous) {
        if (previous.decisionId !== intent.decisionId || compareBlock58Quantity(previous.quantity, execution.qty) !== 0 ||
            compareBlock58Quantity(previous.price, execution.price) !== 0 || previous.at !== execution.at) {
          throw fail('evidenceMismatch', 'Execution identity conflicts with its earlier receipt');
        }
      } else {
        insert.run(execution.execId, intent.decisionId, execution.qty, execution.price, execution.at);
        fresh.push(execution);
      }
    }
    return fresh;
  }

  function applyEvidence(scope, evidence, { recoveryId, expectedVersion } = {}) {
    return transaction(database, () => {
      guardRecovery(recoveryId);
      const key = scopeKey(scope);
      const previous = ensureScope(key, scope);
      guardScope(previous, expectedVersion);
      const { decisionId, coverage, position } = evidence;
      const hasVerifiedFlat = coverage?.complete === true && position === null;
      let state = previous.state;
      let status = previous.status;
      let reason = previous.reason;
      if (decisionId !== undefined) {
        const row = intById.get(key, decisionId);
        if (!row) throw fail('invalidEvidence', 'Order outcome does not match a staged strategy decision');
        const intent = decodeIntent(row);
        const observed = evidence.status === 'accepted' ? 'working' : evidence.status;
        if (!orderStatuses.includes(observed) || (evidence.filledQuantity !== undefined && !amount.test(String(evidence.filledQuantity)))) {
          throw fail('invalidEvidence', 'Invalid order status or filled quantity');
        }
        for (const field of ['orderId', 'orderLinkId']) {
          if (evidence[field] == null) continue;
          if (!orderReference.test(evidence[field]) || (intent[field] && evidence[field] !== intent[field])) {
            throw fail('evidenceMismatch', 'Order identity conflicts with the original strategy intent');
          }
        }
        const orderId = intent.orderId ?? evidence.orderId ?? null;
        const orderLinkId = intent.orderLinkId ?? evidence.orderLinkId ?? null;
        guardExchangeOrder(intent, orderId, orderLinkId);
        const fresh = saveExecutions(intent, evidence, orderId);
        const executions = database.prepare('SELECT quantity FROM executions WHERE decisionId = ?').all(decisionId);
        const provenQty = executions.reduce((total, exec) => addBlock58Quantity(total, exec.quantity), '0');
        const reported = evidence.filledQuantity === undefined ? null : String(evidence.filledQuantity);
        const filledQuantity = [reported, intent.filledQuantity, executions.length ? provenQty : null].filter((value) => value !== null)
          .reduce((max, value) => max === null || compareBlock58Quantity(value, max) > 0 ? value : max, null);
        const orderStatus = terminalStatuses.includes(intent.status) && !(intent.status === 'cancelled' && observed === 'filled')
          ? intent.status : observed;
        const acceptanceProven = intent.accepted || evidence.accepted === true || executions.length > 0 ||
          ['working', 'partial', 'filled'].includes(observed) && orderId !== null;
        if ((['not_dispatched', 'rejected'].includes(orderStatus) && acceptanceProven) ||
            ['working', 'partial', 'filled'].includes(orderStatus) && !orderId && !orderLinkId) {
          throw fail('evidenceMismatch', 'Order receipt contradicts durable identity or acceptance');
        }
        const needsReconciliation = orderStatus === 'unknown' ||
          (intent.action !== 'cancel' && ['working', 'partial', 'filled', 'cancelled'].includes(orderStatus) &&
            !acceptanceProven && evidence.accepted !== false) ||
          (['filled', 'partial', 'cancelled'].includes(orderStatus) && filledQuantity === null) ||
          (intent.action !== 'cancel' && filledQuantity !== null && compareBlock58Quantity(filledQuantity, provenQty) > 0) ||
          (orderStatus === 'filled' && compareBlock58Quantity(provenQty, '0') === 0 && intent.action !== 'cancel');
        const actual = json(orderTerms(evidence.actual)) ?? row.actual;
        if (fresh.length || orderStatus !== row.status || orderId !== row.orderId || orderLinkId !== row.orderLinkId ||
            filledQuantity !== row.filledQuantity || Number(acceptanceProven) !== row.accepted ||
            Number(needsReconciliation) !== row.needsReconciliation || actual !== row.actual) {
          database.prepare(`UPDATE intents SET status = ?, orderId = ?, orderLinkId = ?, filledQuantity = ?, accepted = ?,
            needsReconciliation = ?, actual = ?, updatedAt = ? WHERE decisionId = ?`).run(orderStatus, orderId, orderLinkId,
            filledQuantity, Number(acceptanceProven), Number(needsReconciliation), actual, now(), decisionId);
        }
        state = reduceBlock58(state, { type: 'orderEvidence', intent, accepted: acceptanceProven,
          executions: fresh, flat: hasVerifiedFlat && !needsReconciliation });
        if (needsReconciliation && status !== 'manual_hold') { status = 'reconciling'; reason = 'unresolvedIntent'; }
      } else if (hasVerifiedFlat && state.trade) {
        state = reduceBlock58(state, { type: 'orderEvidence', intent: { action: 'snapshot' }, flat: true });
      }
      const exchangeAsOfMs = coverage?.complete === true && timestamp(coverage.asOfMs)
        ? Math.max(previous.exchangeAsOfMs ?? 0, coverage.asOfMs) : previous.exchangeAsOfMs;
      return saveScope(key, previous, { ...previous, state, status, reason, exchangeAsOfMs });
    });
  }

  function applyReconciliation(scope, { evidence = [], events = [], status, position, coverage } = {}, options = {}) {
    return transaction(database, () => {
      const { recoveryId, expectedVersion } = options;
      guardRecovery(recoveryId);
      const key = scopeKey(scope);
      guardScope(ensureScope(key, scope), expectedVersion);
      const fence = { recoveryId };
      for (const outcome of evidence) {
        applyEvidence(scope, { ...outcome, position: undefined, coverage: undefined }, fence);
      }
      let row = applyEvents(scope, events.filter((event) => event.type !== 'exchange_checkpoint'), fence);
      if (coverage?.complete === true && position === null) row = applyEvidence(scope, { position, coverage: { complete: true } }, fence);
      if (status?.status === 'ready' && coverage?.complete === true && position !== undefined) {
        const trade = row.state.trade;
        const continuity = position === null ? !trade : trade && trade.frozen.side === position.side &&
          amount.test(String(position.size)) && compareBlock58Quantity(block58RemainingQuantity(trade), position.size) === 0;
        if (!continuity) return setScopeStatus(scope, { status: 'reconciling', reason: 'positionMismatch' }, fence);
        if (trade && timestamp(position.openedAtMs)) {
          const captured = trade.position?.openedAtMs;
          if (captured && captured !== position.openedAtMs) {
            return setScopeStatus(scope, { status: 'manual_hold', reason: 'manual_position',
              finding: { expected: trade.position, actual: position } }, fence);
          }
          if (!captured) row = saveScope(key, row, { ...row, state: { ...row.state,
            trade: { ...trade, position: { openedAtMs: position.openedAtMs, side: position.side, size: position.size } } } });
        }
      }
      if (status) row = setScopeStatus(scope, status, fence);
      if (row.status !== 'ready') return row;
      const checkpoints = events.filter((event) => event.type === 'exchange_checkpoint');
      if (coverage?.complete === true && timestamp(coverage.asOfMs)) checkpoints.push({ type: 'exchange_checkpoint', at: coverage.asOfMs });
      return applyEvents(scope, checkpoints, fence);
    });
  }

  function matchesControl({ revision, commandVersion }, current) {
    return (revision == null || revision === current?.revision) && (commandVersion == null || commandVersion === current?.commandVersion);
  }

  function guardAcknowledgementControl(acknowledgement) {
    if (!matchesControl(acknowledgement, getRecovery())) throw fail('staleRecovery', 'Owner recovery command or revision changed');
  }

  function pendingAcknowledgements() {
    const current = getRecovery();
    return database.prepare(`SELECT a.operationId, a.findingId, a.version, a.revision, a.commandVersion,
      s.strategyId, s.market, s.symbol, s.positionIdx FROM acknowledgements a
      JOIN scopes s ON s.key = a.scopeKey AND s.findingId = a.findingId AND s.version = a.version
      WHERE a.completedAt IS NULL ORDER BY a.stagedAt, a.operationId`).all()
      .filter((acknowledgement) => matchesControl(acknowledgement, current))
      .map(({ operationId, findingId, version, revision, commandVersion, strategyId, market, symbol, positionIdx }) =>
        ({ scope: { strategyId, market, symbol, positionIdx }, operationId, findingId, version,
          ...(revision !== null && { revision }), ...(commandVersion !== null && { commandVersion }) }));
  }

  function stageAcknowledgement(scope, { operationId, findingId, version, revision, commandVersion }) {
    if (!orderReference.test(operationId ?? '') || !orderReference.test(findingId ?? '') || !integer(version, 1) ||
        revision !== undefined && !integer(revision, 1) || commandVersion !== undefined && !integer(commandVersion)) throw staleFinding();
    return transaction(database, () => {
      guardAcknowledgementControl({ revision, commandVersion });
      const key = scopeKey(scope);
      const existing = database.prepare('SELECT * FROM acknowledgements WHERE operationId = ?').get(operationId);
      if (existing) {
        if (existing.scopeKey !== key || existing.findingId !== findingId || existing.version !== version ||
            (revision !== undefined && existing.revision !== revision) ||
            (commandVersion !== undefined && existing.commandVersion !== commandVersion)) throw staleFinding();
        guardAcknowledgementControl(existing);
        return { operationId, findingId, version, completed: existing.completedAt !== null };
      }
      const row = getScope(scope);
      if (row?.status !== 'manual_hold' || row.findingId !== findingId || row.version !== version) throw staleFinding();
      database.prepare('INSERT INTO acknowledgements VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
        .run(operationId, key, findingId, version, revision ?? null, commandVersion ?? null, now());
      return { operationId, findingId, version, completed: false };
    });
  }

  function retireAmendedOrder(key, scope, outcome) {
    const row = intById.get(key, outcome.decisionId);
    if (!row || (outcome.orderId != null && !orderReference.test(outcome.orderId)) ||
        (outcome.orderLinkId != null && !orderReference.test(outcome.orderLinkId)) ||
        (row.orderId && outcome.orderId && row.orderId !== outcome.orderId) ||
        (row.orderLinkId && outcome.orderLinkId && row.orderLinkId !== outcome.orderLinkId) ||
        (outcome.filledQuantity !== undefined && !amount.test(String(outcome.filledQuantity)))) {
      throw fail('evidenceMismatch', 'Manual terminal order does not match the stored intention');
    }
    const orderId = row.orderId ?? outcome.orderId ?? null;
    if (!orderId) throw fail('evidenceMismatch', 'Manual terminal order has no verified exchange identity');
    const orderLinkId = row.orderLinkId ?? outcome.orderLinkId ?? null;
    guardExchangeOrder(row, orderId, orderLinkId);
    const reported = outcome.filledQuantity === undefined ? null : String(outcome.filledQuantity);
    const filledQuantity = reported !== null && (row.filledQuantity === null || compareBlock58Quantity(reported, row.filledQuantity) > 0)
      ? reported : row.filledQuantity;
    const accepted = row.accepted === 1 || outcome.accepted === true || (filledQuantity !== null && compareBlock58Quantity(filledQuantity, '0') > 0);
    const status = terminalStatuses.includes(row.status) ? row.status : 'cancelled';
    const actual = json(orderTerms(outcome.actual)) ?? row.actual;
    database.prepare(`UPDATE intents SET status = ?, orderId = ?, orderLinkId = ?, filledQuantity = ?, accepted = ?,
      needsReconciliation = 0, actual = ?, updatedAt = ? WHERE decisionId = ?`).run(status, orderId, orderLinkId,
      filledQuantity, Number(accepted), actual, now(), row.decisionId);
    const previous = getScope(scope);
    const state = reduceBlock58(previous.state, { type: 'orderEvidence', intent: decodeIntent(row), accepted });
    saveScope(key, previous, { ...previous, state });
  }

  function completeAcknowledgement(scope, { operationId, findingId, version, revision, commandVersion }, proof) {
    return transaction(database, () => {
      const key = scopeKey(scope);
      const ack = database.prepare('SELECT * FROM acknowledgements WHERE operationId = ?').get(operationId);
      const previous = getScope(scope);
      if (!ack || ack.scopeKey !== key || ack.findingId !== findingId || ack.version !== version ||
          (revision !== undefined && ack.revision !== revision) ||
          (commandVersion !== undefined && ack.commandVersion !== commandVersion)) throw staleFinding();
      guardAcknowledgementControl(ack);
      if (ack.completedAt !== null) return previous;
      if (previous?.status !== 'manual_hold' || previous.findingId !== findingId || previous.version !== version) throw staleFinding();
      if (proof?.confirmed !== true || proof.flat !== true || proof.workingOrders !== 0 || proof.unresolved !== false ||
          proof.complete !== true) {
        throw fail('unclearScope', 'Manual recovery requires a verified flat scope with no open orders or unresolved requests');
      }
      for (const outcome of proof.evidence ?? []) applyEvidence(scope, { ...outcome, position: undefined, coverage: undefined });
      const retired = new Map((proof.retiredDecisionIds ?? []).map((decisionId) => [decisionId, { decisionId }]));
      for (const order of proof.retiredOrders ?? []) retired.set(order.decisionId, order);
      for (const order of retired.values()) retireAmendedOrder(key, scope, order);
      if (getIntents(scope, { pendingOnly: true }).length > 0) {
        throw fail('unclearScope', 'Manual recovery has pending local orders or unresolved requests');
      }
      const settled = getScope(scope);
      let state = reduceBlock58(settled.state, { type: 'closed', cause: 'manual', positionFlat: true });
      if (proof.newBaseline === true) state = reduceBlock58(state, { type: 'recovered', at: now(), newBaseline: true });
      const exchangeAsOfMs = proof.coverage?.complete === true && timestamp(proof.coverage.asOfMs)
        ? Math.max(settled.exchangeAsOfMs ?? 0, proof.coverage.asOfMs) : settled.exchangeAsOfMs;
      database.prepare('UPDATE acknowledgements SET completedAt = ? WHERE operationId = ?').run(now(), operationId);
      return saveScope(key, settled, { ...settled, status: 'reconciling', findingId: null, finding: null,
        reason: 'manualReturned', state, exchangeAsOfMs });
    });
  }

  function project({ limit = scopeLimit } = {}) {
    const presentation = listScopes().map((scope) => {
      const { state, status, version, reason, findingId, finding, market, strategyId, symbol, positionIdx, exchangeAsOfMs } = scope;
      const intents = getIntents(scope, { pendingOnly: true });
      return { strategyId, market, symbol, positionIdx, status, version, ...(reason && { reason }), ...(findingId && { findingId }),
        ...(finding && { finding }), exchangeAsOfMs, lastCandleClose: state.lastCandleClose, candleGap: state.candleGap,
        ...(state.observation?.at && { observationAt: state.observation.at }),
        ...(state.trade && { trade: { side: state.trade.frozen.side, deadline: state.trade.frozen.deadline, stopAt: state.trade.stopAt,
          entryAveragePrice: state.trade.entryAveragePrice, stopPrice: state.trade.stopPrice, takeProfitPrice: state.trade.takeProfitPrice,
          zoneExitAvailable: state.trade.frozen.definition === state.definition && state.observation?.zoneState !== -1 } }),
        orders: intents.slice(0, 8).map(({ decisionId, orderId, orderLinkId, action, status, frozen }) =>
          ({ decisionId, orderId, orderLinkId, action, status, ...(frozen && { deadline: frozen.deadline }) })) };
    });
    const priority = (scope) => Number(Boolean(scope.trade)) * 4 + Number(scope.orders.length > 0) * 2 + Number(scope.status !== 'ready');
    return presentation.sort((left, right) => priority(right) - priority(left)).slice(0, Math.max(0, Math.min(scopeLimit, limit)));
  }

  function exportStatus() {
    const generatedAt = now();
    const recovery = getRecovery();
    const scopes = project();
    const statusDir = join(strategyDir, 'status');
    ensureDirectory(statusDir);
    const symbols = new Map();
    for (const scope of scopes) {
      const marketDir = join(statusDir, scope.market);
      const file = join(marketDir, `${scope.symbol}.json`);
      if (!symbols.has(file)) { ensureDirectory(marketDir); symbols.set(file, []); }
      symbols.get(file).push(scope);
    }
    for (const [file, groupedScopes] of symbols) atomicJson(file, { generatedAt, recoveryId: recovery?.id ?? null, scopes: groupedScopes });
    atomicJson(join(statusDir, 'recovery.json'), { generatedAt, recovery, scopes });
    return { generatedAt, recovery, scopes };
  }

  let closed = false;
  function close() {
    if (closed) return;
    database.close();
    closed = true;
  }
  return { storeId, getRecovery, getScope, listScopes, getIntents, beginRecovery, completeRecovery, setScopeStatus,
    applyEvents, stageIntent, applyEvidence, applyReconciliation, stageAcknowledgement, pendingAcknowledgements, completeAcknowledgement, project, exportStatus, close };
}
