import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readContextBody, screenerName } from './agent-market-context.mjs';
import { isCozyProfileToken, readCozyOrigin } from './cozy-credentials.mjs';
import { CozyRateLimitError, rateLimitToolResult, readCozyRateLimit } from './cozy-rate-limit.mjs';
import { uuid } from './state.mjs';
import { candleDurations } from '../pine-local/candles.mjs';

export { isCozyProfileToken } from './cozy-credentials.mjs';

const revision = z.number().int().positive().max(2_147_483_647);
const agentId = z.string().regex(uuid);
const config = z.record(z.string(), z.unknown());
const pineIdentifier = z.string().min(1).max(200);
const pineCatalogMetadata = z.object({
  workspaceId: agentId,
  indicators: z.array(z.object({
    id: pineIdentifier,
    name: pineIdentifier,
    revision: z.number().int().nonnegative(),
    inputs: z.record(pineIdentifier, z.union([z.number(), z.boolean(), z.string().max(4096)])),
    showOnChart: z.boolean(),
    showInScreener: z.boolean(),
    screenerTimeframe: z.enum(Object.keys(candleDurations)),
    screenerPlotIds: z.array(pineIdentifier).max(200).nullable(),
  })),
});
const marketSymbol = z.string().regex(/^[A-Z0-9]{1,32}USDT$/);
const marketSelection = z.strictObject({ agentId, screener: screenerName.optional(),
  symbol: marketSymbol.optional(), offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional() }).refine(
  ({ symbol, offset, limit }) => symbol === undefined || (offset === undefined && limit === undefined),
  'Use either a symbol or paging.',
);
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const maxHistoryPoints = 200;
const count = z.int().nonnegative();
const volume = z.number().nonnegative();
const intervals = [1, 5, 15, 30, 60, 120, 240, 360, 480, 720, 1440].map(minutes => minutes * 60_000);
const historyRange = { symbol: marketSymbol, intervalMs: z.literal(intervals), startTimeMs: count, endTimeMs: count };
const frequencyPoint = z.strictObject({ T: count, n_peaks: count, market_din: count, time_delta_real: count,
  n_buy: count, n_sell: count, vol_buy: volume, vol_sell: volume, delta_mp: z.number() })
  .refine(row => row.market_din === row.n_peaks);
const liquidationPoint = z.strictObject({ T: count, Q_buy: volume, Q_sell: volume });

function alignedPoints({ startTimeMs, endTimeMs, intervalMs }) {
  return Math.floor(endTimeMs / intervalMs) - Math.ceil(startTimeMs / intervalMs) + 1;
}

class ProfileRequestError extends Error {}

function profileEndpoint(origin, token) {
  if (!isCozyProfileToken(token)) throw new Error('Invalid Cozy account connection');
  return `${readCozyOrigin(origin)}/api/users/v1`;
}

function summarizeAgent(agent) {
  return {
    id: agent.id, name: (agent.active ?? agent.draft)?.config?.name,
    mode: (agent.active ?? agent.draft)?.config?.mode,
    draftRevision: agent.draft?.revision, activeRevision: agent.active?.revision ?? null,
    tradeAllowed: agent.tradeAllowed === true, command: agent.command,
    runtime: agent.runtime, sessionLoop: agent.sessionLoop,
  };
}

export function createCozyProfileServer({ origin, token, fetchImpl = fetch }) {
  const endpoint = profileEndpoint(origin, token);
  const server = new McpServer({ name: 'cozy-trading-profile', version: '0.1.0' }, {
    instructions: 'Manage Cozy algorithms with the owner-issued account credential. Read the named algorithm before saving its draft. ' +
      'Only the owner can approve algorithm trading. Read actual runtime acknowledgements before describing a launch as running. ' +
      'This MCP cannot issue credentials, approve algorithms, sign Bybit requests or submit orders.',
  });

  async function request(signal, path, { method = 'GET', body, expectedRevision, history = false } = {}) {
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data?.includes(token)) throw new ProfileRequestError('Remove credentials from the Cozy request.');
    const resource = history ? '/agent-market/history' : '/agents';
    const response = await fetchImpl(endpoint + resource + path, {
      method, redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
        ...(data !== undefined && { 'Content-Type': 'application/json' }),
        ...(expectedRevision !== undefined && { 'If-Match': `"${expectedRevision}"` }) },
      ...(data !== undefined && { body: data }),
    });
    if (response.status === 429) throw await readCozyRateLimit(response, history || path.includes('/market-context') ? 'market' : 'api');
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) throw new ProfileRequestError('Cozy rejected the account credential or this action.');
      if (response.status === 409) throw new ProfileRequestError('Cozy could not apply the command. Read the current agent, revision and owner trading approval.');
      if (response.status === 400) throw new ProfileRequestError('Cozy rejected the supplied settings. Check the configuration contract.');
      throw new ProfileRequestError('Cozy account management is temporarily unavailable.');
    }
    const result = await readContextBody(response);
    if (!result || typeof result !== 'object' || 'token' in result || JSON.stringify(result).includes(token)) {
      throw new ProfileRequestError('Cozy returned an invalid account management result.');
    }
    return result;
  }

  function tool(name, description, schema, action, readonly = false) {
    server.registerTool(name, { description, inputSchema: schema,
      annotations: readonly ? readOnly : { ...readOnly, readOnlyHint: false, idempotentHint: false },
    }, async (input, { signal }) => {
      try {
        const result = await action(input, signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        if (error instanceof CozyRateLimitError) return rateLimitToolResult(error);
        return { isError: true, content: [{ type: 'text', text: error instanceof ProfileRequestError
          ? error.message : 'Cozy account management is temporarily unavailable.' }] };
      }
    });
  }

  function historyTool(name, description, route, window, point, extra = {}) {
    const fields = { ...historyRange, ...window };
    const input = z.strictObject(fields).refine(
      range => range.startTimeMs <= range.endTimeMs && alignedPoints(range) <= maxHistoryPoints,
      'Use an inclusive time range with at most 200 aligned points.',
    );
    const output = z.strictObject({ ...fields, ...extra, expectedPoints: count, missingPoints: count,
      rows: z.array(point).max(maxHistoryPoints) });
    tool(name, description, input, async (range, signal) => {
      const result = await request(signal, `/${route}?${new URLSearchParams(range)}`, { history: true });
      const parsed = output.safeParse(result);
      if (!parsed.success || Object.keys(range).some(key => result[key] !== range[key]) ||
          result.expectedPoints !== alignedPoints(range) || result.missingPoints !== result.expectedPoints - result.rows.length ||
          result.rows.some(({ T }, i, rows) => T < range.startTimeMs || T > range.endTimeMs ||
            T % range.intervalMs !== 0 || (i > 0 && T <= rows[i - 1].T))) {
        throw new ProfileRequestError('Cozy returned invalid market history.');
      }
      return parsed.data;
    }, true);
  }

  historyTool('cozy_frequency_history',
    'Read Market Dynamic (market_din) for one USDT symbol. Use integer milliseconds and inclusive UTC bounds, up to 200 aligned points. Missing rows are unknown.',
    'frequency', { lookbackMs: z.literal([10, 30, 60, 120, 180, 240, 300, 600, 900, 1800, 3600].map(s => s * 1000)) },
    frequencyPoint);
  historyTool('cozy_liquidation_history',
    'Read rolling liquidation totals by side and coverageStartMs for one USDT symbol. Use integer milliseconds and inclusive UTC bounds, up to 200 aligned points.',
    'liquidations', { rollingPeriodMs: z.literal([...intervals, 7 * 86_400_000]) },
    liquidationPoint, { coverageStartMs: count.nullable() });

  tool('cozy_list_agents', 'List algorithms in the connected Cozy account, with compact strategy and approval status.',
    z.strictObject({}), async (_, signal) => {
      const { agents, globalPause } = await request(signal, '');
      return { agents: agents.map(summarizeAgent), globalPause };
    }, true);
  tool('cozy_get_agent', 'Read an algorithm, its full draft and active configuration, and owner trading approval.',
    z.strictObject({ agentId }), ({ agentId: id }, signal) => request(signal, `/${id}`), true);
  tool('cozy_agent_market_context', 'Read live market data for an algorithm. Page through one named screener or request a symbol. This does not read positions or mint an observation ticket.',
    marketSelection, async ({ agentId: id, ...selection }, signal) => {
      const query = new URLSearchParams(Object.entries(selection).map(([key, value]) => [key, String(value)]));
      const result = await request(signal, `/${id}/market-context${query.size ? `?${query}` : ''}`);
      if (result.markets?.length) delete result.market; // The server also returns the first named slice for legacy clients.
      return result;
    }, true);
  tool('cozy_save_agent_draft', 'Create an algorithm or save a complete existing draft. For an update include its current draft revision. A new algorithm cannot trade until the owner approves it.',
    z.strictObject({ agentId: agentId.optional(), expectedRevision: revision.optional(), config }).refine(
      ({ agentId, expectedRevision }) => Boolean(agentId) === (expectedRevision !== undefined),
      'Provide the current expectedRevision only when updating an existing algorithm.',
    ), ({ agentId: id, expectedRevision, config: body }, signal) => request(signal, id ? `/${id}` : '', {
      method: id ? 'PUT' : 'POST', expectedRevision, body,
    }));
  tool('cozy_preview_agent_screener', 'Preview one exported Cozy screener without changing any settings or placing orders.',
    z.strictObject({ screenerConfig: config }), (body, signal) => request(signal, '/preview', { method: 'POST', body }), true);
  tool('cozy_read_workspace_layouts', 'Read widget layouts and screener settings. Read current widget and workspace versions before moving or configuring a widget.',
    z.strictObject({}), (_, signal) => request(signal, '/profile-config'), true);
  tool('cozy_list_workspace_pine_indicators', 'List the saved custom Pine indicator names, input settings, and display options for a workspace. Omits Pine source code.',
    z.strictObject({ workspaceId: agentId }), async ({ workspaceId }, signal) => {
      const response = await request(signal, `/profile-config/workspaces/${workspaceId}/pine-indicators`);
      const catalog = pineCatalogMetadata.safeParse(response);
      if (!catalog.success || catalog.data.workspaceId !== workspaceId) {
        throw new ProfileRequestError('Cozy returned an invalid Pine indicator catalog.');
      }
      return catalog.data;
    }, true);
  tool('cozy_update_workspace_widget', 'Move or resize an existing widget, or replace its supported controls with exported screener settings. Both updatedAt values are required. No account or order settings are modified.',
    z.strictObject({ workspaceId: agentId, widgetId: agentId,
      expectedWidgetUpdatedAt: z.iso.datetime(), expectedWorkspaceUpdatedAt: z.iso.datetime(),
      position: z.strictObject({ x: z.number().nonnegative().optional(), y: z.number().nonnegative().optional(),
        width: z.number().positive().optional(), height: z.number().positive().optional() }).optional(),
      screenerConfig: config.optional(),
    }).refine(({ position, screenerConfig }) => Boolean(position || screenerConfig), 'Provide a position or screener configuration.'),
    ({ workspaceId, widgetId, ...body }, signal) => request(signal,
      `/profile-config/workspaces/${workspaceId}/widgets/${widgetId}`, { method: 'PATCH', body }));
  tool('cozy_agent_command', 'Request apply, enable, pause or stop for an algorithm. Trading requires owner approval. A stored command does not mean a running executor.',
    z.strictObject({ agentId, action: z.enum(['apply', 'enable', 'pause', 'stop']), expectedRevision: revision.optional() })
      .refine(({ action, expectedRevision }) => !['apply', 'enable'].includes(action) || expectedRevision !== undefined,
        'An apply or enable command requires expectedRevision.'),
    async ({ agentId: id, ...body }, signal) => {
      const { agent } = await request(signal, `/${id}/command`, { method: 'POST', body });
      return { agent: summarizeAgent(agent), execution: 'unconfirmed' };
    });
  tool('cozy_agent_journal', 'Read recent events for one algorithm. Limit returned events to avoid loading unnecessary history.',
    z.strictObject({ agentId, limit: z.number().int().positive().max(50).default(10) }),
    async ({ agentId: id, limit }, signal) => {
      const { events } = await request(signal, `/${id}/journal`);
      return { events: events.slice(0, limit) };
    }, true);

  return server;
}
