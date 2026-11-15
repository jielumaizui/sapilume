import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

/** Bundle the actual storage owner and its dependencies for isolated native-browser tests. */
export const displayCacheBrowserSource = buildSync({
  stdin: {
    contents: ['indexed-display-cache.ts', 'display-cache-policy.ts']
      .map((file) => `export * from ${JSON.stringify(fileURLToPath(new URL(`../../apps/control-center/src/display-cache/${file}`, import.meta.url)))};`)
      .join('\n'),
    loader: 'ts',
    resolveDir: fileURLToPath(new URL('.', import.meta.url)),
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
}).outputFiles[0]!.text;
