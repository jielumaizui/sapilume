import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_VERSION } from './node-toolchain-contract.mjs';
import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { readAgentLockInventory } from './p2-windows-agent-inventory.mjs';
import { verifyAgentPatchFiles } from './p2-windows-agent-patches.mjs';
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

function exactAgentLockCommand(args, project, store, phase) {
  const command = phase === 'fetch' ? 'fetch' : 'install';
  const offline = phase === 'fetch' ? [] : ['--offline'];
  return (
    args.length === 8 + offline.length &&
    args[0] === command &&
    args[1] === '--prod' &&
    args[2] === '--frozen-lockfile' &&
    args[3] === '--ignore-workspace' &&
    args[4] === '--dir' &&
    resolve(args[5]) === project &&
    args[6] === '--store-dir' &&
    resolve(args[7]) === store &&
    (phase === 'fetch' || args[8] === '--offline')
  );
}

function verifyAgentLockProject(contract, project) {
  for (const [name, expected] of [
    ['package.json', contract.manifestBytes],
    ['pnpm-lock.yaml', contract.lockfileBytes],
  ]) {
    const path = join(project, name);
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || !readFileSync(path).equals(expected)) {
      fail('Agent lock project differs from its committed inventory');
    }
  }
  verifyAgentPatchFiles(contract, project);
}

function parseArguments(argv) {
  const args = [...argv];
  let nodeArchive = null;
  let nodeHeadersArchive = null;
  let nodeImportLibrary = null;
  let allowFrozenLockfileFetch = false;
  let verifiedAgentLock = null;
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
  if (args[0] === '--verified-agent-lock') {
    const suite = args[1];
    const inventoryDigest = args[2];
    const phase = args[3];
    if (typeof suite !== 'string' || !/^[a-f0-9]{64}$/u.test(inventoryDigest ?? '') || !['fetch', 'install'].includes(phase)) {
      fail('verified Agent lock contract is invalid');
    }
    const runnerTemp = process.env.RUNNER_TEMP;
    if (runnerTemp === undefined) fail('verified Agent lock requires the isolated runner root');
    const prefix = resolve(runnerTemp, 'sapilume-agent-cli');
    const project = resolve(prefix, 'npm-agent-project');
    const store = resolve(prefix, 'pnpm-store');
    const contract = readAgentLockInventory(suite);
    if (contract.digest !== inventoryDigest) fail('verified Agent inventory digest drifted');
    if (!exactAgentLockCommand(args.slice(4), project, store, phase)) fail('verified Agent lock command escaped its exact phase');
    verifiedAgentLock = { contract, phase, project };
    args.splice(0, 4);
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
  if (verifiedAgentLock !== null && allowFrozenLockfileFetch) fail('network fetch exceptions cannot be combined');
  return { allowFrozenLockfileFetch, nodeArchive, nodeHeadersArchive, nodeImportLibrary, pnpmArgs: args, verifiedAgentLock };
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
function pnpmCommand(pnpmArgs) {
  for (let index = 0; index < pnpmArgs.length; index += 1) {
    const argument = pnpmArgs[index];
    if (argument === '--') break;
    if (argument === '--filter' || argument === '--dir' || argument === '--config') {
      index += 1;
      continue;
    }
    if (argument.startsWith('-')) continue;
    return { command: argument, index };
  }
  return null;
}

const NATIVE_EXECUTABLES = new Set(['cmake-js', 'node-gyp', 'node-gyp-build', 'node-pre-gyp', 'prebuild', 'prebuildify']);

function normalizedExecutableName(path) {
  return basename(path)
    .toLocaleLowerCase('en-US')
    .replace(/\.(?:cmd|exe)$/u, '');
}

function explicitlyReadOnlyExec(target, args) {
  if (NATIVE_EXECUTABLES.has(target)) return false;
  if (args.length === 1 && ['--help', '--version'].includes(args[0])) return true;
  if (target === 'vitest') return args[0] === 'run' || args[0] === 'list';
  if (target === 'tsc') return args.includes('--noEmit');
  if (target === 'biome') return ['check', 'format', 'lint'].includes(args[0]) && !args.some((argument) => ['--fix', '--write'].includes(argument));
  return (
    target === 'node' &&
    args.length === 2 &&
    args[0] === '-p' &&
    ['process.env.PYTHONDONTWRITEBYTECODE', 'process.env.npm_config_build_from_source'].includes(args[1])
  );
}

function mayBuildNativeAddons(pnpmArgs) {
  const invocation = pnpmCommand(pnpmArgs);
  if (invocation === null) return false;
  if (/^(?:add|install|build|rebuild|test|test:[a-z0-9:-]+|run|run-script)$/u.test(invocation.command)) return true;
  if (invocation.command !== 'exec') return false;
  let targetIndex = invocation.index + 1;
  if (pnpmArgs[targetIndex] === '--') targetIndex += 1;
  const targetArgument = pnpmArgs[targetIndex];
  if (targetArgument === undefined || targetArgument.startsWith('-')) return true;
  const target = normalizedExecutableName(targetArgument);
  const targetArgs = pnpmArgs.slice(targetIndex + 1);
  return !explicitlyReadOnlyExec(target, targetArgs);
}

function main() {
  const { allowFrozenLockfileFetch, nodeArchive, nodeHeadersArchive, nodeImportLibrary, pnpmArgs, verifiedAgentLock } = parseArguments(process.argv.slice(2));
  const { nodeExecutable, toolchainRoot } = requirePublishedNodeRuntime();
  const pnpmEntrypoint = join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs');
  const nodeGypEntrypoint = join(toolchainRoot, 'pnpm', 'dist', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
  regularFile(pnpmEntrypoint);
  regularFile(nodeGypEntrypoint);
  if (verifiedAgentLock !== null) verifyAgentLockProject(verifiedAgentLock.contract, verifiedAgentLock.project);
  if ((nodeArchive === null || nodeHeadersArchive === null) && mayBuildNativeAddons(pnpmArgs)) {
    fail('verified Node runtime and headers archives are required before a command that may build native addons');
  }
  const buildRoot = mkdtempSync(join(tmpdir(), 'sapilume-locked-node-gyp-'));
  try {
    const shimDirectory = join(buildRoot, 'bin');
    mkdirSync(shimDirectory, { mode: 0o700 });
    const shim = nodeGypShim(process.platform, nodeExecutable, nodeGypEntrypoint);
    const nodeGypShimPath = join(shimDirectory, shim.filename);
    const lockedPnpmShim = pnpmShim(process.platform, nodeExecutable, pnpmEntrypoint);
    const pnpmShimPath = join(shimDirectory, lockedPnpmShim.filename);
    writeFileSync(nodeGypShimPath, shim.bytes, { mode: 0o700, flag: 'wx' });
    chmodSync(nodeGypShimPath, 0o700);
    writeFileSync(pnpmShimPath, lockedPnpmShim.bytes, { mode: 0o700, flag: 'wx' });
    chmodSync(pnpmShimPath, 0o700);
    const windowsHeadersRoot = join(buildRoot, `node-v${NODE_VERSION}`);
    const headersRoot = prepareHeaders(
      nodeExecutable,
      nodeHeadersArchive,
      nodeImportLibrary,
      process.platform === 'win32' ? windowsHeadersRoot : join(buildRoot, 'node-headers'),
    );
    const result = spawnSync(nodeExecutable, [pnpmEntrypoint, ...pnpmArgs], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: prependExecutableDirectory(shimDirectory, prependExecutableDirectory(dirname(nodeExecutable), process.env.PATH ?? '')),
        npm_config_node_gyp: nodeGypNpmConfigPath(process.platform, nodeGypShimPath, nodeGypEntrypoint),
        npm_config_nodedir: headersRoot,
        npm_config_devdir: join(buildRoot, 'node-gyp-devdir'),
        npm_config_build_from_source: 'true',
        npm_config_offline: allowFrozenLockfileFetch || verifiedAgentLock?.phase === 'fetch' ? 'false' : 'true',
        npm_config_prefer_offline: allowFrozenLockfileFetch || verifiedAgentLock?.phase === 'fetch' ? 'false' : 'true',
        ...(verifiedAgentLock !== null || allowFrozenLockfileFetch ? { npm_config_registry: 'https://registry.npmjs.org/' } : {}),
        // pnpm 10's side-effects snapshot omits some bundled node_modules files.
        // Agent packages must run their declared lifecycle against the complete
        // verified artifact, including on a warm download store.
        ...(verifiedAgentLock === null ? {} : { npm_config_side_effects_cache: 'false', npm_config_side_effects_cache_readonly: 'false' }),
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
