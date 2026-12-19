import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const units = (value) => {
  if (typeof value !== 'string' || !/^\d{1,24}(?:\.\d{1,18})?$/.test(value)) throw new Error('Invalid execution decimal');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
};
const priceTolerance = 10n ** 10n; // One 1e-8 price unit at the internal 18-decimal scale.
const positive = (value) => typeof value === 'string' && units(value) > 0n;
const sameScope = (a, b) => a.symbol === b.symbol && a.positionIdx === b.positionIdx;
const week = 7 * 86_400_000;
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function fillEvidence(row, order, from, to) {
  const at = Number(row.execTime);
  if (!validId(row.execId) || !positive(row.execQty) || !positive(row.execPrice) || row.execType !== 'Trade' ||
      !Number.isSafeInteger(at) || at < from || at > to || at > order.updatedAt ||
      row.orderId !== order.orderId || row.orderLinkId !== order.orderLinkId || row.side !== order.side) return;
  return [row.execId, order.decisionId, row.execQty, row.execPrice, at];
}

function confirmsOrder(fills, order) {
  let total = 0n, value = 0n;
  for (const [, decisionId, qty, price] of fills.values()) {
    if (decisionId !== order.decisionId) continue;
    total += units(qty);
    value += units(qty) * units(price);
  }
  if (!positive(order.price) || total !== units(order.filled)) return false;
  // Allow for a truncated order average while comparing exact execution amounts.
  const difference = value - total * units(order.price);
  return (difference < 0n ? -difference : difference) < total * priceTolerance;
}
const owner = (st) => !process.getuid || st.uid === process.getuid();
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const safeFile = (path) => {
  const st = stat(path);
  if (st && (!st.isFile() || !owner(st) || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600))
    throw new Error('Unsafe scale-in state file');
  return Boolean(st);
};

// The exchange average changes with each increase and stays fixed on a partial exit.
function matchesAverage(orders, average) {
  if (!positive(average)) return false;
  let amount = 0n, basis = 0n;
  for (const order of orders) {
    const qty = units(order.filled);
    if (order.action === 'reduce') {
      if (qty >= amount) return false;
      basis = basis * (amount - qty) / amount;
      amount -= qty;
    } else {
      if (!positive(order.price)) return false;
      amount += qty;
      basis += qty * units(order.price);
    }
  }
  const difference = basis - units(average) * amount;
  return (difference < 0n ? -difference : difference) < amount * priceTolerance;
}

function openDatabase(directory, identity) {
  if (!stat(directory)) mkdirSync(directory, { mode: 0o700 });
  const dir = stat(directory);
  if (!dir?.isDirectory() || !owner(dir) || (dir.mode & 0o7777) !== 0o700) throw new Error('Unsafe scale-in directory');
  const path = join(directory, 'state.sqlite');
  const exists = safeFile(path);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (safeFile(path + suffix) && !exists) throw new Error('Missing scale-in database');
  }
  if (!exists) closeSync(openSync(path, 'wx', 0o600));
  const db = new DatabaseSync(path, { allowExtension: false, timeout: 1000 });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
    if (!exists) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE binding (identity TEXT PRIMARY KEY) STRICT;
        CREATE TABLE trades (
          tradeId TEXT PRIMARY KEY, symbol TEXT NOT NULL, positionIdx INTEGER NOT NULL, side TEXT NOT NULL,
          revision INTEGER NOT NULL, preparedAt INTEGER NOT NULL, openedAtMs INTEGER, firstEntryPrice TEXT,
          entryPriceDeltaPct REAL, entrySetup TEXT, adds INTEGER NOT NULL DEFAULT 0, lastFillAtMs INTEGER,
          size TEXT, averagePrice TEXT, status TEXT NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX current_trade ON trades(symbol, positionIdx) WHERE status != 'closed';
        CREATE TABLE orders (
          decisionId TEXT PRIMARY KEY, tradeId TEXT NOT NULL REFERENCES trades(tradeId), orderLinkId TEXT NOT NULL UNIQUE,
          orderId TEXT, action TEXT NOT NULL, side TEXT NOT NULL, filled TEXT NOT NULL, updatedAt INTEGER,
          price TEXT, terminal INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX trade_orders ON orders(tradeId);
        CREATE TABLE executions (
          execId TEXT PRIMARY KEY, decisionId TEXT NOT NULL REFERENCES orders(decisionId), qty TEXT NOT NULL,
          price TEXT NOT NULL, at INTEGER NOT NULL
        ) STRICT;
        PRAGMA user_version = 1;`);
      db.prepare('INSERT INTO binding VALUES (?)').run(identity);
      db.exec('COMMIT');
    }
    if (db.prepare('PRAGMA user_version').get().user_version !== 1 ||
        db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
        db.prepare('SELECT identity FROM binding').get()?.identity !== identity) throw new Error('Invalid scale-in database binding');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// The broker ledger is the write-ahead intent log. Commit each cumulative observation
// here BEFORE retiring the intent there. Replaying a crash between commits is a no-op.
export function createScaleInState({ stateDirectory, accountFingerprint, environment, agentId }) {
  const directory = join(stateDirectory, 'scale-in');
  const identity = createHash('sha256').update(JSON.stringify([environment, accountFingerprint, agentId])).digest('hex');
  let db, previousSummary;
  function enable() { db ??= openDatabase(directory, identity); }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const byTrade = (id) => db.prepare('SELECT * FROM trades WHERE tradeId=?').get(id);
  const ordersFor = (id) => db.prepare('SELECT * FROM orders WHERE tradeId=? ORDER BY rowid').all(id);
  function saveFills(fills) {
    const read = db.prepare('SELECT * FROM executions WHERE execId=?');
    const insert = db.prepare('INSERT INTO executions VALUES (?,?,?,?,?)');
    for (const fill of fills.values()) {
      const previous = read.get(fill[0]);
      if (previous && Object.values(previous).some((value, i) => value !== fill[i])) throw new Error('Conflicting execution');
      if (!previous) insert.run(...fill);
    }
  }

  async function observe(record, outcome, api) {
    const { scaleInTradeId: id, body, decisionId, preparedAt, revision, orderLinkId } = record;
    if (!id || record.kind !== 'create' || !positive(outcome.filledQuantity)) return;
    enable();
    // A terminal cancellation may have happened long after the last partial fill.
    // Use the venue's execution clock if the complete order is already visible.
    const exact = new Map();
    if (outcome.terminal && api.getOrderExecutions && outcome.updatedAt) {
      const order = { decisionId, side: body.side, orderLinkId, orderId: outcome.orderId,
        updatedAt: outcome.updatedAt, filled: outcome.filledQuantity, price: outcome.averageFillPrice };
      try {
        const rows = await api.getOrderExecutions({ symbol: body.symbol, orderId: outcome.orderId, orderLinkId });
        for (const row of rows) {
          const fill = fillEvidence(row, order, preparedAt, outcome.updatedAt);
          if (!fill || row.symbol !== body.symbol || exact.has(row.execId)) throw new Error('Unconfirmed execution');
          exact.set(row.execId, fill);
        }
        if (!confirmsOrder(exact, order)) exact.clear();
      } catch { exact.clear(); } // Fall back to the later order timestamp. Recheck history before increasing.
    }
    transaction(() => {
      const action = id === decisionId ? 'open' : body.reduceOnly ? 'reduce' : 'increase';
      const previous = db.prepare('SELECT * FROM orders WHERE decisionId=?').get(decisionId);
      if (previous && (previous.tradeId !== id || previous.orderId !== outcome.orderId ||
          units(previous.filled) > units(outcome.filledQuantity) || (previous.terminal &&
          units(previous.filled) !== units(outcome.filledQuantity)))) throw new Error('Conflicting scale-in outcome');
      const changed = !previous || units(previous.filled) !== units(outcome.filledQuantity);
      if (!changed && (previous.terminal || !outcome.terminal)) return;
      if (!previous && action === 'open') {
        db.prepare("UPDATE trades SET status='closed' WHERE symbol=? AND positionIdx=? AND status!='closed'")
          .run(body.symbol, body.positionIdx);
        db.prepare(`INSERT INTO trades (tradeId,symbol,positionIdx,side,revision,preparedAt,entryPriceDeltaPct,entrySetup,status)
          VALUES (?,?,?,?,?,?,?,?,'pending')`).run(id, body.symbol, body.positionIdx, body.side, revision, preparedAt,
            record.entryPriceDeltaPct ?? null, record.entrySetup ?? null);
      }
      const trade = byTrade(id);
      if (!trade || !sameScope(trade, body) || (body.reduceOnly ? body.side === trade.side : body.side !== trade.side))
        throw new Error('Mismatched scale-in order');
      const at = exact.size ? Math.max(...[...exact.values()].map((f) => f[4])) :
        Number.isSafeInteger(outcome.updatedAt) && outcome.updatedAt >= preparedAt ? outcome.updatedAt : null;
      db.prepare(`INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(decisionId) DO UPDATE SET filled=excluded.filled, updatedAt=excluded.updatedAt,
          price=excluded.price, terminal=excluded.terminal`).run(decisionId, id, orderLinkId, outcome.orderId,
            action, body.side, outcome.filledQuantity, changed || exact.size ? at : previous.updatedAt,
            outcome.averageFillPrice ?? previous?.price ?? null, Number(outcome.terminal));
      saveFills(exact);
      const orders = ordersFor(id);
      const first = orders.find((o) => o.action === 'open');
      const entries = orders.filter((o) => o.action !== 'reduce');
      const last = entries.every((o) => o.updatedAt) ? Math.max(...entries.map((o) => o.updatedAt)) : null;
      db.prepare('UPDATE trades SET firstEntryPrice=?, adds=?, lastFillAtMs=? WHERE tradeId=?')
        .run(first.price, entries.length - 1, last, id);
    });
  }

  async function project(positions, orders, pending, nowMs, api) {
    if (!db && !stat(directory)) return;
    enable();
    const active = db.prepare("SELECT * FROM trades WHERE status!='closed' ORDER BY symbol,positionIdx").all();
    const summary = [];
    let entriesBlocked = false;
    for (const trade of active) {
      const pos = positions.find((row) => sameScope(row, trade));
      const working = pending.some((r) => r.scaleInTradeId === trade.tradeId);
      const history = ordersFor(trade.tradeId);
      const initial = history.find((o) => o.action === 'open');
      const expected = history.reduce((n, o) => n + (o.action === 'reduce' ? -1n : 1n) * units(o.filled), 0n);
      const sameTrade = pos && pos.side === trade.side && Number.isSafeInteger(pos.openedAtMs) &&
        (trade.openedAtMs === null ? pos.openedAtMs >= trade.preparedAt && pos.openedAtMs <= initial.updatedAt :
          trade.openedAtMs === pos.openedAtMs);
      const matches = sameTrade && units(pos.size) === expected && matchesAverage(history, pos.entryPrice) && positive(trade.firstEntryPrice) &&
        trade.lastFillAtMs >= pos.openedAtMs && trade.lastFillAtMs <= nowMs;
      // A terminal order can arrive before the corresponding position tick. Keep
      // its proof until flat is confirmed, and never understate reserved exposure.
      let status = !pos && !working && expected === 0n ? 'closed' : matches ? 'ready' : 'mismatch';
      if ((!pos || units(pos.size) < expected) && expected > 0n) {
        const missing = expected - (pos ? units(pos.size) : 0n);
        const manual = !working && ((trade.status === 'manual' && pos?.size === trade.size && sameTrade) ||
          await confirmHistory(trade, api, nowMs, missing).catch(() => false));
        if (manual) status = pos ? 'manual' : 'closed';
        else entriesBlocked = true;
      }
      const opened = sameTrade ? pos.openedAtMs : trade.openedAtMs;
      const average = pos?.entryPrice ?? null, size = pos?.size ?? '0';
      if (trade.status !== status || trade.openedAtMs !== opened || trade.averagePrice !== average || trade.size !== size)
        db.prepare('UPDATE trades SET status=?, openedAtMs=?, averagePrice=?, size=? WHERE tradeId=?')
          .run(status, opened, average, size, trade.tradeId);
      if (sameTrade && positive(trade.firstEntryPrice)) {
        const { tradeId, revision, adds, lastFillAtMs, firstEntryPrice, entryPriceDeltaPct, entrySetup } = trade;
        pos.scaleIn = { tradeId, revision, adds, lastFillAtMs, firstEntryPrice, ...(!matches && { mismatch: true }), ...(!matches || working ? { blocked: true } : {}) };
        if (entryPriceDeltaPct !== null) pos.entryPriceDeltaPct = entryPriceDeltaPct;
        if (entrySetup !== null) pos.entrySetup = entrySetup;
      }
      if (status !== 'closed') summary.push({ ...trade, status, openedAtMs: opened, averagePrice: average, size,
        working, reserved: orders.filter((row) => sameScope(row, trade) && !row.reduceOnly).map((row) => row.remainingNotionalUsdt) });
    }
    const text = JSON.stringify({ positions: summary }, null, 2) + '\n';
    if (previousSummary === text) return entriesBlocked;
    const tmp = join(directory, '.' + randomUUID() + '.tmp');
    try {
      writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
      renameSync(tmp, join(directory, 'status.json'));
      previousSummary = text;
    } catch { /* The human-readable view is disposable. It cannot gate protective exits. */ }
    finally { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } }
    return entriesBlocked;
  }

  // Rebuild the exact set from the exchange, including reductions. A matching net
  // position alone cannot distinguish a manual close and buyback from an owned trade.
  async function verify(position, api, nowMs) {
    const trade = byTrade(position.scaleIn.tradeId);
    if (!trade || trade.status !== 'ready' || trade.openedAtMs !== position.openedAtMs ||
        nowMs < trade.preparedAt) return false;
    return confirmHistory(trade, api, nowMs, 0n);
  }

  async function confirmHistory(trade, api, nowMs, missing) {
    const orders = ordersFor(trade.tradeId);
    const fills = new Map(), reductions = new Map();
    for (let from = trade.preparedAt; from <= nowMs; from += week + 1) {
      const to = Math.min(nowMs, from + week);
      const rows = await api.getExecutions({ symbol: trade.symbol, startTime: from, endTime: to });
      for (const row of rows) {
        if (row.execType === 'Funding' || row.execType === 'Settle') continue;
        if (row.positionIdx !== trade.positionIdx && [1, 2].includes(row.positionIdx) && [1, 2].includes(trade.positionIdx)) continue;
        if (row.symbol !== trade.symbol || row.execType !== 'Trade' || !validId(row.execId)) return false;
        const order = orders.find((o) => o.orderId === row.orderId);
        if (!order) {
          // A verified external reduction releases exposure, never permission to add.
          const at = Number(row.execTime);
          if (!missing || fills.has(row.execId) || row.side !== (trade.side === 'Buy' ? 'Sell' : 'Buy') ||
              !Number.isSafeInteger(at) || at < from || at > to || !positive(row.execQty) ||
              units(row.closedSize) !== units(row.execQty) || reductions.has(row.execId)) return false;
          reductions.set(row.execId, units(row.execQty));
          continue;
        }
        const fill = fillEvidence(row, order, from, to);
        if (!order.terminal || !fill || reductions.has(row.execId)) return false;
        if (fills.has(row.execId) && JSON.stringify(fills.get(row.execId)) !== JSON.stringify(fill)) return false;
        fills.set(row.execId, fill);
      }
    }
    if ([...reductions.values()].reduce((sum, qty) => sum + qty, 0n) !== missing ||
        orders.some((o) => !confirmsOrder(fills, o))) return false;
    return transaction(() => {
      saveFills(fills);
      const count = db.prepare('SELECT count(*) AS n FROM executions JOIN orders USING(decisionId) WHERE tradeId=?').get(trade.tradeId).n;
      return count === fills.size;
    });
  }
  return { enable, observe, project, verify, close() { db?.close(); db = undefined; } };
}
