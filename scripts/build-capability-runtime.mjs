import { builtinModules, createRequire } from 'node:module';
import { copyFileSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { quickJsChildV8Flags } from '../apps/core/dist/adapters/capability-runtime/quickjs-contract.js';

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'core');
const requireFromCore = createRequire(join(coreRoot, 'package.json'));
const { build } = requireFromCore('esbuild');
const output = join(coreRoot, 'dist', 'adapters', 'capability-runtime');
const nativeRoot = join(coreRoot, 'src', 'adapters', 'capability-runtime', 'native');
const native = spawnSync(process.execPath, [requireFromCore.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--directory', nativeRoot], {
  cwd: coreRoot,
  env: process.env,
  stdio: 'inherit',
  timeout: 120_000,
});
if (native.error !== undefined) throw native.error;
if (native.status !== 0) throw new Error(`CAPABILITY_EXIT_BUILD_FAILED: ${native.status}, ${native.signal}`);
copyFileSync(join(nativeRoot, 'build', 'Release', 'capability_exit.node'), join(output, 'capability_exit.node'));

const loader = join(dirname(requireFromCore.resolve('@jitl/quickjs-wasmfile-release-sync/package.json')), 'dist', 'emscripten-module.mjs');
let builtinBindings = 0;
// Keep the exact trusted source/map as the snapshot build input and debugging artifact.
// No request, generated program, guest runtime/context or guest result exists at build time.
const result = await build({
  entryPoints: [join(coreRoot, 'src', 'adapters', 'capability-runtime', 'quickjs-snapshot-entry.ts')],
  outfile: join(output, 'quickjs-child-entry.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  packages: 'bundle',
  banner: { js: "let __sapilumeModuleUrl = require('node:url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__sapilumeModuleUrl' },
  sourcemap: 'linked',
  legalComments: process.platform === 'win32' ? 'inline' : 'none',
  charset: 'utf8',
  metafile: true,
  logLevel: 'silent',
  plugins: [
    {
      name: 'trusted-snapshot-node-module',
      setup(builder) {
        // Node snapshots have no dynamic import callback. Bind only this pinned
        // loader's builtin import; esbuild preserves its asynchronous boundary.
        builder.onResolve({ filter: /^node:module$/ }, (args) => {
          if (args.kind !== 'dynamic-import') return undefined;
          if (args.importer !== loader) throw new Error('CAPABILITY_SNAPSHOT_DYNAMIC_IMPORT_OWNER_CHANGED');
          builtinBindings += 1;
          return { path: 'node:module', namespace: 'trusted-snapshot-builtin' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'trusted-snapshot-builtin' }, () => ({
          contents: 'export { createRequire } from "node:module";',
          loader: 'js',
        }));
      },
    },
  ],
});
if (builtinBindings !== 1) throw new Error('CAPABILITY_SNAPSHOT_BUILTIN_BINDING_CHANGED');
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
for (const asset of Object.values(result.metafile.outputs)) {
  for (const imported of asset.imports) {
    if (imported.external && (!builtins.has(imported.path) || imported.kind === 'dynamic-import'))
      throw new Error(`CAPABILITY_RUNTIME_EXTERNAL_IMPORT: ${imported.path}`);
  }
}
const snapshot = spawnSync(
  process.execPath,
  [...quickJsChildV8Flags, '--snapshot-blob=quickjs-child-entry.blob', '--build-snapshot', 'quickjs-child-entry.cjs'],
  {
    cwd: output,
    env: process.env,
    stdio: 'inherit',
    timeout: 60_000,
  },
);
if (snapshot.error !== undefined) throw snapshot.error;
if (snapshot.status !== 0) throw new Error(`CAPABILITY_SNAPSHOT_BUILD_FAILED: ${snapshot.status}, ${snapshot.signal}`);
if (readFileSync(join(output, 'quickjs-child-entry.blob')).length === 0) throw new Error('CAPABILITY_SNAPSHOT_EMPTY');
// tsc's old standalone entry is not an alternate runtime. The pinned WASM is now
// embedded in the build snapshot, with a fresh module instantiated per request.
for (const stem of ['quickjs-child-entry', 'quickjs-snapshot-entry']) {
  for (const extension of ['.js', '.js.map', '.d.ts']) rmSync(join(output, stem + extension), { force: true });
}
rmSync(join(output, 'quickjs.wasm'), { force: true });
