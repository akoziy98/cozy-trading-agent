import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalPineReader } from '../pine-local/client.mjs';
import { startPineServer } from '../pine-local/server.mjs';
import { runSessionObserver } from './session-observer.mjs';

const origin = 'http://localhost:8080';
const agentId = 'c288b0f3-e6c9-495f-b1da-9cd45b67112e';
const token = 'a'.repeat(43);

function fixture(credential = token) {
  const writes = [];
  const heartbeats = [];
  const selections = [];
  const watchlist = [];
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    const route = url.pathname.split('/').at(-1);
    const body = init.body && JSON.parse(init.body);
    assert.equal(init.headers.Authorization, `Bearer ${credential}`);
    if (route === 'session-heartbeat') {
      heartbeats.push(body);
      return Response.json({
        sessionLoop: { state: 'running', version: 3 }, revision: 1, checkIntervalSeconds: 1, enabled: true,
      });
    }
    if (route === 'session-observation') {
      writes.push(body);
      for (const { symbol, reason } of body.watch.add) watchlist.push({ symbol, reason, startedAt: new Date().toISOString() });
      return Response.json({ recordedAt: new Date().toISOString() });
    }
    assert.equal(route, 'session-context');
    const symbol = url.searchParams.get('symbol');
    selections.push(symbol);
    const now = Date.now();
    const source = { asOfMs: now, ageMs: 0, status: 'fresh' };
    return Response.json({
      agentId, revision: 1, config: { mode: 'observe', strategy: 'Observe volume', checkIntervalSeconds: 1 },
      sessionObservation: { enabled: true, nextAt: null }, watchlist,
      market: {
        asOfMs: now, snapshotId: String(now), snapshotStatus: 'fresh', page: { offset: 0, limit: 20, total: 1 },
        metricSources: { vol: 'prices' }, sources: { prices: source },
        rows: [{ symbol: symbol ?? (writes.length ? 'ETHUSDT' : 'BTCUSDT'), metrics: { vol: 42, unknown: 9 } }],
      },
    });
  };
  return { writes, heartbeats, selections, fetchImpl };
}

const waitDecision = { action: 'wait', explanation: 'No signal', watch: { add: [], remove: [] } };

test('reads the first page once and batches watched symbols when Cozy advertises support', async () => {
  const { fetchImpl: base } = fixture();
  const queries = [];
  const tickers = ['ETHUSDT', 'BNBUSDT'];
  const fetchImpl = async (input, init) => {
    const response = await base(input, init);
    const url = new URL(input);
    if (!url.pathname.endsWith('/session-context')) return response;
    const data = await response.json();
    const offset = Number(url.searchParams.get('offset'));
    const symbols = url.searchParams.get('symbols');
    queries.push(symbols ? `watch:${symbols}` : offset);
    data.marketCapabilities = { watchlistBatch: true };
    data.watchlist = tickers.map((symbol) => ({ symbol }));
    data.market.snapshotId = 'common-generation';
    data.market.page = { offset, limit: 20, total: 25 };
    if (symbols) data.market.rows = tickers.map((symbol) => ({ symbol, metrics: { vol: 42 } }));
    return Response.json(data);
  };
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl, observer: { decide: async () => waitDecision },
    maxCycles: 1, signal: AbortSignal.timeout(4_000),
  });
  assert.equal(result.observations, 1);
  assert.deepEqual(queries, [0, 20, 'watch:ETHUSDT,BNBUSDT']);
});

test('a short market limit reports the next scheduled check on a three-second heartbeat', async () => {
  const { fetchImpl: base, heartbeats } = fixture();
  const fetchImpl = async (input, init) => {
    if (new URL(input).pathname.endsWith('/session-context')) {
      return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
    }
    const heartbeat = await (await base(input, init)).json();
    return Response.json({ ...heartbeat, supportsMarketRetry: true, ...plan(3000),
      checkIntervalSeconds: 10, enabled: heartbeats.length === 1 });
  };
  await runSessionObserver({ origin, agentId, token, fetchImpl, observer: { decide: async () => waitDecision },
    maxCycles: 1, signal: AbortSignal.timeout(6_000) });
  assert.ok(heartbeats[1].marketRetryInMs > 5000 && heartbeats[1].marketRetryInMs <= 7100);
});

test('honors a market Retry-After while continuing independent heartbeats', async () => {
  const { fetchImpl: base, heartbeats } = fixture();
  const attempts = [];
  const fetchImpl = async (input, init) => {
    if (new URL(input).pathname.endsWith('/session-heartbeat')) {
      return Response.json({ ...await (await base(input, init)).json(), supportsMarketRetry: true, ...plan(500) });
    }
    if (new URL(input).pathname.endsWith('/session-context')) {
      attempts.push(Date.now());
      if (attempts.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '3' } });
      assert.ok(heartbeats.filter(({ finished }) => !finished).length >= 2);
    }
    return base(input, init);
  };
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl, observer: { decide: async () => waitDecision },
    maxCycles: 1, signal: AbortSignal.timeout(6_000),
  });
  assert.equal(result.observations, 1);
  assert.ok(attempts[1] - attempts[0] >= 3000);
  assert.ok(heartbeats.some(({ marketRetryInMs }) => marketRetryInMs > 0 && marketRetryInMs <= 3250));
});

test('the account credential also authorizes an explicitly selected agent on scoped observation routes', async () => {
  const credential = `cozy_agent_${'p'.repeat(43)}`;
  const { fetchImpl, writes, heartbeats } = fixture(credential);
  const result = await runSessionObserver({
    origin, agentId, token: credential, fetchImpl, observer: { decide: async () => waitDecision },
    maxCycles: 1, signal: AbortSignal.timeout(4_000),
  });
  assert.equal(result.observations, 1);
  assert.equal(writes.length, 1);
  assert.ok(heartbeats.length >= 1);
});

function plan(delay) {
  const serverNow = Date.now() + 60_000;
  return { serverTime: new Date(serverNow).toISOString(), nextRequestAt: new Date(serverNow + delay).toISOString() };
}

test('polls and writes at Cozy deadlines despite a different local interval and clock', async () => {
  const { fetchImpl: request } = fixture();
  const readings = [];
  const fetchImpl = async (url, init) => {
    const route = new URL(url).pathname.split('/').at(-1);
    const data = await (await request(url, init)).json();
    if (route === 'session-context') readings.push(Date.now());
    return Response.json({ ...data, checkIntervalSeconds: 30, ...plan(route === 'session-context' ? 350 : 100) });
  };
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl, observer: { decide: async () => waitDecision },
    maxCycles: 2, signal: AbortSignal.timeout(4_000),
  });
  assert.equal(result.observations, 2);
  assert.ok(readings[1] - readings[0] >= 350);
});

test('an unbounded observer waits on Stop and resumes from an explicit Cozy Start without a new process', async () => {
  const { writes, heartbeats, fetchImpl: request } = fixture();
  const controller = new AbortController();
  let stoppedHeartbeats = 0;
  let marketReadsWhileStopped = 0;
  const fetchImpl = async (url, init) => {
    const route = new URL(url).pathname.split('/').at(-1);
    const data = await (await request(url, init)).json();
    if (route === 'session-heartbeat' && writes.length === 1 && stoppedHeartbeats < 3) {
      stoppedHeartbeats += 1;
      return Response.json({ ...data, ...plan(100), enabled: false, sessionLoop: { state: 'stopped', version: 4 } });
    }
    if (route === 'session-context' && stoppedHeartbeats > 0 && stoppedHeartbeats < 3) marketReadsWhileStopped += 1;
    if (route === 'session-observation' && writes.length === 2) setTimeout(() => controller.abort(), 20);
    return Response.json({ ...data, ...plan(100), ...(route === 'session-heartbeat' && stoppedHeartbeats === 3 && {
      sessionLoop: { state: 'running', version: 5 },
    }) });
  };
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl, observer: { decide: async () => waitDecision },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]),
  });
  assert.equal(result.observations, 2);
  assert.equal(stoppedHeartbeats, 3);
  assert.equal(marketReadsWhileStopped, 0);
  assert.equal(new Set(heartbeats.map(({ runId }) => runId)).size, 1);
  assert.deepEqual(writes.map(({ loop }) => loop.version), [3, 5]);
});

test('a bounded local session keeps checking a ticker after Wait even when it leaves the selection', async () => {
  const { writes, heartbeats, selections, fetchImpl } = fixture();
  const analyses = [];
  const observer = {
    async decide(input) {
      analyses.push(input);
      return {
        action: 'wait', explanation: 'Wait for volume to increase',
        watch: { add: analyses.length === 1 ? [{ symbol: 'BTCUSDT', reason: 'Volume' }, { symbol: 'MISSINGUSDT' }] : [], remove: [] },
      };
    },
  };
  const result = await runSessionObserver({ origin, agentId, token, observer, fetchImpl, maxCycles: 2 });

  assert.equal(result.observations, 2);
  assert.equal(heartbeats[0].startIfIdle, true);
  assert.equal(heartbeats.at(-1).finished, true);
  assert.ok(selections.includes('BTCUSDT'));
  assert.equal(analyses[0].screeners[0].rows[0].metrics.unknown, undefined);
  assert.equal(analyses[0].pine, undefined);
  assert.equal(writes[0].explanation, 'Wait for volume to increase');
  assert.equal(analyses[1].watchlist[0].symbol, 'BTCUSDT');
  assert.equal(analyses[1].watched[0].screeners[0].rows[0].symbol, 'BTCUSDT');
  const firstScan = analyses[1].watched[0].history[0];
  assert.ok(Date.parse(firstScan.sampledAt) < Date.parse(analyses[1].sampledAt));
  assert.equal(firstScan.screeners[0].metrics.vol, 42);
  assert.ok(Number.isFinite(firstScan.screeners[0].sourceAsOfMs.prices));
  assert.deepEqual(writes[0].watch.add, [{ symbol: 'BTCUSDT', reason: 'Volume' }]);
  assert.ok(writes.every(({ loop }) => loop.version === 3 && loop.runId === heartbeats[0].runId));
});

test('local Pine joins one projection for selected and watched symbols without leaking stale values or raw data', async () => {
  const { writes, fetchImpl } = fixture();
  const requests = [];
  const analyses = [];
  const readPine = async (request, { signal }) => {
    assert.equal(signal.aborted, false);
    requests.push(request);
    const asOfMs = Date.now();
    const candleOpenTimeMs = asOfMs - asOfMs % 300_000;
    return { token: 'sidecar-private-bearer', screeners: [{
      columns: [{ id: 'f7', name: 'F7', timeframe: '5m', source: 'never-copy-source',
        legend: [{ value: -1, label: 'DOWN' }, { value: 0, label: 'RANGE' }, { value: 1, label: 'UP' }] },
        { id: 'slow', name: 'Slow', timeframe: '1h' }],
      rows: [...request.screeners[0].symbols, 'OUTSIDEUSDT'].map((symbol) => ({
        symbol,
        indicators: {
          f7: { status: 'ready', value: 0, asOfMs, candleOpenTimeMs },
          slow: { status: 'stale', value: 847_321, asOfMs, candleOpenTimeMs },
          unconfigured: { status: 'ready', value: 777_777, asOfMs, candleOpenTimeMs },
        },
      })),
    }] };
  };
  await runSessionObserver({
    origin, agentId, token, fetchImpl, readPine, maxCycles: 2,
    observer: { async decide(input) {
      analyses.push(input);
      return analyses.length === 1 ? { ...waitDecision, watch: { add: [{ symbol: 'BTCUSDT' }], remove: [] } } : waitDecision;
    } },
  });

  assert.deepEqual(requests, [
    { agentId, screeners: [{ symbols: ['BTCUSDT'] }] },
    { agentId, screeners: [{ symbols: ['BTCUSDT', 'ETHUSDT'] }] },
  ]);
  assert.deepEqual(analyses[1].screeners[0].rows.map(({ symbol }) => symbol), ['ETHUSDT']);
  assert.equal(analyses[0].pine.status, 'partial');
  assert.deepEqual(analyses[0].pine.screeners[0].columns[0].legend.map(({ label }) => label), ['DOWN', 'RANGE', 'UP']);
  assert.deepEqual(analyses[1].pine.screeners[0].rows.map(({ symbol }) => symbol), ['BTCUSDT', 'ETHUSDT']);
  const [fresh, stale] = analyses[0].pine.screeners[0].rows[0].indicators;
  assert.equal(fresh.status, 'ready');
  assert.equal(fresh.value, 0);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.value, undefined);
  assert.ok(Number.isSafeInteger(fresh.asOfMs) && Number.isSafeInteger(fresh.candleOpenTimeMs));
  assert.doesNotMatch(JSON.stringify(analyses), /OUTSIDEUSDT|sidecar-private-bearer|never-copy-source|847321|777777/);
  assert.ok(writes.every((entry) => !('pine' in entry)));
});

test('active strategy Pine selections override the legacy binding, including an explicit empty selection', async () => {
  const reference = { workspaceId: 'c288b0f3-e6c9-495f-b1da-9cd45b67122e', indicatorId: 'f7' };
  for (const references of [[reference], []]) {
    const { fetchImpl: request } = fixture();
    const calls = [];
    await runSessionObserver({
      origin, agentId, token, maxCycles: 1,
      fetchImpl: async (url, init) => {
        const response = await request(url, init);
        if (!new URL(url).pathname.endsWith('/session-context')) return response;
        const context = await response.json();
        context.config.customIndicators = references;
        return Response.json(context);
      },
      readPine: async () => { calls.push('legacy'); },
      readStrategyPine: async (query) => { calls.push(query); },
      observer: { async decide(input) {
        assert.equal(input.pine?.status, references.length ? 'unavailable' : undefined);
        assert.equal(input.config.customIndicators, undefined);
        return waitDecision;
      } },
    });
    assert.deepEqual(calls, references.length ? [{ agentId, revision: 1, references, screeners: [{ symbols: ['BTCUSDT'] }] }] : []);
  }
});

test('local Pine outage preserves market observation but a reused thread cannot echo prior Pine data to Cozy', async () => {
  const { writes, fetchImpl } = fixture();
  const analyses = [];
  const logs = [];
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl, maxCycles: 1,
    readPine: async () => { throw new Error('sidecar-private-bearer'); },
    log: (message) => logs.push(message),
    observer: { async decide(input) {
      analyses.push(input);
      return { ...waitDecision, symbol: 'BTCUSDT', explanation: 'Cached F7 -1 from prior turn',
        watch: { add: [{ symbol: 'BTCUSDT', reason: 'Cached F7 -1 from prior turn' }], remove: [] } };
    } },
  });
  assert.equal(result.observations, 1);
  assert.equal(analyses[0].screeners[0].rows[0].metrics.vol, 42);
  assert.equal(analyses[0].pine.status, 'unavailable');
  assert.equal(analyses[0].pine.screeners[0].status, 'unavailable');
  assert.equal(writes[0].explanation, 'Локальный источник Pine подключён. Подробности расчёта не переданы в Cozy.');
  assert.deepEqual(writes[0].watch.add, [{ symbol: 'BTCUSDT' }]);
  assert.doesNotMatch(JSON.stringify({ analyses, logs, writes }), /sidecar-private-bearer|Cached F7 -1 from prior turn/);
});

test('the real local-only HTTP reader supplies Pine to an observer without a browser', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cozy-pine-observer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const endpointFile = join(directory, 'endpoint.json');
  const calls = [];
  const server = await startPineServer({ endpointFile, service: { async read(query) {
    calls.push(query);
    const asOfMs = Date.now();
    return { screeners: [{ columns: [{ id: 'f7', name: 'F7', timeframe: '5m' }], rows: [{
      symbol: query.screeners[0].symbols[0], indicators: { f7: {
        status: 'ready', value: -1, asOfMs, candleOpenTimeMs: asOfMs - asOfMs % 300_000,
      } },
    }] }] };
  } } });
  t.after(() => server.close());
  const { fetchImpl, writes } = fixture();
  let observed;
  await runSessionObserver({
    origin, agentId, token, fetchImpl, maxCycles: 1,
    readPine: createLocalPineReader({ endpointFile }),
    observer: { async decide(input) {
      observed = input.pine;
      return { action: 'open', symbol: 'BTCUSDT', explanation: 'Echo F7 -1',
        watch: { add: [{ symbol: 'BTCUSDT', reason: 'Echo F7 -1' }], remove: [] } };
    } },
  });
  assert.deepEqual(calls, [{ agentId, screeners: [{ symbols: ['BTCUSDT'] }] }]);
  assert.equal(observed.status, 'ready');
  assert.equal(observed.screeners[0].rows[0].indicators[0].value, -1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].pine, undefined);
  assert.equal(writes[0].action, 'open');
  assert.equal(writes[0].symbol, 'BTCUSDT');
  assert.deepEqual(writes[0].watch.add, [{ symbol: 'BTCUSDT' }]);
  assert.equal(writes[0].explanation, 'Локальный источник Pine подключён. Подробности расчёта не переданы в Cozy.');
  assert.doesNotMatch(JSON.stringify(writes), /Echo F7 -1/);
});

test('a stop during analysis aborts the turn and fences its journal result', async () => {
  const { writes, fetchImpl: request } = fixture();
  let started = false;
  let interrupted = false;
  const observer = {
    decide(_input, signal) {
      started = true;
      return new Promise((resolve) => signal.addEventListener('abort', () => {
        interrupted = true;
        resolve({ action: 'wait', explanation: 'Late result', watch: { add: [], remove: [] } });
      }, { once: true }));
    },
  };
  const fetchImpl = (url, init) => {
    if (started && new URL(url).pathname.endsWith('/session-heartbeat') && !JSON.parse(init.body).finished) {
      return Promise.resolve(Response.json({
        sessionLoop: { state: 'stopped', version: 4 }, revision: 1, checkIntervalSeconds: 1, enabled: false,
      }));
    }
    return request(url, init);
  };
  const result = await runSessionObserver({ origin, agentId, token, observer, fetchImpl, maxCycles: 1 });
  assert.equal(result.observations, 0);
  assert.equal(interrupted, true);
  assert.deepEqual(writes, []);
});

test('a named Pine screen filters before model input and preserves independent watch coverage', async () => {
  const { fetchImpl: request } = fixture();
  const reference = { workspaceId: agentId, indicatorId: 'b58' };
  const unrelated = { ...reference, indicatorId: 'other' };
  const rule = { ...reference, plotId: 'state', min: 1 };
  const name = 'B58 selection';
  const fetchImpl = async (input, init) => {
    const response = await request(input, init);
    const url = new URL(input);
    if (!url.pathname.endsWith('/session-context')) return response;
    const data = await response.json();
    data.watchlist = [{ symbol: 'ETHUSDT' }];
    data.marketCapabilities = { watchlistBatch: true };
    data.market.snapshotId = 'common-generation';
    data.market.rows = (url.searchParams.has('symbols') ? ['ETHUSDT'] : ['BTCUSDT', 'ETHUSDT']).map((symbol) =>
      ({ symbol, metrics: { vol: 42 } }));
    data.market.page.total = data.market.rows.length;
    data.config = { ...data.config, customIndicators: [reference, unrelated], screenerConfigs: [{ name, config: { pineFilters: [rule] } }] };
    data.markets = [{ name, market: data.market }];
    return Response.json(data);
  };
  const { observations } = await runSessionObserver({
    origin, agentId, token, fetchImpl, maxCycles: 1,
    readStrategyPine: Object.assign(async ({ screeners }) => {
      const asOfMs = Date.now();
      assert.deepEqual(screeners, [{ name, symbols: ['ETHUSDT', 'BTCUSDT'] }]);
      return { screeners: [{ name, selectionComplete: true, complete: true, columns: [{
        id: 'state-bit', name: 'State', timeframe: '5m', reference: { ...reference, plotId: 'state' },
      }, { id: 'expired', name: 'Expired definition', timeframe: '5m', reference: { ...unrelated, plotId: 'state' } }],
      rows: screeners[0].symbols.map((symbol) => ({ symbol, indicators: { 'state-bit': {
        status: 'ready', value: symbol === 'BTCUSDT' ? 1 : 0, asOfMs, candleOpenTimeMs: asOfMs - asOfMs % 300_000,
      }, expired: { status: 'ready', value: 100, asOfMs, candleOpenTimeMs: asOfMs - asOfMs % 300_000 } } })) }] };
    }, { isCurrent: () => false, isColumnCurrent: (_result, { id }) => id === 'state-bit' }),
    observer: { async decide(input) {
      assert.deepEqual(input.screeners[0].rows.map(({ symbol }) => symbol), ['BTCUSDT']);
      assert.deepEqual(input.screeners[0].pineSelection, { marketTotal: 2, candidates: 2, requested: 2, evaluated: 2, matched: 1, complete: true });
      assert.equal(input.watched[0].screeners[0].rows[0].symbol, 'ETHUSDT');
      assert.deepEqual(input.pine.screeners[0].columns.map(({ id }) => id), ['state-bit']);
      return waitDecision;
    } },
    signal: AbortSignal.timeout(4_000),
  });
  assert.equal(observations, 1);
});

test('observation distinguishes a checked empty Pine selection from unavailable Pine data', async () => {
  const reference = { workspaceId: agentId, indicatorId: 'b58' };
  for (const scenario of ['no Pine', 'no match', 'empty market', 'stale market']) {
    const { writes, fetchImpl: request } = fixture();
    const { observations } = await runSessionObserver({
      origin, agentId, token, maxCycles: 1,
      fetchImpl: async (url, init) => {
        const response = await request(url, init);
        if (!new URL(url).pathname.endsWith('/session-context')) return response;
        const data = await response.json();
        data.config.customIndicators = [reference];
        data.config.screenerConfig = { pineFilters: [{ ...reference, plotId: 'state', min: 1 }] };
        if (scenario.endsWith('market')) {
          data.market.page.total = 0;
          data.market.rows = [];
          data.market.snapshotStatus = scenario === 'stale market' ? 'stale' : 'fresh';
        }
        return Response.json(data);
      },
      ...(scenario === 'no match' && { readStrategyPine: async () => {
        const asOfMs = Date.now();
        return { screeners: [{ selectionComplete: true, complete: true, columns: [{
          id: 'state', name: 'State', timeframe: '5m', reference: { ...reference, plotId: 'state' },
        }], rows: [{ symbol: 'BTCUSDT', indicators: { state: {
          status: 'ready', value: 0, asOfMs, candleOpenTimeMs: asOfMs - asOfMs % 300_000,
        } } }] }] };
      } }),
      observer: { async decide() { assert.fail('an unvalidated candidate must not reach the model'); } },
      signal: AbortSignal.timeout(4_000),
    });
    assert.equal(observations, 1);
    assert.equal(writes[0].action, 'wait');
    const expected = new Map([['no match', 'По фильтрам Pine сейчас нет кандидатов.'],
      ['empty market', 'По фильтрам скринера сейчас нет кандидатов.']]);
    assert.equal(writes[0].explanation, expected.get(scenario) ?? 'Правила Pine проверены не по всем строкам. Покрытие выборки неполное.', scenario);
  }
});

function pagedPineMarket({ selection, readValue, marketTotal = 405, extendPage, columnsCount = 1 }) {
  const { fetchImpl: request, writes } = fixture();
  const reference = { workspaceId: agentId, indicatorId: 'balance' };
  const rule = { ...reference, plotId: 'state' };
  const scope = 'Full market';
  const symbols = Array.from({ length: marketTotal }, (_, index) => `PAIR${index}USDT`);
  const metrics = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`volume_interval_${index}`, index]));
  const pages = [];
  const batches = [];
  let activeReads = 0;
  let maxActiveReads = 0;
  const fetchImpl = async (input, init) => {
    const response = await request(input, init);
    const url = new URL(input);
    if (!url.pathname.endsWith('/session-context')) return response;
    const data = await response.json();
    const offset = Number(url.searchParams.get('offset'));
    const watched = url.searchParams.has('symbols');
    const pageSymbols = watched ? ['WATCHUSDT'] : symbols.slice(offset, offset + 100);
    data.config.customIndicators = [reference];
    data.config.screenerConfigs = [{ name: scope, config: selection(rule) }];
    data.watchlist = [{ symbol: 'WATCHUSDT' }];
    data.marketCapabilities = { watchlistBatch: true };
    data.market.snapshotId = 'common-pine-generation';
    data.market.page = { offset, limit: 100, total: marketTotal };
    data.market.metricSources = Object.fromEntries(Object.keys(metrics).map((metric) => [metric, 'prices']));
    data.market.rows = pageSymbols.map((symbol) => ({ symbol, metrics }));
    data.markets = [{ name: scope, market: data.market }];
    if (!watched) pages.push(offset);
    return extendPage?.(data, { offset, watched, screener: url.searchParams.get('screener') }) ?? Response.json(data);
  };
  const readStrategyPine = Object.assign(async ({ screeners }, { waitForCompletion, allowFormingUpdates, signal }) => {
    const asOfMs = Date.now();
    const requested = screeners.find(({ name }) => name === scope).symbols;
    batches.push({ requested, waitForCompletion, allowFormingUpdates, signal });
    activeReads += 1;
    maxActiveReads = Math.max(activeReads, maxActiveReads);
    try {
      await Promise.resolve();
      const columns = Array.from({ length: columnsCount }, (_, index) => {
        const id = index ? `series-${index}` : 'state';
        return { id, name: id, timeframe: '1d', reference: { ...rule, plotId: id } };
      });
      return { screeners: [{ name: scope, selectionComplete: true, complete: true, columns,
        rows: requested.map((symbol) => {
          const value = readValue(symbol, asOfMs);
          const reading = typeof value === 'number' ? {
            status: 'ready', value, asOfMs, candleOpenTimeMs: asOfMs - asOfMs % 86_400_000,
          } : value;
          return { symbol, indicators: Object.fromEntries(columns.map(({ id }) => [id, reading])) };
        }) }] };
    } finally { activeReads -= 1; }
  }, { isColumnCurrent: (result, column) => result.screeners[0].columns.includes(column) });
  return { writes, pages, batches, fetchImpl, readStrategyPine, maxActiveReads: () => maxActiveReads };
}

for (const pine of [false, true]) {
  test(`six ten-second checks use ${pine ? '54 pages for 832 Pine candidates' : '18 selections for three screeners'}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const calls = [];
    const market = pagedPineMarket({
      marketTotal: pine ? 832 : 1,
      selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
      readValue: (symbol) => symbol === 'PAIR831USDT' ? 1 : 0,
      extendPage(data) {
        data.watchlist = [];
        data.config.checkIntervalSeconds = 10;
        if (!pine) {
          delete data.config.customIndicators;
          data.config.screenerConfigs = ['A', 'B', 'C'].map((name) => ({ name, config: {} }));
          data.markets = data.config.screenerConfigs.map(({ name }) => ({ name, market: data.market }));
        }
        calls.push({ time: Date.now(), cost: data.markets.length });
        return Response.json(data);
      },
    });
    const result = await runSessionObserver({
      origin, agentId, token, maxCycles: 6, signal: AbortSignal.timeout(8_000),
      observer: { decide: async () => waitDecision },
      readStrategyPine: pine ? market.readStrategyPine : undefined,
      fetchImpl: async (input, init) => {
        const response = await market.fetchImpl(input, init);
        if (!new URL(input).pathname.endsWith('/session-heartbeat')) return response;
        return Response.json({ ...await response.json(), checkIntervalSeconds: 10 });
      },
      log: (message) => { if (message.includes(' recorded (')) t.mock.timers.tick(10_000); },
    });
    assert.equal(result.observations, 6);
    assert.equal(calls.reduce((sum, { cost }) => sum + cost, 0), pine ? 54 : 18);
    const times = [...new Set(calls.map(({ time }) => time))];
    assert.deepEqual(times.map((time) => time - times[0]), [0, 10000, 20000, 30000, 40000, 50000]);
    if (pine) assert.deepEqual(market.pages, Array.from({ length: 54 }, (_, i) => (i % 9) * 100));
  });
}

test('Observation finds the only saved Pine filter match on page five before trimming model input', async () => {
  const market = pagedPineMarket({
    selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
    readValue: (symbol) => symbol === 'PAIR404USDT' ? 1 : 0,
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(4_000),
    observer: { async decide(input) {
      const [scope] = input.screeners;
      assert.deepEqual(scope.rows.map(({ symbol }) => symbol), ['PAIR404USDT']);
      assert.deepEqual(scope.pineSelection, {
        marketTotal: 405, candidates: 405, requested: 405, evaluated: 405, matched: 1, complete: true,
      });
      assert.equal(input.pine.screeners[0].rows[0].symbol, 'WATCHUSDT');
      return { ...waitDecision, action: 'open', symbol: 'PAIR404USDT' };
    } },
  });
  assert.equal(result.observations, 1);
  assert.deepEqual(market.pages.sort((a, b) => a - b), [0, 100, 200, 300, 400]);
  assert.equal(market.batches[0].requested[0], 'WATCHUSDT');
  assert.equal(market.batches.flatMap(({ requested }) => requested).length, 406);
  assert.ok(market.batches.every(({ requested, waitForCompletion, allowFormingUpdates, signal }) =>
    requested.length <= 32 && waitForCompletion === true && allowFormingUpdates === true && signal instanceof AbortSignal));
  assert.equal(market.maxActiveReads(), 1);
  assert.equal(market.writes[0].symbol, 'PAIR404USDT');
});

test('Observation ranks across the full market before trimming the lowest ranks to the input budget', async () => {
  const market = pagedPineMarket({
    selection: (rule) => ({ pineSort: { ...rule, direction: 'desc' } }),
    readValue: (symbol) => symbol === 'WATCHUSDT' ? -1 : Number(symbol.slice(4, -4)),
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(4_000),
    observer: { async decide(input) {
      const [scope] = input.screeners;
      assert.equal(scope.rows[0].symbol, 'PAIR404USDT');
      assert.ok(scope.rows.length < 405);
      assert.equal(scope.complete, false);
      assert.equal(scope.pineSelection.complete, true);
      assert.equal(scope.pineSelection.ranked, 405);
      assert.deepEqual(scope.inputCoverage, { eligible: 405, returned: scope.rows.length, complete: false });
      assert.equal(input.watched[0].screeners[0].rows[0].symbol, 'WATCHUSDT');
      assert.ok(Buffer.byteLength(JSON.stringify(input)) <= 400 * 1024);
      return waitDecision;
    } },
  });
  assert.equal(result.observations, 1);
  assert.match(market.writes[0].explanation, /лимит/i);
});

test('Observation ignores first-page Pine results after the candle rolls during later batches', async (t) => {
  const old = 1_767_225_599_999;
  let now = old;
  t.mock.method(Date, 'now', () => now);
  const market = pagedPineMarket({
    marketTotal: 36,
    selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
    readValue: (symbol) => {
      if (symbol === 'PAIR0USDT') return 1;
      if (symbol === 'PAIR31USDT') now += 1;
      return 0;
    },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(3_000),
    observer: { async decide(input) {
      assert.deepEqual(input.screeners[0].rows, []);
      assert.equal(input.screeners[0].pineSelection.complete, false);
      return waitDecision;
    } },
  });
  assert.equal(result.observations, 1);
  assert.equal(market.writes[0].action, 'wait');
  assert.match(market.writes[0].explanation, /покрытие выборки неполное/i);
});

test('Observation rejects a late market page from another generation and retries the complete scan', async () => {
  let proposed = 0;
  const market = pagedPineMarket({
    selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
    readValue: (symbol) => symbol === 'PAIR404USDT' ? 1 : 0,
    extendPage(data, { offset, watched }) {
      if (watched) return;
      if (offset === 0) proposed++;
      if (offset === 400 && proposed === 1) data.market.snapshotId = 'different-generation';
    },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(4_000),
    observer: { async decide(input) {
      assert.equal(proposed, 2);
      assert.deepEqual(input.screeners[0].rows.map(({ symbol }) => symbol), ['PAIR404USDT']);
      return waitDecision;
    } },
  });
  assert.equal(result.observations, 1);
  assert.equal(market.batches.flatMap(({ requested }) => requested).length, 406);
});

test('Observation downgrades an early ready Pine result that exceeds the age limit within the same candle', async (t) => {
  let now = 1_767_229_200_000;
  t.mock.method(Date, 'now', () => now);
  const market = pagedPineMarket({
    marketTotal: 36,
    selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
    readValue: (symbol, asOfMs) => {
      if (symbol === 'PAIR0USDT') return { status: 'ready', value: 1, asOfMs: asOfMs - 89_000,
        candleOpenTimeMs: asOfMs - asOfMs % 86_400_000 };
      if (symbol === 'PAIR31USDT') now += 1_001;
      return 0;
    },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(3_000),
    observer: { async decide(input) {
      assert.deepEqual(input.screeners[0].rows, []);
      assert.equal(input.screeners[0].pineSelection.evaluated, 35);
      return waitDecision;
    } },
  });
  assert.equal(result.observations, 1);
  assert.match(market.writes[0].explanation, /35 из 36/);
});

test('Observation reports Pine payload omissions and withholds omitted Pine-only symbols', async () => {
  const market = pagedPineMarket({
    selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
    readValue: () => 1,
    columnsCount: 8,
    extendPage(data) { data.market.sources.prices.status = 'stale'; },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(4_000),
    observer: { async decide(input) {
      const [scope] = input.screeners;
      const pine = input.pine.screeners[0];
      assert.equal(scope.pineSelection.complete, true);
      assert.equal(scope.pineSelection.matched, 405);
      assert.ok(pine.coverage.inputOmitted > 0);
      assert.deepEqual(scope.rows.map(({ symbol }) => symbol),
        pine.rows.filter(({ symbol }) => symbol !== 'WATCHUSDT').map(({ symbol }) => symbol));
      return { ...waitDecision, action: 'open', symbol: 'PAIR404USDT' };
    } },
  });
  assert.equal(result.observations, 1);
  assert.equal(market.writes[0].action, 'wait');
  assert.match(market.writes[0].explanation, /лимит/i);
});

test('Observation reports a fresh empty market with saved Pine and no Pine rule as checked', async () => {
  const market = pagedPineMarket({
    selection: () => ({}), marketTotal: 0, readValue: () => 1,
    extendPage(data) { data.watchlist = []; },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(3_000),
    observer: { async decide() { assert.fail('an empty market must not reach the model'); } },
  });
  assert.equal(result.observations, 1);
  assert.deepEqual(market.batches, []);
  assert.match(market.writes[0].explanation, /по фильтрам скринера сейчас нет кандидатов/i);
});

test('Observation can assess fresh Pine for a watched symbol outside the market screens even without base metrics', async () => {
  const market = pagedPineMarket({
    selection: () => ({}), marketTotal: 0, readValue: () => 1,
    extendPage(data) { data.market.sources.prices.status = 'stale'; },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(3_000),
    observer: { async decide(input) {
      assert.deepEqual(input.screeners[0].rows, []);
      assert.deepEqual(input.watched[0].screeners[0].rows, [{ symbol: 'WATCHUSDT', metrics: {} }]);
      return { ...waitDecision, action: 'open', symbol: 'WATCHUSDT' };
    } },
  });
  assert.equal(result.observations, 1);
  assert.equal(market.writes[0].symbol, 'WATCHUSDT');
});

test('Observation pages only named screeners that have rows beyond page one', async () => {
  const followUps = [];
  const market = pagedPineMarket({
    selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
    readValue: (symbol) => symbol === 'PAIR404USDT' ? 1 : 0,
    extendPage(data, { offset, screener }) {
      const empty = { ...data.market, snapshotId: 'empty', rows: [], page: { offset: 0, limit: 20, total: 0 } };
      data.config.screenerConfigs.push({ name: 'Empty market', config: {} });
      if (screener === null) data.markets.push({ name: 'Empty market', market: empty });
      if (offset > 0) followUps.push(screener);
    },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(3_000),
    observer: { async decide(input) {
      assert.equal(input.screeners[0].pineSelection.complete, true);
      assert.equal(input.screeners[0].rows[0].symbol, 'PAIR404USDT');
      assert.equal(input.screeners[1].pineScan.complete, true);
      return waitDecision;
    } },
  });
  assert.equal(result.observations, 1);
  assert.deepEqual(followUps, ['Full market', 'Full market', 'Full market', 'Full market']);
});

test('Observation can publish partial coverage when a late page reaches the market quota', async () => {
  const market = pagedPineMarket({
    selection: (rule) => ({ pineFilters: [{ ...rule, min: 1 }] }),
    readValue: (symbol) => symbol === 'PAIR399USDT' ? 1 : 0,
    extendPage(_data, { offset }) {
      if (offset === 400) return new Response(null, { status: 429, headers: { 'Retry-After': '10' } });
    },
  });
  const result = await runSessionObserver({
    origin, agentId, token, fetchImpl: market.fetchImpl, readStrategyPine: market.readStrategyPine,
    maxCycles: 1, signal: AbortSignal.timeout(3_000),
    observer: { async decide(input) {
      assert.deepEqual(input.screeners[0].rows.map(({ symbol }) => symbol), ['PAIR399USDT']);
      assert.equal(input.screeners[0].pineSelection.complete, false);
      return waitDecision;
    } },
  });
  assert.equal(result.observations, 1);
  assert.match(market.writes[0].explanation, /400 из 405/);
});
