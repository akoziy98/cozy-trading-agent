import { createCodexObserver } from './codex-session-observer.mjs';
import { runSessionObserver } from './session-observer.mjs';
import { createStrategyPineReader } from '../pine-local/strategy-pine.mjs';

const args = process.argv.slice(2);
const maxCycles = args.length === 0 ? Infinity : Number(args[1]);
if (args.length && (args.length !== 2 || args[0] !== '--cycles' ||
    !Number.isSafeInteger(maxCycles) || maxCycles < 1 || maxCycles > 30)) {
  console.error('Use --cycles with a whole number from 1 to 30');
  process.exitCode = 2;
} else {
  const {
    COZY_API_ORIGIN: origin = 'http://localhost:8080', COZY_AGENT_ID: agentId, COZY_MCP_TOKEN: token,
    COZY_CODEX_THREAD_ID: threadId, COZY_CODEX_COMMAND: codexCommand,
    COZY_PINE_ENDPOINT_FILE: pineEndpointFile,
  } = process.env;
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  const signal = maxCycles === Infinity ? stop.signal : AbortSignal.any([stop.signal, AbortSignal.timeout(240_000)]);
  let model;
  let readStrategyPine;
  let pinePolicy = Boolean(pineEndpointFile);
  let selectedThread = threadId;
  const observer = {
    async decide(input, turnSignal) {
      if (!pinePolicy && (input.pine || input.screeners.some(({ pineSelection }) => pineSelection))) {
        pinePolicy = true;
        selectedThread = model?.threadId ?? selectedThread;
        await model?.close();
        model = undefined;
      }
      model ??= createCodexObserver({ threadId: selectedThread, codexCommand, localPine: pinePolicy });
      try {
        return await model.decide(input, turnSignal);
      } catch (error) {
        if (error?.code !== 'CODEX_SESSION_CLOSED' || turnSignal.aborted) throw error;
        selectedThread = model.threadId ?? selectedThread;
        await model.close();
        model = undefined;
        throw new Error('The local Codex connection will be reopened on the next check');
      }
    },
  };
  try {
    readStrategyPine = createStrategyPineReader({ origin, agentId, token });
    const readPine = pineEndpointFile
      ? (await import('../pine-local/client.mjs')).createLocalPineReader({ endpointFile: pineEndpointFile })
      : undefined;
    const { observations } = await runSessionObserver({
      origin, agentId, token, observer, readPine, readStrategyPine, maxCycles, signal, log: console.log,
    });
    console.log(`Session observation finished with ${observations} journal entries.`);
    if (maxCycles !== Infinity && observations < maxCycles && !stop.signal.aborted) process.exitCode = 1;
  } catch (error) {
    console.error('Could not run Cozy observation. Check the Codex login, agent mode and Cozy observation access.');
    if (error?.code === 'CODEX_BUSY') console.error('The selected Codex session is busy.');
    process.exitCode = 1;
  } finally {
    await Promise.allSettled([model?.close(), readStrategyPine?.close()]);
  }
}
