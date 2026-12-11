import { writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { isCozyProfileToken, readCozyOrigin } from './cozy-credentials.mjs';
import { buildStrategyPreparation, readStrategySpec } from './decisions/strategy-preparation.mjs';
import { uuid } from './state.mjs';

try {
  const { values: { spec, output } } = parseArgs({ options: { spec: { type: 'string' }, output: { type: 'string' } } });
  if (!spec || !output || !isAbsolute(spec) || !isAbsolute(output)) {
    throw new Error('Use --spec /absolute/path --output /absolute/path.');
  }
  const { COZY_AGENT_ID: agentId, COZY_MCP_TOKEN: token } = process.env;
  if (!uuid.test(agentId ?? '') || !isCozyProfileToken(token)) {
    throw new Error('Set COZY_AGENT_ID and load the Cozy profile token from profile.env.');
  }
  const origin = readCozyOrigin(process.env.COZY_API_ORIGIN ?? 'http://localhost:8080');
  const reviewedSpec = await readStrategySpec(spec);
  const response = await fetch(`${origin}/api/agent/v1/agents/${agentId}`, {
    headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error('Could not read the active Cozy strategy for preparation.');
  const { agent } = await response.json();
  if (agent?.id !== agentId || !agent.active || agent.active.config?.mode !== 'trade') {
    throw new Error('Apply the reviewed trading strategy in Cozy before preparing a run.');
  }
  const { revision, config } = agent.active;
  const plan = buildStrategyPreparation(reviewedSpec, { agentId, revision, config });
  await writeFile(output, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ revision, metrics: plan.metrics, historySamples: plan.historySamples }));
} catch (error) {
  console.error(error?.code === 'EEXIST' ? 'The output plan already exists. Choose a new file for this revision.' : error.message);
  process.exitCode = 1;
}
