import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadPineConfig } from './config.mjs';

const agentId = 'c8125fe0-0837-496d-8a24-6fd8cf4e5614';
const values = (size) => Object.fromEntries(Array.from({ length: size }, (_, i) => [`in_${i}`, i]));

async function localPineConfig(t, inputs) {
  const dir = await mkdtemp(join(tmpdir(), 'cozy-pine-inputs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'pine-local.json');
  const declarations = Object.values(inputs).map((value, i) => {
    const type = typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? 'int' : value.startsWith('#') ? 'color' : 'timeframe';
    return `param${i} = input.${type}(${type === 'color' ? value : JSON.stringify(value)})`;
  });
  const source = ['//@version=6', 'indicator("Inputs")', ...declarations, 'plot(param0)'].join('\n');
  await writeFile(join(dir, 'case.pine'), source);
  await writeFile(path, JSON.stringify({
    schemaVersion: 1,
    indicators: [{ id: 'inputs', name: 'Inputs', plotId: 'Plot', timeframe: '5m', sourceFile: 'case.pine', inputs }],
    agents: [{ id: agentId, screeners: [{ indicators: ['inputs'] }] }],
  }));
  return path;
}

test('a local Pine config retains 100 overrides, including zero, false, empty timeframe and color alpha', async (t) => {
  const inputs = { ...values(100), in_1: false, in_2: '', in_99: '#A0B1C280' };
  const config = await loadPineConfig(await localPineConfig(t, inputs));
  const [{ definition }] = config.agents.get(agentId).get(null);
  assert.deepEqual(definition.inputs, inputs);
});

test('a local Pine config rejects 101 overrides at the input boundary', async (t) => {
  const path = await localPineConfig(t, values(101));
  await assert.rejects(loadPineConfig(path), /At most 100 Pine input overrides/);
});
