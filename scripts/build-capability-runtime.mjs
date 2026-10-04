import { builtinModules, createRequire } from 'node:module';
import { copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'core');
const requireFromCore = createRequire(join(coreRoot, 'package.json'));
const { build } = requireFromCore('esbuild');
const result = await build({
  entryPoints: [join(coreRoot, 'src', 'adapters', 'capability-runtime', 'quickjs-child-entry.ts')],
  outfile: join(coreRoot, 'dist', 'adapters', 'capability-runtime', 'quickjs-child-entry.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'bundle',
  banner: {
    js: "import { createRequire as __sapilumeCreateRequire } from 'node:module'; const require = __sapilumeCreateRequire(import.meta.url);",
  },
  sourcemap: 'linked',
  legalComments: process.platform === 'win32' ? 'inline' : 'none',
  charset: 'utf8',
  metafile: true,
  logLevel: 'silent',
});
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
for (const output of Object.values(result.metafile.outputs)) {
  for (const imported of output.imports) {
    if (imported.external && !builtins.has(imported.path)) throw new Error(`CAPABILITY_RUNTIME_EXTERNAL_IMPORT: ${imported.path}`);
  }
}
copyFileSync(requireFromCore.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'), join(coreRoot, 'dist', 'adapters', 'capability-runtime', 'quickjs.wasm'));
