import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCozySessionServer } from './cozy-mcp.mjs';
import { createCozyProfileServer, isCozyProfileToken } from './profile-mcp.mjs';

try {
  const {
    COZY_API_ORIGIN: origin,
    COZY_AGENT_ID: agentId,
    COZY_MCP_TOKEN: token,
    COZY_MCP_MODE: mode,
    COZY_MCP_BYBIT_ENVIRONMENT: legacyEnvironment,
    COZY_MCP_BYBIT_API_KEY: apiKey,
    COZY_MCP_BYBIT_API_SECRET: apiSecret,
  } = process.env;
  if (mode !== undefined && mode !== 'profile' && mode !== 'observation') throw new Error('Invalid Cozy MCP mode');
  if (isCozyProfileToken(token) && mode !== 'observation') {
    const server = createCozyProfileServer({ origin: origin ?? 'http://localhost:8080', token });
    await server.connect(new StdioServerTransport());
  } else {
    if (mode === 'profile') throw new Error('Cozy profile mode requires an account token');
    const environment = 'mainnet';
    if (legacyEnvironment !== undefined && legacyEnvironment !== environment) {
      throw new Error('Local Cozy MCP uses Bybit Mainnet only');
    }
    let bybit;
    if (apiKey !== undefined || apiSecret !== undefined) {
      if (!apiKey || !apiSecret) throw new Error('Incomplete optional Bybit read-only configuration');
      const { createBybitObserver } = await import('./bybit-observe.mjs');
      bybit = { environment, ...createBybitObserver({ environment, apiKey, apiSecret }) };
    }
    const server = createCozySessionServer({ origin: origin ?? 'http://localhost:8080', agentId, token, bybit });
    await server.connect(new StdioServerTransport());
  }
} catch {
  console.error('Cozy MCP could not start. Check the local connection settings and token.');
  process.exitCode = 1;
}
