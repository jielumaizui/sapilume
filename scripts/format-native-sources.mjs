import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const repositoryRoot = resolve(import.meta.dirname, '..');
const nativeRoot = join(repositoryRoot, 'packages', 'agent-connector-bridge', 'native');
const expectedVersion = 'Apple clang-format version 17.0.0 (clang-1700.0.13.5)';

function nativeSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return nativeSources(path);
    return /\.(?:cc|h)$/.test(entry.name) ? [path] : [];
  });
}

const mode = process.argv[2];
if (mode !== '--check' && mode !== '--write') {
  throw new Error('usage: node scripts/format-native-sources.mjs --check|--write');
}

const version = spawnSync('xcrun', ['clang-format', '--version'], { cwd: repositoryRoot, encoding: 'utf8' });
if (version.status !== 0 || version.stdout.trim() !== expectedVersion) {
  throw new Error(`clang-format receipt mismatch: expected ${JSON.stringify(expectedVersion)}, got ${JSON.stringify(version.stdout.trim())}`);
}

const files = nativeSources(nativeRoot).sort();
const argumentsForMode = mode === '--write' ? ['clang-format', '-i'] : ['clang-format', '--dry-run', '--Werror'];
const result = spawnSync('xcrun', [...argumentsForMode, ...files], {
  cwd: repositoryRoot,
  encoding: 'utf8',
  stdio: 'inherit',
});
if (result.status !== 0) process.exit(result.status ?? 1);

console.log(`SAPILUME_NATIVE_FORMAT_V1 ${mode.slice(2)} ${files.length} files`);
