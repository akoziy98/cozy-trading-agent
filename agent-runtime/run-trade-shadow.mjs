import { createCodexDecisionTransport } from './codex-session-observer.mjs';
import { createDecisionCore, decisionInstructions, decisionOutputSchema, recheckEntry, validateDecision } from './decisions/decision-core.mjs';
import { runTradeShadow } from './decisions/shadow.mjs';

const args = process.argv.slice(2);
const minutes = args.length === 0 ? 60 : Number(args[1]);
if (args.length && (args.length !== 2 || args[0] !== '--minutes' || !/^\d{1,2}$/.test(args[1]) ||
    !Number.isInteger(minutes) || minutes < 1 || minutes > 60)) {
  console.error('Use --minutes with a whole number from 1 to 60');
  process.exitCode = 2;
} else {
  const { COZY_AGENT_ID: agentId, COZY_API_ORIGIN: origin = 'http://localhost:8080', COZY_MCP_TOKEN: token,
    COZY_CODEX_COMMAND: codexCommand, COZY_CODEX_MODEL: model, COZY_CODEX_EFFORT: effort } = process.env;
  delete process.env.COZY_MCP_TOKEN;
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const result = await runTradeShadow({ agentId, origin, token, signal: stop.signal, durationMs: minutes * 60_000,
      core: createDecisionCore(), validate: validateDecision, recheck: recheckEntry,
      createModel({ onUsage }) {
        return createCodexDecisionTransport({ instructions: decisionInstructions, outputSchema: decisionOutputSchema,
          onUsage, model, effort, codexCommand });
      },
      onStatus(value) { console.log(JSON.stringify(value)); },
    });
    console.log(JSON.stringify({ event: 'summary', ...result }));
    if (result.status !== 'completed') process.exitCode = 1;
  } catch {
    console.error('Could not start the read-only trade measurement. Check the Cozy profile, published trade algorithm and local Codex login.');
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
