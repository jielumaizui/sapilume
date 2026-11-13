import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCoreRuntimeBundler, createGenerationPathsPlugin, createGenerationWorkerPathsPlugin } from './core-runtime-bundler.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const expectedExports = ['FakePlatformAdapter', 'coreRuntimePlatformPolicyFor', 'openControlCenter', 'startCore'];

function regularFile(path) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`PERFORMANCE_RUNTIME_ASSET_INVALID: ${path}`);
}

/** Build a private measurement library against this build's existing generation assets. */
export async function buildPerformanceRuntime() {
  const coreRoot = join(repositoryRoot, 'apps', 'core');
  const generationRoot = join(coreRoot, 'dist', 'development-executable');
  const generationMetadata = lstatSync(generationRoot);
  if (!generationMetadata.isDirectory() || generationMetadata.isSymbolicLink()) throw new Error('PERFORMANCE_RUNTIME_GENERATION_INVALID');
  for (const asset of [
    'core/main.mjs',
    process.platform === 'darwin' ? 'core/database-checkpoint' : 'core/database-checkpoint-entry.js',
    'core/worker/context-worker-entry.js',
    'core/worker/office-worker-entry.js',
    ...['quickjs-child-entry.blob', 'quickjs-child-entry.cjs', 'quickjs-child-entry.cjs.map', 'capability_exit.node'].map(
      (name) => `core/capability-runtime/${name}`,
    ),
    'build/Release/secure_files.node',
    'native/better_sqlite3.node',
    `native/vec0${process.platform === 'win32' ? '.dll' : '.dylib'}`,
  ])
    regularFile(join(generationRoot, asset));

  const requireFromCore = createRequire(join(coreRoot, 'package.json'));
  const { build } = requireFromCore('esbuild');
  const bundle = createCoreRuntimeBundler({
    repoRoot: repositoryRoot,
    betterSqliteRoot: dirname(requireFromCore.resolve('better-sqlite3/package.json')),
    platform: process.platform,
    defaultSecureFilesRoot: generationRoot,
    build,
  });
  const outputRoot = join(coreRoot, 'performance', 'build');
  mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
  const outputMetadata = lstatSync(outputRoot);
  if (!outputMetadata.isDirectory() || outputMetadata.isSymbolicLink()) throw new Error('PERFORMANCE_RUNTIME_OUTPUT_INVALID');
  const output = join(outputRoot, 'source-runtime.mjs');
  const temporary = join(outputRoot, `.source-runtime-${randomUUID()}.mjs`);
  const corePackageRelative = `${relative(outputRoot, generationRoot).split(sep).join('/')}/`;
  const assetRelative = relative(outputRoot, join(generationRoot, 'native')).split(sep).join('/');
  let failed = false;
  let primary;
  try {
    const result = await bundle(join(coreRoot, 'performance', 'source-runtime-entry.ts'), temporary, assetRelative, [
      createGenerationPathsPlugin(coreRoot, corePackageRelative),
      createGenerationWorkerPathsPlugin(coreRoot, temporary, generationRoot),
    ]);
    const outputs = Object.values(result.metafile.outputs);
    if (outputs.length !== 1 || JSON.stringify([...outputs[0].exports].sort()) !== JSON.stringify(expectedExports)) {
      throw new Error('PERFORMANCE_RUNTIME_EXPORTS_INVALID');
    }
    regularFile(temporary);
    renameSync(temporary, output);
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch (cleanupError) {
      if (failed) throw new AggregateError([primary, cleanupError], 'performance runtime build and cleanup failed');
      throw cleanupError;
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await buildPerformanceRuntime();
