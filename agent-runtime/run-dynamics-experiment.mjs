import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createCodexDecisionTransport } from './codex-session-observer.mjs';
import { createDynamicsCandleReader } from './decisions/dynamics-candles.mjs';
import { createDynamicsReadClient, replayDynamicsSnapshot, runDynamicsExperiment } from './decisions/dynamics-experiment.mjs';

const usage = `Usage:
  node --env-file=PATH agent-runtime/run-dynamics-experiment.mjs [--agent-id UUID] [--cycles 5] [--preset]
  node agent-runtime/run-dynamics-experiment.mjs --snapshot PATH [--as-of ISO] [--preset]

Read-only experiment. COZY_AGENT_ID selects the published algorithm when --agent-id is omitted.
The default uses Codex to compile once and rank multiple verified candidates. --preset uses local rules only.`;

async function main(args) {
  const { values } = parseArgs({ args, options: {
    'agent-id': { type: 'string' }, cycles: { type: 'string' }, snapshot: { type: 'string' },
    'as-of': { type: 'string' }, preset: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(usage); return; }
  if (values.snapshot ? values.cycles !== undefined || values['agent-id'] !== undefined : values['as-of'] !== undefined) {
    throw new Error('Use either a live market experiment or a saved snapshot replay');
  }
  const { COZY_AGENT_ID, COZY_API_ORIGIN = 'http://localhost:8080', COZY_MCP_TOKEN: token,
    COZY_CODEX_COMMAND: codexCommand, COZY_CODEX_MODEL: model, COZY_CODEX_EFFORT: effort } = process.env;
  delete process.env.COZY_MCP_TOKEN;
  const readCandles = createDynamicsCandleReader({ origin: COZY_API_ORIGIN });
  const createModel = ({ phase, instructions, outputSchema, onUsage }) => createCodexDecisionTransport({
    instructions, outputSchema, onUsage, codexCommand, model, effort, ephemeral: true,
    timeoutMs: phase === 'compile' ? 45_000 : 15_000,
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (values.snapshot) {
      const input = await readFile(values.snapshot, 'utf8');
      const asOf = values['as-of'];
      const nowMs = asOf === undefined ? undefined : Date.parse(asOf);
      if (asOf !== undefined && (!Number.isSafeInteger(nowMs) || !/(?:Z|[+-]\d{2}:\d{2})$/u.test(asOf))) {
        throw new Error('Use an ISO timestamp with an explicit time zone for --as-of');
      }
      const result = await replayDynamicsSnapshot(JSON.parse(input), {
        nowMs, usePreset: values.preset, createModel, readCandles, signal: controller.signal,
      });
      console.log(JSON.stringify({ event: 'replay', originalBytes: Buffer.byteLength(input), ...result }));
      return;
    }
    if (values.cycles !== undefined && !/^[1-9]\d{0,2}$/u.test(values.cycles)) throw new Error('Use --cycles 1–120');
    const agentId = values['agent-id'] ?? COZY_AGENT_ID;
    const client = createDynamicsReadClient({ agentId, origin: COZY_API_ORIGIN, token });
    const result = await runDynamicsExperiment({ agentId, client, cycles: Number(values.cycles ?? 5),
      usePreset: values.preset, signal: controller.signal, createModel, readCandles,
      onEvent: (event) => console.log(JSON.stringify(event)),
    });
    console.log(JSON.stringify({ event: 'summary', ...result }));
    if (result.status !== 'completed') process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(error?.code?.startsWith('CODEX_') ? `Dynamics experiment model failed (${error.code})` : error?.message ?? 'Dynamics experiment failed');
  process.exitCode = 1;
}
