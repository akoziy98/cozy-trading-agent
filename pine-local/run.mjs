import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createCandleSource } from './candles.mjs';
import { loadPineConfig } from './config.mjs';
import { createPineEngine } from './engine-client.mjs';
import { startPineServer } from './server.mjs';
import { createPineService } from './service.mjs';
import { createWorkspacePineCatalog, WORKSPACE_REFRESH_MS } from './workspace-pine.mjs';
import { isCozyProfileToken, readCozyOrigin } from '../agent-runtime/cozy-credentials.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--config')) {
  console.error('Use --config <path-to-local-pine.json>');
  process.exitCode = 2;
} else {
  let source, engine, server, stop, workspaceCatalog, refreshTimer;
  let needsProfileToken = false;
  try {
    const config = await loadPineConfig(resolve(args[1] ?? '.cozy/pine-local.json'));
    let origin = config.origin;
    if (config.workspaceReferences.length) {
      const token = process.env.COZY_MCP_TOKEN;
      needsProfileToken = !isCozyProfileToken(token);
      if (needsProfileToken) throw new Error('Missing Cozy profile token');
      // The profile credential's configured origin wins over the binding file.
      origin = readCozyOrigin(process.env.COZY_API_ORIGIN ?? origin);
      workspaceCatalog = createWorkspacePineCatalog({ origin, token, references: config.workspaceReferences });
    }
    const bundle = await stat(config.engineBundle);
    if (!bundle.isFile() || bundle.size === 0) throw new Error('The local Pine engine build is missing');
    source = createCandleSource({ origin });
    engine = createPineEngine({ bundlePath: config.engineBundle });
    server = await startPineServer({ service: createPineService({ config, candleSource: source, engine, workspaceCatalog }), endpointFile: config.endpointFile });
    if (workspaceCatalog) {
      const refresh = () => { void workspaceCatalog.refresh(); };
      refresh();
      refreshTimer = setInterval(refresh, WORKSPACE_REFRESH_MS).unref();
    }
    console.log('Cozy local Pine is ready on loopback. Calculations start when an observer asks for them.');
    await new Promise((release) => {
      stop = release;
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  } catch (error) {
    const hint = error.code === 'EEXIST' ? 'The endpoint file already exists. Stop the other Pine process or clean up its stale endpoint.'
      : needsProfileToken ? 'Workspace indicators require the existing Cozy profile token in COZY_MCP_TOKEN.'
        : 'Check the local config, indicator files and compiled engine. No exchange credentials are required here.';
    console.error(`Could not start Cozy local Pine. ${hint}`);
    process.exitCode = 1;
  } finally {
    clearInterval(refreshTimer);
    workspaceCatalog?.close();
    if (stop) {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
    await Promise.allSettled([server?.close(), source?.close(), engine?.close()]);
  }
}
