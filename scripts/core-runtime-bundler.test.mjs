import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCoreRuntimeBundler, createGenerationPathsPlugin, createGenerationWorkerPathsPlugin } from './core-runtime-bundler.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const coreRoot = join(repoRoot, 'apps', 'core');
const requireFromCore = createRequire(join(coreRoot, 'package.json'));

function loadHook(plugin) {
  const hooks = [];
  plugin.setup({ onLoad: (options, callback) => hooks.push({ options, callback }) });
  assert.equal(hooks.length, 1);
  return hooks[0].callback;
}

function firstUrl(contents) {
  const match = contents.match(/new URL\(("(?:[^"\\]|\\.)*"),\s*import\.meta\.url\)/u);
  assert.notEqual(match, null);
  return JSON.parse(match[1]);
}

test('the shared paths owner retains generation defaults and addresses the same assets from the private library', () => {
  const generation = join(coreRoot, 'dist', 'development-executable');
  const production = loadHook(createGenerationPathsPlugin(coreRoot))({ path: join(coreRoot, 'src', 'composition', 'paths.ts') });
  assert.equal(firstUrl(production.contents), '../');
  assert.equal(resolve(fileURLToPath(new URL(firstUrl(production.contents), pathToFileURL(join(generation, 'core', 'main.mjs'))))), generation);
  const privateLoad = loadHook(createGenerationPathsPlugin(coreRoot, '../../dist/development-executable/'));
  const measurement = privateLoad({ path: join(coreRoot, 'src', 'composition', 'paths.ts') });
  const library = join(coreRoot, 'performance', 'build', 'source-runtime.mjs');
  assert.equal(resolve(fileURLToPath(new URL(firstUrl(measurement.contents), pathToFileURL(library)))), generation);
  assert.match(measurement.contents, /new URL\("\.\.\/\.\.\/dist\/development-executable\/package\.json", import\.meta\.url\)/u);
  assert.equal(privateLoad({ path: join(coreRoot, 'other', 'composition', 'paths.ts') }), undefined);
});

test('all relocated worker constructors retain their body and resolve to the existing generation workers', () => {
  const generation = join(coreRoot, 'dist', 'development-executable');
  const library = join(coreRoot, 'performance', 'build', 'source-runtime.mjs');
  const load = loadHook(createGenerationWorkerPathsPlugin(coreRoot, library, generation));
  for (const [directory, source, worker] of [
    ['context', 'context-worker-pool.ts', 'context-worker-entry.js'],
    ['source-evidence', 'office-worker-pool.ts', 'office-worker-entry.js'],
    ['source-evidence', 'windows-office-worker-pool.ts', 'office-worker-entry.js'],
  ]) {
    const path = join(coreRoot, 'src', 'modules', directory, source);
    const original = readFileSync(path, 'utf8');
    const generated = load({ path });
    const target = firstUrl(generated.contents);
    assert.equal(fileURLToPath(new URL(target, pathToFileURL(library))), join(generation, 'core', 'worker', worker));
    assert.equal(generated.contents.replace(`new URL(${JSON.stringify(target)}, import.meta.url)`, `new URL('./worker/${worker}', import.meta.url)`), original);
  }
  assert.equal(load({ path: join(coreRoot, 'other', 'context-worker-pool.ts') }), undefined);
});

test('production and measurement fingerprint paths read the actual relocated generation assets', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'sapilume-runtime-contract-paths-')));
  try {
    const generation = join(directory, 'dist', 'development-executable');
    const assets = [
      'core/capability-runtime/quickjs-child-entry.blob',
      'core/capability-runtime/quickjs-child-entry.cjs',
      'core/capability-runtime/capability_exit.node',
      'build/Release/secure_files.node',
    ];
    for (const asset of assets) {
      const target = join(generation, asset);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(coreRoot, 'dist', 'development-executable', asset), target);
    }
    for (const [output, relativeRoot] of [
      [join(generation, 'core', 'contract-probe.mjs'), '../'],
      [join(directory, 'performance', 'build', 'contract-probe.mjs'), '../../dist/development-executable/'],
    ]) {
      const generated = loadHook(createGenerationPathsPlugin(coreRoot, relativeRoot))({ path: join(coreRoot, 'src', 'composition', 'paths.ts') });
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, generated.contents);
      const paths = await import(pathToFileURL(output).href);
      assert.equal(paths.capabilityRuntimeContractFiles.length, assets.length);
      for (const [index, path] of paths.capabilityRuntimeContractFiles.entries()) {
        assert.deepEqual(readFileSync(path), readFileSync(join(coreRoot, 'dist', 'development-executable', assets[index])));
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('worker relocation rejects missing or ambiguous source bindings instead of falling back', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-worker-binding-'));
  try {
    const source = join(directory, 'src', 'modules', 'context', 'context-worker-pool.ts');
    mkdirSync(dirname(source), { recursive: true });
    const load = loadHook(createGenerationWorkerPathsPlugin(directory, join(directory, 'library.mjs'), join(directory, 'generation')));
    for (const content of ['export const wrong = true;', "new URL('./worker/context-worker-entry.js', import.meta.url);\n".repeat(2)]) {
      writeFileSync(source, content);
      assert.throws(() => load({ path: source }), /DEVELOPMENT_EXECUTABLE_WORKER_BINDING_CHANGED/u);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the shared bundler builds an ordinary ESM consumer and rejects a non-builtin external dependency', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-runtime-bundle-'));
  try {
    const { build } = requireFromCore('esbuild');
    const bundle = createCoreRuntimeBundler({ repoRoot, betterSqliteRoot: '', platform: process.platform, defaultSecureFilesRoot: directory, build });
    const entry = join(directory, 'entry.mjs');
    const output = join(directory, 'output.mjs');
    writeFileSync(entry, "export { basename } from 'node:path';\n");
    const result = await bundle(entry, output, './native');
    assert.equal(Object.values(result.metafile.outputs).length, 1);
    assert.equal((await import(pathToFileURL(output).href)).basename('/a/b'), 'b');

    writeFileSync(entry, "export { value } from 'forbidden-external';\n");
    await assert.rejects(
      bundle(entry, output, './native', [
        {
          name: 'fixed-external-fixture',
          setup(api) {
            api.onResolve({ filter: /^forbidden-external$/ }, () => ({ path: 'forbidden-external', external: true }));
          },
        },
      ]),
      /DEVELOPMENT_EXECUTABLE_EXTERNAL_IMPORT/u,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('native binding relocation uses the supplied generation asset root without copying or loading an addon', async () => {
  // esbuild resolves /var to /private/var on macOS before the exact-owner hook.
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'sapilume-runtime-native-')));
  try {
    const nativeSource = join(directory, 'packages', 'agent-connector-bridge', 'src', 'secure-native-files.ts');
    mkdirSync(dirname(nativeSource), { recursive: true });
    writeFileSync(nativeSource, readFileSync(join(repoRoot, 'packages', 'agent-connector-bridge', 'src', 'secure-native-files.ts')));
    const entry = join(directory, 'entry.ts');
    writeFileSync(entry, "export { secureNativeFiles } from './packages/agent-connector-bridge/src/secure-native-files.js';\n");
    const output = join(directory, 'performance', 'build', 'library.mjs');
    const generation = join(directory, 'dist', 'generation');
    const { build } = requireFromCore('esbuild');
    const bundle = createCoreRuntimeBundler({
      repoRoot: directory,
      betterSqliteRoot: '',
      platform: process.platform,
      defaultSecureFilesRoot: generation,
      build,
    });
    const result = await bundle(entry, output, '../../dist/generation/native');
    assert.equal(Object.keys(result.metafile.inputs).filter((path) => resolve(path) === nativeSource).length, 1);
    const target = readFileSync(output, 'utf8').match(/\brequire\w*\("(.*?\/build\/Release\/secure_files\.node)"\)/u)?.[1];
    assert(target);
    assert.equal(resolve(dirname(output), target), join(generation, 'build', 'Release', 'secure_files.node'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
