import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportTradeHistory } from './export-trade-history.mjs';

const agentId = '7ecf50d4-8056-4c7d-ba6d-c6786f10f1d1';
const token = `cozy_agent_${'p'.repeat(43)}`;
const start = '2026-12-06T02:43:48.922+03:00';
const end = '2026-12-06T03:43:48.922+03:00';
const through = '2026-12-06T14:14:00+03:00';
const late = '2026-12-06T11:13:24.441Z';
const inRun = '2026-12-05T23:47:16.588Z';
const symbol = 'AVAAIUSDT';
const fill = { symbol, orderId: 'entry-order', execId: 'entry-fill', execTime: String(Date.parse(inRun)), execType: 'Trade' };
const close = { symbol, orderId: 'external-close', execId: 'exit-fill', execTime: String(Date.parse(late)), execType: 'Trade' };

function cli(out, ...extra) {
  return ['--agent-id', agentId, '--revision', '22', '--start', start, '--end', end, '--out', out, ...extra];
}

function response(data, status) {
  return Response.json(data, { status });
}

async function fixture(t) {
  const out = await mkdtemp(join(tmpdir(), 'trade-review-test-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const calls = [];
  const accept = {
    id: 'accept-journal', kind: 'trade', status: 'accepted', revision: 22,
    occurredAt: inRun, orderId: 'entry-order', decisionId: 'entry-decision', symbol,
  };
  const rejected = {
    id: 'reject-journal', kind: 'trade', status: 'rejected', revision: 22,
    occurredAt: inRun, symbol: 'ETHUSDT',
  };
  const prior = {
    id: 'before-run-journal', kind: 'trade', status: 'filled', revision: 21,
    occurredAt: '2026-12-05T23:00:00.000Z', symbol: 'BTCUSDT', orderId: 'prior-order',
  };
  function run(args, route, env = { COZY_MCP_TOKEN: token }) {
    return exportTradeHistory(args, { env, fetch: async (target, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      const request = new URL(target);
      assert.ok(request.pathname.startsWith(`/api/agent/v1/agents/${agentId}/`));
      calls.push(request);
      return route(request);
    } });
  }
  return { out, calls, accept, rejected, prior, run };
}

test('exports all pages of scoped executions and preserves a late unmatched close without claiming it was the agent', async (t) => {
  const { out, calls, accept, rejected, prior, run } = await fixture(t);
  const pnl = { symbol, orderId: close.orderId, closedPnl: '9.2817', updatedTime: close.execTime };
  const { path } = await run(cli(out, '--through', through), (request) => {
    const cursor = request.searchParams.get('cursor');
    if (request.pathname.endsWith('/journal')) {
      return cursor === 'journal-next'
        ? response({ events: [prior], nextCursor: null })
        : response({ events: [accept, rejected], nextCursor: 'journal-next' });
    }
    assert.equal(request.searchParams.get('symbol'), symbol);
    assert.equal(request.searchParams.get('startTime'), String(Date.parse(start)));
    assert.equal(request.searchParams.get('endTime'), String(Date.parse(through) - 1));
    return request.searchParams.get('kind') === 'closed-pnl'
      ? response({ list: [pnl], nextPageCursor: '' })
      : cursor === 'execution-next'
        ? response({ list: [fill], nextPageCursor: '' })
        : response({ list: [close], nextPageCursor: 'execution-next' });
  });

  const report = JSON.parse(await readFile(path, 'utf8'));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(report.journal.map((event) => event.id), [accept.id, rejected.id]);
  assert.equal(report.journalCoverage.completeForWindow, true);
  assert.equal(report.bybit.length, 1);
  assert.deepEqual(report.bybit[0].executions.map(({ execId, review }) => [execId, review.phase, review.attribution]), [
    [fill.execId, 'window', 'cozy-window-linked'], [close.execId, 'after-window', 'unmatched'],
  ]);
  assert.equal(report.bybit[0].closedPnl[0].closedPnl, pnl.closedPnl);
  assert.equal(report.bybit[0].closedPnl[0].review.phase, 'after-window');
  assert.equal(calls.length, 5);
});

test('falls back to a legacy journal and fails clearly if its retained events do not cover the start', async (t) => {
  const { out, calls, accept, run } = await fixture(t);
  const events = Array.from({ length: 500 }, (_, i) => ({ ...accept, id: String(i) }));
  const route = (request) => {
    if (!request.pathname.endsWith('/journal')) throw new Error('Bybit should not be queried');
    if (request.search) return response({}, 400);
    return response({ events });
  };
  await assert.rejects(run(cli(out), route), /journal.*truncated.*--symbol/i);
  assert.equal(calls.length, 2);
  assert.deepEqual(await readdir(out), []);
});

test('splits long ranges into non-overlapping requests and accepts an explicit anchor symbol', async (t) => {
  const { out, calls, run } = await fixture(t);
  const timeLimit = '2026-12-14T03:00:00.000Z';
  await run(cli(out, '--through', timeLimit, '--symbol', symbol), (request) => request.pathname.endsWith('/journal')
    ? response({ events: [], nextCursor: null })
    : response({ list: [], nextPageCursor: '' }));
  for (const kind of ['executions', 'closed-pnl']) {
    const bounds = calls.filter((entry) => entry.searchParams.get('kind') === kind)
      .map(({ searchParams }) => ['startTime', 'endTime'].map((key) => Number(searchParams.get(key))));
    assert.equal(bounds.length, 2);
    assert.ok(bounds.every(([from, to]) => to - from < 7 * 86400_000));
    assert.equal(bounds[0][0], Date.parse(start));
    assert.equal(bounds[0][1] + 1, bounds[1][0]);
    assert.equal(bounds[1][1] + 1, Date.parse(timeLimit));
  }
});

test('rejects repeated Bybit cursors or duplicate execution identities before writing the report', async (t) => {
  for (const mode of ['cursor', 'id']) {
    const { out, accept, run } = await fixture(t);
    await assert.rejects(run(cli(out), (request) => {
      if (request.pathname.endsWith('/journal')) return response({ events: [accept], nextCursor: null });
      if (request.searchParams.get('kind') === 'closed-pnl') return response({ list: [], nextPageCursor: '' });
      const secondPage = request.searchParams.has('cursor');
      return response({
        list: [secondPage && mode === 'cursor' ? { ...fill, execId: 'different-id' } : fill],
        nextPageCursor: secondPage && mode === 'id' ? '' : 'repeat-me',
      });
    }), /duplicate|repeated/i);
    assert.deepEqual(await readdir(out), []);
  }
});

test('rejects an insecure remote origin and timestamps without offsets', async (t) => {
  const { out, run } = await fixture(t);
  await assert.rejects(run(cli(out), assert.fail, { COZY_MCP_TOKEN: token, COZY_API_ORIGIN: 'http://example.test' }), /HTTPS|loopback/i);
  await assert.rejects(run(cli(out).map((value) => value === start ? '2026-12-06T02:43:48' : value), assert.fail), /time zone|offset/i);
});
