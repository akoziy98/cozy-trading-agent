import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const defaultBundlePath = join(root, '.cozy', 'pine-engine.cjs');
const defaultEngineSource = resolve(root, '..', 'frontend-app', 'pine-runtime');
const pinetsDigest = '10ce70bc011c9b53f773dac0b3ff616d501f5f3053178a8cc8f59bec7042785d';

/** Local development build. Neither this artifact nor frontend sources are published by this command. */
export async function buildPineEngine({ sourceDir = process.env.COZY_PINE_ENGINE_SOURCE || defaultEngineSource,
  bundlePath = defaultBundlePath } = {}) {
  const runtime = resolve(sourceDir);
  const outfile = resolve(bundlePath);
  const sourceRequire = createRequire(join(runtime, 'package.json'));
  let esbuild, pinets;
  try {
    esbuild = sourceRequire('esbuild');
    pinets = sourceRequire.resolve('pinets');
  } catch {
    throw new Error('Install dependencies in the existing Cozy frontend-app/pine-runtime checkout before building the local engine.');
  }
  const bytes = await readFile(pinets);
  if (createHash('sha256').update(bytes).digest('hex') !== pinetsDigest) {
    throw new Error('The local PineTS v0.14.0 artifact did not pass the runtime’s source-build integrity check.');
  }

  const adjacent = (...parts) => JSON.stringify(join(runtime, '..', 'src', 'modules', 'PineScript', ...parts));
  const local = (...parts) => JSON.stringify(join(runtime, 'src', ...parts));
  const result = await esbuild.build({
    stdin: {
      contents: `export { PineSessionEngine } from ${local('session.ts')};
export { executionKeyId } from ${adjacent('contracts.ts')};
export { isPineWorkerCommand, isPineResult, sanitizePineError } from ${adjacent('runtime', 'worker-protocol.ts')};
export { PINE_POC_TEMPLATES } from ${adjacent('runtime', 'poc-templates.ts')};`,
      loader: 'ts', resolveDir: runtime, sourcefile: 'cozy-local-pine-engine.ts',
    },
    bundle: true, alias: { pinets }, platform: 'node', format: 'cjs', target: 'node24',
    legalComments: 'inline', outfile, write: false, absWorkingDir: runtime, logLevel: 'silent',
    banner: { js: '/* Locally generated Cozy Pine engine. Includes PineTS v0.14.0 with the Cozy request-context budget patch (AGPL-3.0-only). Not a release artifact. */' },
  });
  await mkdir(dirname(outfile), { recursive: true, mode: 0o700 });
  const temporary = `${outfile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, result.outputFiles[0].contents, { flag: 'wx', mode: 0o600 });
    await rename(temporary, outfile);
  } finally { await rm(temporary, { force: true }); }
  return outfile;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 4) {
    console.error('Use node pine-local/engine-build.mjs [pine-runtime-directory] [bundle-path]');
    process.exitCode = 2;
  } else {
    try { await buildPineEngine({ sourceDir: process.argv[2], bundlePath: process.argv[3] });
      console.log('Built the local Pine engine.');
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Could not build the local Pine engine.');
      process.exitCode = 1;
    }
  }
}
