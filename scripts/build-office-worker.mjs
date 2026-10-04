import { builtinModules, createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32') process.exit(0);
const coreRoot = join(repositoryRoot, 'apps', 'core');
const requireFromCore = createRequire(join(coreRoot, 'package.json'));
const { build } = requireFromCore('esbuild');
const canvasShim = join(dirname(requireFromCore.resolve('linkedom/package.json')), 'commonjs', 'canvas-shim.cjs');
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

const result = await build({
  entryPoints: [join(coreRoot, 'src', 'modules', 'source-evidence', 'worker', 'office-worker-entry.ts')],
  outfile: join(coreRoot, 'dist', 'modules', 'source-evidence', 'worker', 'office-worker-entry.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'bundle',
  banner: {
    js: "import { createRequire as __sapilumeCreateRequire } from 'node:module'; const require = __sapilumeCreateRequire(import.meta.url);",
  },
  sourcemap: 'linked',
  legalComments: 'none',
  charset: 'utf8',
  metafile: true,
  logLevel: 'silent',
  plugins: [
    {
      name: 'sapilume-text-only-canvas',
      setup(buildApi) {
        buildApi.onResolve({ filter: /^canvas$/ }, () => ({ path: canvasShim }));
      },
    },
  ],
});

for (const output of Object.values(result.metafile.outputs)) {
  for (const imported of output.imports) {
    if (imported.external && !builtins.has(imported.path)) {
      throw new Error(`OFFICE_WORKER_EXTERNAL_IMPORT: ${imported.path}`);
    }
  }
}
