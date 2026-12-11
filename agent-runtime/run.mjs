import { AgentRuntime } from './runtime.mjs';
import { prepareRuntimeLaunch, readRuntimeArguments, RuntimeLaunchError } from './runtime-launch.mjs';
import { createUsageMeter } from './decisions/usage.mjs';

let launch;
try {
  const { connectionCheck, dynamicsRules, minutes, requireFlat, strategyPlanPath } = readRuntimeArguments(process.argv.slice(2));
  const usage = createUsageMeter({ multipleThreads: true });
  const compileUsage = createUsageMeter();
  let attempts = 0, compileAttempts = 0;
  const decisionOptions = minutes === undefined && !dynamicsRules ? undefined : {
    onUsage(event) {
      if (minutes !== undefined) usage.accept(event);
    },
    onModelAttempt() { attempts++; },
    ...(dynamicsRules && {
      onCompileAttempt() { compileAttempts++; }, onCompileUsage(event) { compileUsage.accept(event); },
    }),
  };
  launch = await prepareRuntimeLaunch(process.env, { connectionCheck, dynamicsRules, requireFlat, strategyPlanPath, decisionOptions });
  if (connectionCheck) {
    try { await launch.adapter.broker.close?.(); } finally { await launch.store.close(); }
    console.log('Cozy and the saved Bybit account were verified. No trading loop was started.');
  } else {
    const runtime = new AgentRuntime({ ...launch, log: console.error, logTradeTiming: dynamicsRules,
      entryWindowMs: minutes === undefined ? undefined : minutes * 60_000,
      onWindowEnd({ startedAt, endsAt }) {
        console.log(JSON.stringify({ event: 'entry-window-ended', startTime: new Date(startedAt).toISOString(), endTime: new Date(endsAt).toISOString(),
          attempts, modelUsage: usage.summary(attempts),
          ...(dynamicsRules && { compileAttempts, compilerModelUsage: compileUsage.summary(compileAttempts) }),
          protectiveExitsContinue: true }));
      },
    });
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void runtime.close().catch(() => {
        process.exitCode = 1;
        console.error('Cozy runtime shutdown failed');
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    if (launch.flatStartVerified) console.log(JSON.stringify({ event: 'flat-start-verified', agentId: launch.agentId }));
    if (launch.dynamicsRules) console.log(JSON.stringify({ event: 'dynamics-rules-ready', agentId: launch.agentId,
      revision: launch.dynamicsRuleRevision, compileAttempts, compilerModelUsage: compileUsage.summary(compileAttempts) }));
    const window = runtime.start();
    if (window) console.log(JSON.stringify({ event: 'entry-window-started', agentId: launch.agentId,
      startTime: new Date(window.startedAt).toISOString(), endTime: new Date(window.endsAt).toISOString() }));
  }
} catch (error) {
  try { await launch?.store.close(); } catch { /* Do not expose a local state path or adapter error. */ }
  console.error(error instanceof RuntimeLaunchError ? error.message :
    'Cozy runtime startup failed. Check the adapter, API origin and private state directory.');
  process.exitCode = 1;
}
