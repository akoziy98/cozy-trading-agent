import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const sevenDaysMs = 7 * 86400_000;
const journalRetention = 500;
const maxPages = 1_000;
const symbolPattern = /^[A-Z0-9]{1,40}USDT$/;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const orderRef = /^[A-Za-z0-9_-]{1,128}$/;
const usage = `Usage: node --env-file=PATH export-trade-history.mjs --agent-id UUID --revision N
  --start ISO --end ISO [--through ISO] --out DIR [--symbol SYMBOL ...]
Use explicit time zone offsets or Z. --through defaults to --end. The upper bounds are exclusive.
Output: DIR/trade-review.json. Pass the existing owner profile token as COZY_MCP_TOKEN.`;

class ExportError extends Error {}

function epoch(value, field) {
  const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const match = typeof value === 'string' && iso.exec(value);
  const result = Date.parse(value);
  if (!match || !Number.isSafeInteger(result) || result < 0 ||
      !new Date(`${match[1]}T00:00:00Z`).toISOString().startsWith(match[1])) {
    throw new ExportError(`--${field} requires an ISO timestamp with an explicit time zone offset`);
  }
  return result;
}

function readOptions(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      'agent-id': { type: 'string' }, revision: { type: 'string' }, start: { type: 'string' },
      end: { type: 'string' }, through: { type: 'string' }, out: { type: 'string' },
      symbol: { type: 'string', multiple: true },
    } }));
  } catch {
    throw new ExportError(usage);
  }
  const agentId = values['agent-id'];
  const revision = Number(values.revision);
  const symbols = values.symbol ?? [];
  if (!uuidPattern.test(agentId ?? '') || !/^[1-9]\d*$/.test(values.revision ?? '') || !Number.isSafeInteger(revision) ||
      !values.out || symbols.some((symbol) => !symbolPattern.test(symbol))) {
    throw new ExportError(usage);
  }
  const start = epoch(values.start, 'start');
  const end = epoch(values.end, 'end');
  const through = values.through === undefined ? end : epoch(values.through, 'through');
  if (!(start < end && end <= through)) throw new ExportError('Require --start earlier than --end and --through at or after --end');
  return { agentId, revision, start, end, through, symbols, out: resolve(values.out) };
}

function reviewOrigin(value) {
  try {
    const url = new URL(value);
    const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol === 'https:' || loopback) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) {
      return url.origin;
    }
  } catch { /* Do not include an invalid origin that may contain credentials. */ }
  throw new ExportError('COZY_API_ORIGIN must be an HTTPS origin or an HTTP loopback origin');
}

function makeReader({ agentId }, env, fetchImpl) {
  const token = env.COZY_MCP_TOKEN;
  if (!/^cozy_agent_[A-Za-z0-9_-]{43}$/.test(token ?? '')) {
    throw new ExportError('Load the existing Cozy owner profile token as COZY_MCP_TOKEN');
  }
  const origin = reviewOrigin(env.COZY_API_ORIGIN ?? 'http://localhost:8080');
  return async (route, parameters, { probe = false } = {}) => {
    const target = new URL(`/api/agent/v1/agents/${agentId}/${route}`, origin);
    if (parameters) target.search = new URLSearchParams(parameters).toString();
    let response;
    try {
      response = await fetchImpl(target, {
        method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
    } catch (error) {
      // Avoid exposing request details or upstream error bodies in the CLI.
      if (error?.name === 'TimeoutError') throw new ExportError(`Cozy ${route} request timed out`);
      throw new ExportError(`Cozy ${route} request could not be completed`);
    }
    if (probe && (response.status === 400 || response.status === 422)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ExportError(`Cozy ${route} returned HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new ExportError(`Cozy ${route} did not return valid JSON`);
    }
  };
}

async function readJournal(read, start) {
  let page = await read('journal', { limit: '100' }, { probe: true });
  if (page === null) page = await read('journal');
  const mode = page && Object.hasOwn(page, 'nextCursor') ? 'paged' : 'legacy';
  const events = [];
  const visited = new Set();
  const eventIds = new Set();
  for (;;) {
    if (!Array.isArray(page?.events)) throw new ExportError('Cozy journal response is missing its events');
    for (const event of page.events) {
      if (typeof event?.id !== 'string' || typeof event.occurredAt !== 'string' || !Number.isFinite(Date.parse(event.occurredAt))) {
        throw new ExportError('Cozy journal returned an invalid event');
      }
      if (eventIds.has(event.id)) throw new ExportError('Cozy journal returned a duplicate event');
      eventIds.add(event.id);
      events.push(event);
    }
    const cursor = page.nextCursor;
    if (mode === 'paged' && cursor !== null && (typeof cursor !== 'string' || !cursor || !page.events.length)) {
      throw new ExportError('Cozy journal returned an invalid cursor');
    }
    if (!cursor || events.some((event) => Date.parse(event.occurredAt) < start)) break;
    if (visited.has(cursor) || visited.size >= maxPages) throw new ExportError('Cozy journal repeated a cursor or exceeded the page limit');
    visited.add(cursor);
    page = await read('journal', { limit: '100', cursor });
  }
  events.sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
  const oldest = events[0]?.occurredAt ?? null;
  return {
    events,
    coverage: { mode, fetched: events.length, oldest, newest: events.at(-1)?.occurredAt ?? null,
      completeForWindow: events.length < journalRetention || Date.parse(oldest) < start },
  };
}

function orderIndex(journal, options) {
  const inWindow = (event) => Date.parse(event.occurredAt) < options.end;
  const decisionIds = new Set(journal.filter((event) => event.kind === 'decision' && inWindow(event)).map((event) => event.id));
  const symbols = new Set(options.symbols);
  const byId = new Map();
  const byLink = new Map();
  const key = (symbol, id) => `${symbol}/${id}`;

  function index(map, symbol, id, note) {
    if (typeof id !== 'string' || !orderRef.test(id)) return;
    const lookup = key(symbol, id);
    if (!map.has(lookup)) map.set(lookup, []);
    map.get(lookup).push(note);
  }

  for (const event of journal) {
    if (event.kind !== 'trade' || !symbolPattern.test(event.symbol ?? '')) continue;
    const hasOrder = [event.orderId, event.orderLinkId].some((id) => typeof id === 'string' && orderRef.test(id));
    if (!hasOrder) continue;
    const linked = inWindow(event) || decisionIds.has(event.decisionId);
    if (linked && ['accepted', 'filled', 'partial'].includes(event.status)) symbols.add(event.symbol);
    const note = { id: event.id, linked };
    index(byId, event.symbol, event.orderId, note);
    index(byLink, event.symbol, event.orderLinkId, note);
  }

  function match(row, time) {
    const byOrderId = byId.get(key(row.symbol, row.orderId)) ?? [];
    const byOrderLinkId = byLink.get(key(row.symbol, row.orderLinkId)) ?? [];
    const notes = [...byOrderId, ...byOrderLinkId];
    const attribution = notes.some(({ linked }) => linked) ? 'cozy-window-linked' : notes.length ? 'cozy-journal-other' : 'unmatched';
    return {
      phase: time < options.start || time >= options.through ? 'outside-range' : time < options.end ? 'window' : 'after-window',
      attribution,
      ...(notes.length ? { journalEventIds: [...new Set(notes.map(({ id }) => id))] } : {}),
    };
  }

  return { match, symbols: [...symbols].sort() };
}

async function readHistory(read, options, { kind, symbol, match }) {
  const rows = [];
  const identities = new Set();
  const isExecution = kind === 'executions';
  for (let from = options.start; from < options.through;) {
    const until = Math.min(from + sevenDaysMs, options.through);
    const cursors = new Set();
    let cursor = '';
    do {
      const { list, nextPageCursor } = (await read('bybit-history', {
        kind, symbol, startTime: String(from), endTime: String(until - 1), ...(cursor && { cursor }),
      })) ?? {};
      if (!Array.isArray(list) || typeof nextPageCursor !== 'string') {
        throw new ExportError(`Bybit ${kind} response is missing its rows or cursor for ${symbol}`);
      }
      for (const row of list) {
        const id = isExecution ? row?.execId : row?.orderId;
        const rawTime = isExecution ? row?.execTime : row?.updatedTime || row?.createdTime;
        const time = Number(rawTime);
        if (row?.symbol !== symbol || typeof id !== 'string' || !orderRef.test(id) || !Number.isSafeInteger(time) || time <= 0 ||
            (isExecution && (time < from || time >= until))) {
          throw new ExportError(`Bybit ${kind} response returned an invalid row for ${symbol}`);
        }
        if (identities.has(id)) throw new ExportError(`Bybit ${kind} returned a duplicate identity for ${symbol}`);
        identities.add(id);
        rows.push({ id, time, data: { ...row, review: match(row, time) } });
      }
      if (nextPageCursor && (cursors.has(nextPageCursor) || cursors.size >= maxPages)) {
        throw new ExportError(`Bybit ${kind} repeated a cursor or exceeded the page limit for ${symbol}`);
      }
      cursors.add(nextPageCursor);
      cursor = nextPageCursor;
    } while (cursor);
    from = until;
  }
  return rows.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)).map(({ data }) => data);
}

export async function exportTradeHistory(args, { env = process.env, fetch: fetchImpl = globalThis.fetch } = {}) {
  const options = readOptions(args);
  const read = makeReader(options, env, fetchImpl);
  const { events, coverage: journalCoverage } = await readJournal(read, options.start);
  if (!journalCoverage.completeForWindow && options.symbols.length === 0) {
    throw new ExportError('Cozy journal is truncated for this window. Supply each independently confirmed instrument with --symbol');
  }
  const journal = events.filter((event) => {
    const time = Date.parse(event.occurredAt);
    return event.revision === options.revision && time >= options.start && time < options.through;
  });
  const { match, symbols } = orderIndex(journal, options);
  const bybit = [];
  for (const symbol of symbols) {
    const executions = await readHistory(read, options, { kind: 'executions', symbol, match });
    const closedPnl = await readHistory(read, options, { kind: 'closed-pnl', symbol, match });
    bybit.push({ symbol, executions, closedPnl });
  }

  const window = Object.fromEntries(['start', 'end', 'through'].map((key) => [key, new Date(options[key]).toISOString()]));
  const report = { agentId: options.agentId, revision: options.revision, window, journalCoverage, journal, bybit };
  await mkdir(options.out, { recursive: true, mode: 0o700 });
  const path = resolve(options.out, 'trade-review.json');
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return { path, report };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
  } else {
    try {
      const { path } = await exportTradeHistory(args);
      console.log(path);
    } catch (error) {
      console.error(error instanceof ExportError ? error.message : error?.code === 'EEXIST'
        ? 'trade-review.json already exists. Use a new --out directory for this export.'
        : 'Could not write the trade history export');
      process.exitCode = 1;
    }
  }
}
