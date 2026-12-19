import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { join, resolve } from 'node:path';

const NAME = 'bybit-broker-ledger.json';
const VERSION = 1;
const MAX_RECORDS = 16_384;
const MAX_BYTES = 16 * 1024 * 1024;
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const digest = /^[a-f0-9]{64}$/;
const symbolPattern = /^[A-Z0-9]{1,32}USDT$/;
const orderIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const ackOrderIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const orderLinkIdPattern = /^[A-Za-z0-9_-]{1,36}$/;
const referencePattern = /^[A-Za-z0-9_.:-]{1,240}$/;
const decimal = /^\d{1,40}(?:\.\d{1,40})?$/;
const recordKeys = ['kind', 'ref', 'symbol', 'orderLinkId', 'orderId', 'decisionId', 'operationId', 'body', 'preparedAt', 'priorPosition',
  'entrySetup', 'entryPriceDeltaPct', 'revision', 'entryNotionalUsdt', 'strategyTracked', 'scaleInTradeId'];
const eventFields = ['decisionId', 'symbol', 'orderId', 'orderLinkId', 'status', 'filledQuantity', 'revision'];
const eventStatuses = ['accepted', 'partial', 'filled', 'cancelled', 'rejected'];
const receiptKeys = ['status', 'orderId', 'filledQuantity', 'averageFillPrice', 'updatedAt', 'accepted', 'external',
  'decisionId', 'symbol', 'positionIdx', 'observedAt'];
const positionKeys = ['symbol', 'positionIdx', 'side', 'size'];
const positionFields = [...positionKeys, 'seq', 'openedAtMs', 'openedAfterMs', 'openedBeforeMs', 'entrySetup', 'entryPriceDeltaPct'];
const entrySetups = new Set(['continuation', 'reversal']);
export const isEntryPriceDeltaPct = (value) => Number.isFinite(value) && value !== 0 && Math.abs(value) <= 1_000_000;
const bodyKeys = [
  'category', 'symbol', 'orderLinkId', 'orderId', 'side', 'orderType', 'qty', 'price',
  'timeInForce', 'positionIdx', 'reduceOnly', 'closeOnTrigger',
];
const heldDirectories = new Set();

class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrokerLedgerError';
    this.code = code;
  }
}

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function hasKeys(value, allowed, exact = false) {
  if (!value || typeof value !== 'object' ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false;
  const keys = Reflect.ownKeys(value);
  return (!exact || keys.length === allowed.length) && keys.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return allowed.includes(key) && descriptor.enumerable && Object.hasOwn(descriptor, 'value');
  });
}

function normalizePosition(value, symbol, positionIdx, { allowEntryMetadata = true } = {}) {
  if (!hasKeys(value, positionFields) || !positionKeys.every((key) => Object.hasOwn(value, key))) throw corrupt();
  // Keep the original format readable so existing orders can still be reconciled after upgrade.
  const legacy = Object.hasOwn(value, 'seq');
  const withTime = Object.hasOwn(value, 'openedAtMs');
  const withSetup = Object.hasOwn(value, 'entrySetup');
  const withDelta = Object.hasOwn(value, 'entryPriceDeltaPct');
  const { openedAfterMs, openedBeforeMs } = value;
  if (!matches(value.symbol, symbolPattern) || value.symbol !== symbol ||
      ![0, 1, 2].includes(value.positionIdx) || value.positionIdx !== positionIdx ||
      !['Buy', 'Sell'].includes(value.side) || (positionIdx === 1 && value.side !== 'Buy') ||
      (positionIdx === 2 && value.side !== 'Sell') || !matches(value.size, decimal) || !/[1-9]/.test(value.size) ||
      (legacy && (!matches(value.seq, /^(0|[1-9]\d{0,18})$/) || openedAfterMs !== undefined || openedBeforeMs !== undefined)) ||
      (!legacy && (withTime || !Number.isSafeInteger(openedAfterMs) || openedAfterMs < 1_000_000_000_000 ||
        !Number.isSafeInteger(openedBeforeMs) || openedBeforeMs < openedAfterMs)) ||
      (withTime && (!Number.isSafeInteger(value.openedAtMs) || value.openedAtMs < 1_000_000_000_000)) ||
      (withSetup && (!allowEntryMetadata || !entrySetups.has(value.entrySetup))) ||
      (withDelta && (!allowEntryMetadata || !isEntryPriceDeltaPct(value.entryPriceDeltaPct) || (legacy && !withTime)))) throw corrupt();
  return { symbol, positionIdx, side: value.side, size: value.size,
    ...(legacy ? { seq: value.seq } : { openedAfterMs, openedBeforeMs }),
    ...(withTime && { openedAtMs: value.openedAtMs }), ...(withSetup && { entrySetup: value.entrySetup }),
    ...(withDelta && { entryPriceDeltaPct: value.entryPriceDeltaPct }) };
}

function normalizeRecord(input) {
  const invalid = () => new LedgerError('invalidRecord', 'Invalid broker ledger record');
  if (!hasKeys(input, recordKeys)) throw invalid();
  const { kind, ref, symbol, orderLinkId, orderId, decisionId, operationId, body, preparedAt, priorPosition,
    entrySetup, entryPriceDeltaPct, revision, entryNotionalUsdt, strategyTracked } = input;
  if (!['create', 'cancel'].includes(kind) || !matches(ref, referencePattern) || !matches(symbol, symbolPattern) ||
      (orderLinkId !== undefined && !matches(orderLinkId, orderLinkIdPattern)) ||
      (orderId !== undefined && !matches(orderId, orderIdPattern)) ||
      (decisionId !== undefined && !matches(decisionId, referencePattern)) ||
      (operationId !== undefined && !matches(operationId, referencePattern)) ||
      (kind === 'create' ? !orderLinkId : !orderLinkId && !orderId)) throw invalid();

  const normalized = { kind, ref, symbol };
  for (const [key, value] of Object.entries({ orderLinkId, orderId, decisionId, operationId })) {
    if (value !== undefined) normalized[key] = value;
  }
  if (body !== undefined) {
    if (!hasKeys(body, bodyKeys)) throw invalid();
    const checks = {
      category: (v) => v === 'linear',
      symbol: (v) => v === symbol,
      orderLinkId: (v) => v === orderLinkId,
      orderId: (v) => v === orderId,
      side: (v) => v === 'Buy' || v === 'Sell',
      orderType: (v) => v === 'Market' || v === 'Limit',
      qty: (v) => matches(v, decimal),
      price: (v) => matches(v, decimal),
      timeInForce: (v) => ['GTC', 'IOC', 'FOK', 'PostOnly'].includes(v),
      positionIdx: (v) => [0, 1, 2].includes(v),
      reduceOnly: (v) => typeof v === 'boolean',
      closeOnTrigger: (v) => typeof v === 'boolean',
    };
    normalized.body = {};
    for (const key of bodyKeys) {
      if (!Object.hasOwn(body, key) || body[key] === undefined) continue;
      if (!checks[key](body[key])) throw invalid();
      normalized.body[key] = body[key];
    }
  }
  if (preparedAt !== undefined) {
    if (kind !== 'create' || !Number.isSafeInteger(preparedAt) || preparedAt <= 0 || ![0, 1, 2].includes(body?.positionIdx)) throw invalid();
    normalized.preparedAt = preparedAt;
  }
  if (priorPosition !== undefined) {
    if (!normalized.preparedAt || body.reduceOnly !== true) throw invalid();
    normalized.priorPosition = normalizePosition(priorPosition, symbol, body.positionIdx);
    if (normalized.priorPosition.openedAtMs > normalized.preparedAt) throw invalid();
  }
  if (entrySetup !== undefined) {
    if (!normalized.preparedAt || normalized.body.reduceOnly !== false || !entrySetups.has(entrySetup)) throw invalid();
    normalized.entrySetup = entrySetup;
  }
  if (entryPriceDeltaPct !== undefined) {
    if (!normalized.preparedAt || normalized.body.reduceOnly !== false || !isEntryPriceDeltaPct(entryPriceDeltaPct)) throw invalid();
    normalized.entryPriceDeltaPct = entryPriceDeltaPct;
  }
  if (revision !== undefined) {
    if (!Number.isSafeInteger(revision) || revision < 1) throw invalid();
    normalized.revision = revision;
  }
  if (entryNotionalUsdt !== undefined) {
    if (kind !== 'create' || normalized.body?.reduceOnly !== false || !matches(entryNotionalUsdt, decimal) ||
        !/[1-9]/.test(entryNotionalUsdt)) throw invalid();
    normalized.entryNotionalUsdt = entryNotionalUsdt;
  }
  if (strategyTracked !== undefined) {
    if (kind !== 'cancel' || strategyTracked !== true) throw invalid();
    normalized.strategyTracked = true;
  }
  if (input.scaleInTradeId !== undefined) {
    if (kind !== 'create' || !normalized.preparedAt || !decisionId || !revision ||
        !matches(input.scaleInTradeId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)) throw invalid();
    normalized.scaleInTradeId = input.scaleInTradeId;
  }
  return normalized;
}

function normalizeEvent(event) {
  if (!hasKeys(event, eventFields) || !matches(event.decisionId, referencePattern) || !matches(event.symbol, symbolPattern) ||
      !matches(event.orderId, ackOrderIdPattern) || !matches(event.orderLinkId, orderLinkIdPattern) ||
      !eventStatuses.includes(event.status) || !matches(event.filledQuantity, decimal) ||
      (event.revision !== undefined && (!Number.isSafeInteger(event.revision) || event.revision < 1))) throw corrupt();
  return { ...event };
}

function normalizeReceipt(receipt) {
  if (!hasKeys(receipt, receiptKeys) || !['filled', 'cancelled', 'rejected', 'not_dispatched'].includes(receipt.status) ||
      !matches(receipt.filledQuantity, decimal) ||
      (receipt.orderId !== undefined && !matches(receipt.orderId, ackOrderIdPattern)) ||
      (receipt.averageFillPrice !== undefined && !matches(receipt.averageFillPrice, decimal)) ||
      (receipt.updatedAt !== undefined && (!Number.isSafeInteger(receipt.updatedAt) || receipt.updatedAt <= 0)) ||
      (receipt.accepted !== undefined && typeof receipt.accepted !== 'boolean') ||
      (receipt.decisionId !== undefined && (!matches(receipt.decisionId, referencePattern) || !matches(receipt.symbol, symbolPattern) ||
        ![0, 1, 2].includes(receipt.positionIdx) || !Number.isSafeInteger(receipt.observedAt) || receipt.observedAt < 1)) ||
      (receipt.external !== undefined && receipt.external !== true)) throw corrupt();
  return { ...receipt };
}

const eventDecision = (record) => record.kind === 'create' ? record.decisionId : record.operationId;

const fingerprint = (record) => hash(JSON.stringify(record));
const identityMismatch = () => new LedgerError('identityMismatch', 'Broker ledger identity does not match');
const corrupt = () => new LedgerError('corrupt', 'Invalid or corrupt broker ledger');
const unsafe = () => new LedgerError('unsafePath', 'Unsafe broker ledger path or file permissions');
const uncertain = () => new LedgerError('durabilityUncertain', 'Broker ledger durability is uncertain. Reopen before continuing');
const full = () => new LedgerError('capacity', 'Broker ledger capacity reached. Existing references were not removed');

function owned(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

const directoryKey = (stat) => `${stat.dev}:${stat.ino}`;

function decode(text, expectedIdentity) {
  try {
    const envelope = JSON.parse(text);
    if (!hasKeys(envelope, ['data', 'checksum'], true) || !matches(envelope.checksum, digest)) throw corrupt();
    const { data } = envelope;
    if (!hasKeys(data, ['version', 'identity', 'entries'], true) || data.version !== VERSION ||
        !matches(data.identity, digest) || !Array.isArray(data.entries) || data.entries.length > MAX_RECORDS ||
        hash(JSON.stringify(data)) !== envelope.checksum) throw corrupt();
    if (data.identity !== expectedIdentity) throw identityMismatch();
    const entries = new Map();
    for (const stored of data.entries) {
      const { orderEvent, eventDelivered, strategyReceipt, ...entry } = stored;
      const event = orderEvent === undefined ? undefined : normalizeEvent(orderEvent);
      if ((!event && eventDelivered !== undefined) || (event && typeof eventDelivered !== 'boolean') ||
          (eventDelivered && !entry.record)) throw corrupt();
      const withAck = hasKeys(entry, ['ref', 'fingerprint', 'record', 'ackOrderId'], true);
      const active = withAck || hasKeys(entry, ['ref', 'fingerprint', 'record'], true);
      const disputed = hasKeys(entry, ['ref', 'fingerprint', 'scope', 'position', 'disputed'], true) &&
        entry.disputed === true && entry.position === null;
      const withPosition = disputed || hasKeys(entry, ['ref', 'fingerprint', 'scope', 'position'], true);
      if ((!active && !withPosition && !hasKeys(entry, ['ref', 'fingerprint'], true)) ||
          !matches(entry.ref, referencePattern) || !matches(entry.fingerprint, digest) || entries.has(entry.ref)) throw corrupt();
      if (active) {
        const record = normalizeRecord(entry.record);
        if (record.ref !== entry.ref || fingerprint(record) !== entry.fingerprint) throw corrupt();
        if (withAck && (record.kind !== 'create' || !matches(entry.ackOrderId, ackOrderIdPattern) ||
            (record.orderId !== undefined && record.orderId !== entry.ackOrderId))) throw corrupt();
        if (event && (event.decisionId !== eventDecision(record) || event.symbol !== record.symbol ||
            event.orderLinkId !== record.orderLinkId || event.orderId !== (entry.ackOrderId ?? record.orderId) ||
            event.revision !== record.revision)) throw corrupt();
        entries.set(entry.ref, {
          ref: entry.ref, fingerprint: entry.fingerprint, record,
          ...(withAck && { ackOrderId: entry.ackOrderId }),
        });
      } else if (withPosition) {
        const { scope } = entry;
        if (!hasKeys(scope, ['symbol', 'positionIdx'], true) || !matches(scope.symbol, symbolPattern) ||
            ![0, 1, 2].includes(scope.positionIdx)) throw corrupt();
        entries.set(entry.ref, { ref: entry.ref, fingerprint: entry.fingerprint, scope,
          position: entry.position === null ? null : normalizePosition(entry.position, scope.symbol, scope.positionIdx),
          ...(disputed && { disputed: true }) });
      } else {
        entries.set(entry.ref, { ref: entry.ref, fingerprint: entry.fingerprint });
      }
      if (event) Object.assign(entries.get(entry.ref), { orderEvent: event, eventDelivered });
      if (strategyReceipt !== undefined) {
        if (active) throw corrupt();
        entries.get(entry.ref).strategyReceipt = normalizeReceipt(strategyReceipt);
      }
    }
    return entries;
  } catch (error) {
    if (error instanceof LedgerError && error.code === 'identityMismatch') throw error;
    throw corrupt();
  }
}

async function readJournal(path, identity) {
  let file;
  try {
    // NOFOLLOW rejects links. NONBLOCK prevents stalling on a substituted FIFO.
    file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw unsafe();
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) throw unsafe();
    if (stat.size > MAX_BYTES) throw corrupt();
    return decode(await file.readFile({ encoding: 'utf8' }), identity);
  } finally { await file.close(); }
}

async function openDirectory(directory) {
  let handle;
  try {
    handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isDirectory() || !owned(stat) || (stat.mode & 0o022)) throw unsafe();
    return { handle, key: directoryKey(stat) };
  } catch {
    await handle?.close().catch(() => {});
    throw unsafe();
  }
}

async function writeJournal(directory, path, key, identity, entries) {
  const data = { version: VERSION, identity, entries: [...entries.values()] };
  const encoded = JSON.stringify({ data, checksum: hash(JSON.stringify(data)) }) + '\n';
  if (Buffer.byteLength(encoded) > MAX_BYTES) throw full();
  const temp = join(directory, `.${NAME}.${randomUUID()}.tmp`);
  let dir, created = false, renamed = false;
  try {
    const opened = await openDirectory(directory);
    dir = opened.handle;
    if (opened.key !== key) throw unsafe();
    const file = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      await file.chmod(0o600);
      await file.writeFile(encoded, 'utf8');
      await file.sync();
    } finally { await file.close(); }
    if (directoryKey(await fs.lstat(directory)) !== key) throw unsafe();
    await fs.rename(temp, path);
    renamed = true;
    await dir.sync();
    if (directoryKey(await fs.lstat(directory)) !== key) throw uncertain();
  } catch {
    if (renamed) throw uncertain();
    throw new LedgerError('writeFailed', 'Could not write broker ledger');
  } finally {
    await dir?.close().catch(() => {});
    if (created && !renamed) await fs.unlink(temp).catch(() => {});
  }
}

/**
 * Open under the runtime's existing exclusive lock for stateDirectory. A new
 * journal pins a hash of the supplied environment/account/agent identity.
 * An existing journal is only read and checked at open. Never pass secrets.
 *
 * Record: {kind, ref, symbol, orderLinkId?, orderId?, decisionId?, operationId?,
 * body?, preparedAt?, priorPosition?, entrySetup?, entryPriceDeltaPct?, revision?, entryNotionalUsdt?}.
 * Entry setup and signed screener price deviation belong to prepared openings.
 * Create needs its deterministic orderLinkId before dispatch; cancel needs an
 * order ID or link ID. Optional body is a static flat Bybit linear order body:
 * category, symbol and IDs consistent with the record, side, orderType, qty,
 * price, timeInForce, positionIdx, reduceOnly, closeOnTrigger. No arbitrary
 * metadata, credentials, headers, raw exchange response, or request envelope.
 *
 * Await put(record) and dispatch only on true. False is an exact replay,
 * including after completion; changed content for the same ref is an error.
 * Await noteOrderId(ref, id) for a create acknowledgement. It binds the ID
 * once (false on repeat), leaves the staged fingerprint unchanged, and
 * exposes the ID alongside the link ID in pending() for exact reconciliation.
 * Keep disputed/unknown outcomes pending. Await complete(ref) only when that
 * reference must never be dispatched again. Full capacity rejects new refs
 * without deleting either pending records or tombstones.
 */
export async function openBrokerLedger({ stateDirectory, identity }) {
  if (typeof stateDirectory !== 'string' || stateDirectory.length === 0 ||
      typeof identity !== 'string' || identity.trim() !== identity || identity.length === 0 ||
      identity.length > 1024 || /[\u0000-\u001f\u007f]/u.test(identity)) {
    throw new LedgerError('invalidIdentity', 'Invalid broker ledger directory or identity');
  }

  const directory = resolve(stateDirectory);
  const path = join(directory, NAME);
  const { handle, key } = await openDirectory(directory);
  await handle.close();
  if (heldDirectories.has(key)) throw new LedgerError('alreadyOpen', 'Broker ledger is already open for this directory');
  heldDirectories.add(key);
  const identityHash = hash(identity);
  let entries;
  try {
    entries = await readJournal(path, identityHash);
    if (entries === undefined) {
      entries = new Map();
      await writeJournal(directory, path, key, identityHash, entries);
    }
  } catch (error) {
    heldDirectories.delete(key);
    throw error;
  }

  let writes = Promise.resolve();
  let closing, poisoned = false;
  function checkUsable() {
    if (closing) throw new LedgerError('closed', 'Broker ledger is closed');
    if (poisoned) throw uncertain();
  }
  function change(mutator) {
    const next = writes.then(async () => {
      if (poisoned) throw uncertain();
      const changed = mutator();
      if (!changed) return false;
      try {
        await writeJournal(directory, path, key, identityHash, changed);
      } catch (error) {
        if (error.code === 'durabilityUncertain') poisoned = true;
        throw error;
      }
      entries = changed;
      return true;
    });
    writes = next.catch(() => {});
    return next;
  }

  function lastInScope(symbol, positionIdx) {
    checkUsable();
    let found;
    for (const entry of entries.values()) {
      if (entry.scope?.symbol === symbol && entry.scope.positionIdx === positionIdx) found = entry;
    }
    return found;
  }

  return {
    pending() {
      checkUsable();
      return [...entries.values()].flatMap(({ record, ackOrderId, orderEvent }) => record ? [structuredClone({
        ...record, ...(ackOrderId !== undefined && { orderId: ackOrderId }), ...(orderEvent && { orderEvent }),
      })] : []);
    },
    has(ref) {
      checkUsable();
      return entries.has(ref);
    },
    receipt(ref) {
      checkUsable();
      const receipt = entries.get(ref)?.strategyReceipt;
      return receipt && { ...receipt };
    },
    strategyReceipts() {
      checkUsable();
      return [...entries.values()].flatMap(({ strategyReceipt }) => strategyReceipt?.decisionId ? [{ ...strategyReceipt }] : []);
    },
    getPosition(symbol, positionIdx) {
      const position = lastInScope(symbol, positionIdx)?.position;
      return position ? { ...position } : undefined;
    },
    isDisputed: (symbol, positionIdx) => lastInScope(symbol, positionIdx)?.disputed === true,
    async put(input) {
      checkUsable();
      const record = normalizeRecord(input);
      const { ref } = record;
      const signature = fingerprint(record);
      return change(() => {
        const previous = entries.get(ref);
        if (previous) {
          if (previous.fingerprint !== signature) {
            throw new LedgerError('referenceConflict', 'Broker ledger reference already exists with different content');
          }
          return undefined;
        }
        if (entries.size >= MAX_RECORDS) throw full();
        return new Map(entries).set(ref, { ref, fingerprint: signature, record });
      });
    },
    async noteOrderId(ref, exchangeOrderId) {
      checkUsable();
      if (!matches(exchangeOrderId, ackOrderIdPattern)) {
        throw new LedgerError('invalidOrderId', 'Invalid broker ledger exchange order ID');
      }
      return change(() => {
        const previous = entries.get(ref);
        if (!previous) throw new LedgerError('unknownReference', 'Unknown broker ledger reference');
        if (previous.record?.kind !== 'create') {
          throw new LedgerError('invalidOrderReference', 'Broker ledger order ID needs a pending create reference');
        }
        const knownOrderId = previous.ackOrderId ?? previous.record.orderId;
        if (knownOrderId !== undefined) {
          if (knownOrderId !== exchangeOrderId) {
            throw new LedgerError('orderIdConflict', 'Broker ledger reference already has a different order ID');
          }
          return undefined;
        }
        return new Map(entries).set(ref, { ...previous, ackOrderId: exchangeOrderId });
      });
    },
    async noteOrderEvent(ref, { status, filledQuantity }) {
      checkUsable();
      return change(() => {
        const previous = entries.get(ref);
        const { record, ackOrderId, orderEvent } = previous ?? {};
        if (!record) throw corrupt();
        const { symbol, orderLinkId, revision } = record;
        const event = normalizeEvent({ decisionId: eventDecision(record), symbol, orderId: ackOrderId ?? record.orderId, orderLinkId,
          status, filledQuantity, ...(revision !== undefined && { revision }) });
        if (orderEvent?.status === status && orderEvent.filledQuantity === filledQuantity) return undefined;
        return new Map(entries).set(ref, { ...previous, orderEvent: event, eventDelivered: false });
      });
    },
    orderEvents() {
      checkUsable();
      return [...entries.values()].filter((entry) => entry.orderEvent && !entry.eventDelivered)
        .map(({ ref, orderEvent }) => ({ ref, event: { ...orderEvent } }));
    },
    async acknowledgeOrderEvent(ref, event) {
      checkUsable();
      return change(() => {
        const previous = entries.get(ref);
        if (!previous?.orderEvent || previous.eventDelivered ||
            previous.orderEvent.status !== event.status || previous.orderEvent.filledQuantity !== event.filledQuantity) return undefined;
        if (previous.record) return new Map(entries).set(ref, { ...previous, eventDelivered: true });
        const { orderEvent, eventDelivered, ...completed } = previous;
        return new Map(entries).set(ref, completed);
      });
    },
    async complete(ref, position, disputed = false, strategyReceipt) {
      checkUsable();
      const receipt = strategyReceipt === undefined ? undefined : normalizeReceipt(strategyReceipt);
      return change(() => {
        const previous = entries.get(ref);
        if (!previous) throw new LedgerError('unknownReference', 'Unknown broker ledger reference');
        if (!previous.record) return undefined;
        if (disputed && position !== null) throw corrupt();
        const completed = { ref, fingerprint: previous.fingerprint,
          ...(previous.orderEvent && !previous.eventDelivered && { orderEvent: previous.orderEvent, eventDelivered: false }),
          ...(receipt && { strategyReceipt: receipt }) };
        if (position === undefined) return new Map(entries).set(ref, completed);
        const { kind, symbol, preparedAt, body, priorPosition } = previous.record;
        if (kind !== 'create' || !preparedAt || ![0, 1, 2].includes(body?.positionIdx)) throw corrupt();
        const scope = { symbol, positionIdx: body.positionIdx };
        const normalized = position === null ? null : normalizePosition(position, symbol, body.positionIdx, { allowEntryMetadata: false });
        if (normalized?.openedAfterMs !== undefined) {
          if (body.reduceOnly || normalized.openedAfterMs !== preparedAt) throw corrupt();
        } else if (normalized && (body.reduceOnly ? normalized.openedAtMs !== priorPosition?.openedAtMs : normalized.openedAtMs < preparedAt)) {
          throw corrupt();
        }
        const entry = body.reduceOnly === true ? priorPosition : previous.record;
        if (normalized && entry?.entrySetup !== undefined) normalized.entrySetup = entry.entrySetup;
        if (normalized && entry?.entryPriceDeltaPct !== undefined &&
            (normalized.openedAtMs !== undefined || normalized.openedAfterMs !== undefined)) {
          normalized.entryPriceDeltaPct = entry.entryPriceDeltaPct;
        }
        return new Map(entries).set(ref, { ...completed, scope, position: normalized,
          ...(disputed && { disputed: true }) });
      });
    },
    close() {
      closing ??= writes.then(() => { heldDirectories.delete(key); });
      return closing;
    },
  };
}
