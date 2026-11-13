import { readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repositoryRoot = resolve(import.meta.dirname, '..');
const nativeRoots = ['packages/agent-connector-bridge/native', 'apps/core/performance/native', 'apps/core/src/adapters/capability-runtime/native'];
const expectedVersions = Object.freeze({
  darwin: 'Apple clang-format version 17.0.0 (clang-1700.0.13.5)',
  win32: 'clang-format version 19.1.5',
});

function nativeSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.name === 'build') return [];
    if (entry.isDirectory()) return nativeSources(path);
    return /\.(?:cc|h)$/.test(entry.name) ? [path] : [];
  });
}

export function nativeSourcePaths(root = repositoryRoot) {
  return nativeRoots.flatMap((path) => nativeSources(join(root, path))).sort();
}

export function formatterOwner(platform = process.platform, environment = process.env, locate = spawnSync) {
  if (platform === 'darwin') return { command: 'xcrun', prefix: ['clang-format'] };
  if (platform === 'win32') {
    const installation = environment.VSINSTALLDIR;
    if (installation !== undefined) {
      if (!isAbsolute(installation)) throw new Error('Visual Studio owner root must be absolute');
      return { command: join(installation, 'VC', 'Tools', 'Llvm', 'x64', 'bin', 'clang-format.exe'), prefix: [] };
    }
    const programFilesX86 = environment['ProgramFiles(x86)'];
    if (programFilesX86 === undefined) throw new Error('Visual Studio owner root is unavailable');
    const vswhere = join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    const located = locate(vswhere, ['-latest', '-products', '*', '-find', 'VC\\Tools\\Llvm\\x64\\bin\\clang-format.exe'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    const command = located.status === 0 ? located.stdout?.trim().split(/\r?\n/u).filter(Boolean)[0] : undefined;
    if (command === undefined) throw new Error('pinned Visual Studio clang-format is unavailable');
    return { command, prefix: [] };
  }
  throw new Error(`native formatting is unsupported on ${platform}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  if (mode !== '--check' && mode !== '--write') {
    throw new Error('usage: node scripts/format-native-sources.mjs --check|--write');
  }

  const formatter = formatterOwner();
  const expectedVersion = expectedVersions[process.platform];
  const version = spawnSync(formatter.command, [...formatter.prefix, '--version'], { cwd: repositoryRoot, encoding: 'utf8' });
  const actualVersion = version.stdout?.trim() ?? '';
  if (version.status !== 0 || expectedVersion === undefined || actualVersion !== expectedVersion) {
    throw new Error(`clang-format receipt mismatch: expected ${JSON.stringify(expectedVersion)}, got ${JSON.stringify(actualVersion)}`);
  }

  const files = nativeSourcePaths();
  const argumentsForMode = mode === '--write' ? ['-i'] : ['--dry-run', '--Werror'];
  const result = spawnSync(formatter.command, [...formatter.prefix, ...argumentsForMode, ...files], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (result.status !== 0) process.exit(result.status ?? 1);

  console.log(`SAPILUME_NATIVE_FORMAT_V1 ${mode.slice(2)} ${files.length} files`);
}
