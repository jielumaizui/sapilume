import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { nodeGypNpmConfigPath, nodeGypShim, pnpmShim, prependExecutableDirectory } from './process-platform-contract.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  throw new Error(`LOCKED_PNPM_FAILED: ${message}`);
}

function regularFile(path) {
  const metadata = lstatSync(path, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink()) fail('published build helper is not a regular file');
}

function exactFrozenInstall(args) {
  if (args[0] !== 'install') return false;
  let frozen = false;
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] === '--frozen-lockfile' && !frozen) {
      frozen = true;
      continue;
    }
    if (args[index] === '--store-dir' && index + 1 < args.length) {
      index += 1;
      continue;
    }
    return false;
  }
  return frozen;
}

function exactVerifiedPackageInstall(args, archive, name) {
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp === undefined) return false;
  const prefix = resolve(runnerTemp, 'sapilume-agent-cli');
  return (
    args.length === 8 &&
    args[0] === 'add' &&
    args[1] === '--global' &&
    args[2] === '--global-dir' &&
    resolve(args[3]) === resolve(prefix, 'global') &&
    args[4] === '--global-bin-dir' &&
    resolve(args[5]) === prefix &&
    args[6] === `--allow-build=${name}` &&
    dirname(archive) === prefix &&
    resolve(args[7]) === archive
  );
}

function verifyPackageArchive(path, expectedBytes, expectedIntegrity) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== expectedBytes) {
    fail('verified Agent package is not the exact bounded regular file');
  }
  const actual = `sha512-${createHash('sha512').update(readFileSync(path)).digest('base64')}`;
  if (actual !== expectedIntegrity) fail('verified Agent package integrity mismatch');
}

function parseArguments(argv) {
  const args = [...argv];
  let nodeArchive = null;
  let nodeHeadersArchive = null;
  let nodeImportLibrary = null;
  let allowFrozenLockfileFetch = false;
  let verifiedPackage = null;
  if (args[0] === '--node-archive') {
    nodeArchive = args[1]?.startsWith('--') === false ? args[1] : null;
    if (nodeArchive === null) fail('requires an explicit verified Node runtime archive after --node-archive');
    args.splice(0, 2);
  }
  if (args[0] === '--node-headers-archive') {
    nodeHeadersArchive = args[1]?.startsWith('--') === false ? args[1] : null;
    if (nodeHeadersArchive === null) fail('requires an explicit verified Node headers archive after --node-headers-archive');
    args.splice(0, 2);
  }
  if (args[0] === '--node-import-library') {
    nodeImportLibrary = args[1]?.startsWith('--') === false ? args[1] : null;
    if (nodeImportLibrary === null) fail('requires an explicit verified Node import library after --node-import-library');
    args.splice(0, 2);
  }
  if (args[0] === '--allow-frozen-lockfile-fetch') {
    allowFrozenLockfileFetch = true;
    args.shift();
  }
  if (args[0] === '--verified-agent-package') {
    const archive = args[1] === undefined ? null : resolve(args[1]);
    const bytes = Number(args[2]);
    const integrity = args[3];
    const name = args[4];
    if (archive === null || !Number.isSafeInteger(bytes) || bytes < 1 || typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+=*$/u.test(integrity)) {
      fail('verified Agent package contract is invalid');
    }
    if (typeof name !== 'string' || !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(name)) {
      fail('verified Agent package contract is invalid');
    }
    verifiedPackage = { archive, bytes, integrity, name };
    args.splice(0, 5);
  }
  if (args[0] === '--') args.shift();
  if ((nodeArchive === null) !== (nodeHeadersArchive === null)) fail('verified Node runtime and headers archives must be supplied together');
  if (process.platform === 'win32' && nodeArchive !== null && nodeImportLibrary === null) {
    fail('verified Windows Node runtime, headers, and import library must be supplied together');
  }
  if (process.platform !== 'win32' && nodeImportLibrary !== null) fail('Node import library is valid only for Windows');
  if (args.length === 0) fail('requires pnpm arguments');
  if (allowFrozenLockfileFetch && !exactFrozenInstall(args)) {
    fail('network fetch is allowed only for an exact frozen-lockfile install');
  }
  if (verifiedPackage !== null && !exactVerifiedPackageInstall(args, verifiedPackage.archive, verifiedPackage.name)) {
    fail('verified Agent package fetch is allowed only for one exact global archive install');
  }
  if (allowFrozenLockfileFetch && verifiedPackage !== null) fail('network fetch exceptions cannot be combined');
  return { allowFrozenLockfileFetch, nodeArchive, nodeHeadersArchive, nodeImportLibrary, pnpmArgs: args, verifiedPackage };
}

function prepareHeaders(nodeExecutable, archive, nodeImportLibrary, destination) {
  if (archive === null) return join(dirname(destination), 'headers-required-for-native-build');
  const argumentsList = [join(REPO_ROOT, 'scripts', 'prepare-node-build-headers.mjs'), '--archive', archive, '--destination', destination];
  if (nodeImportLibrary !== null) argumentsList.push('--node-import-library', nodeImportLibrary);
  const result = spawnSync(nodeExecutable, argumentsList, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    fail(`verified Node headers could not be prepared: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return destination;
}

/**
 * Native lifecycle commands must never reach pnpm with a synthetic nodedir.
 * node-gyp cleans its output before discovering missing headers, so allowing
 * that path turns a deliberately failed gate into a destructive test.
 */
function mayBuildNativeAddons(pnpmArgs) {
  let command = null;
  for (let index = 0; index < pnpmArgs.length; index += 1) {
    const argument = pnpmArgs[index];
    if (argument === '--') break;
    if (argument === '--filter' || argument === '--dir' || argument === '--config') {
      index += 1;
      continue;
    }
    if (argument.startsWith('-')) continue;
    command = argument;
    break;
  }
  return command !== null && /^(?:add|install|build|rebuild|test|test:[a-z0-9:-]+|run|run-script)$/u.test(command);
}

function main() {
  const { allowFrozenLockfileFetch, nodeArchive, nodeHeadersArchive, nodeImportLibrary, pnpmArgs, verifiedPackage } = parseArguments(process.argv.slice(2));
  const { nodeExecutable, toolchainRoot } = requirePublishedNodeRuntime();
  const pnpmEntrypoint = join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs');
  const nodeGypEntrypoint = join(toolchainRoot, 'pnpm', 'dist', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
  regularFile(pnpmEntrypoint);
  regularFile(nodeGypEntrypoint);
  if (verifiedPackage !== null) verifyPackageArchive(verifiedPackage.archive, verifiedPackage.bytes, verifiedPackage.integrity);
  if ((nodeArchive === null || nodeHeadersArchive === null) && mayBuildNativeAddons(pnpmArgs)) {
    fail('verified Node runtime and headers archives are required before a command that may build native addons');
  }
  const buildRoot = mkdtempSync(join(tmpdir(), 'sapilume-locked-node-gyp-'));
  const shimDirectory = join(buildRoot, 'bin');
  mkdirSync(shimDirectory, { mode: 0o700 });
  const shim = nodeGypShim(process.platform, nodeExecutable, nodeGypEntrypoint);
  const nodeGypShimPath = join(shimDirectory, shim.filename);
  const lockedPnpmShim = pnpmShim(process.platform, nodeExecutable, pnpmEntrypoint);
  const pnpmShimPath = join(shimDirectory, lockedPnpmShim.filename);
  try {
    writeFileSync(nodeGypShimPath, shim.bytes, { mode: 0o700, flag: 'wx' });
    chmodSync(nodeGypShimPath, 0o700);
    writeFileSync(pnpmShimPath, lockedPnpmShim.bytes, { mode: 0o700, flag: 'wx' });
    chmodSync(pnpmShimPath, 0o700);
    const headersRoot = prepareHeaders(nodeExecutable, nodeHeadersArchive, nodeImportLibrary, join(buildRoot, 'node-headers'));
    const result = spawnSync(nodeExecutable, [pnpmEntrypoint, ...pnpmArgs], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: prependExecutableDirectory(shimDirectory, prependExecutableDirectory(dirname(nodeExecutable), process.env.PATH ?? '')),
        npm_config_node_gyp: nodeGypNpmConfigPath(process.platform, nodeGypShimPath, nodeGypEntrypoint),
        npm_config_nodedir: headersRoot,
        npm_config_devdir: join(buildRoot, 'node-gyp-devdir'),
        npm_config_build_from_source: 'true',
        npm_config_offline: allowFrozenLockfileFetch || verifiedPackage !== null ? 'false' : 'true',
        npm_config_prefer_offline: allowFrozenLockfileFetch || verifiedPackage !== null ? 'false' : 'true',
        npm_config_update_notifier: 'false',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        // node-gyp imports Python modules from the immutable published pnpm
        // tree.  Python bytecode would otherwise mutate that verified tree
        // and make the next receipt check fail before the gate can run.
        PYTHONDONTWRITEBYTECODE: '1',
        PNPM_HOME: '',
        COREPACK_HOME: '',
        ...(nodeArchive === null ? {} : { SAPILUME_VERIFIED_NODE_ARCHIVE: resolve(nodeArchive) }),
      },
      stdio: 'inherit',
    });
    if (result.error !== undefined) fail(result.error.message);
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  } finally {
    try {
      rmSync(buildRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      process.stderr.write(`LOCKED_PNPM_CLEANUP_FAILED: ${buildRoot}: ${error instanceof Error ? error.message : String(error)}\n`);
      if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1;
    }
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
