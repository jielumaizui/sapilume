import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { authorizeMacosRealExecution, buildMacosRealPlan, verifyMacosAgentVersion } from './macos-real-scope.mjs';
import { inspectBlueprintRoot } from './p2-standing-blueprint-root.mjs';

function requiredEnvironment(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.length < 1) throw new Error(`MACOS_REAL_SCOPE_INVALID: ${name} is required`);
  return value;
}

function parseCommand(argumentsList) {
  const normalized = argumentsList[0] === '--' ? argumentsList.slice(1) : argumentsList;
  if (normalized.length === 1 && normalized[0] === 'plan') return { command: 'plan', digest: null };
  if (normalized.length === 3 && normalized[0] === 'execute' && normalized[1] === '--plan-digest') {
    return { command: 'execute', digest: normalized[2] };
  }
  throw new Error('MACOS_REAL_SCOPE_INVALID: usage: plan | execute --plan-digest <sha256:...>');
}

function gitOutput(repositoryRoot, argumentsList) {
  const result = spawnSync('/usr/bin/git', argumentsList, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 256 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`MACOS_REAL_SCOPE_INVALID: Git checkout attestation failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function assertExactRepositories(plan, blueprintRoot) {
  if (gitOutput(plan.repositoryRoot, ['rev-parse', '--verify', 'HEAD']) !== plan.productCommit) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: repository HEAD differs from the reviewed product SHA');
  }
  if (gitOutput(plan.repositoryRoot, ['status', '--porcelain=v1', '--untracked-files=all']) !== '') {
    throw new Error('MACOS_REAL_SCOPE_INVALID: repository is not a clean checkout');
  }
  if (
    gitOutput(blueprintRoot, ['rev-parse', '--verify', 'HEAD']) !== plan.blueprintCommit ||
    gitOutput(blueprintRoot, ['status', '--porcelain=v1', '--untracked-files=all']) !== ''
  ) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: blueprint input is not an exact clean checkout');
  }
  const manifest = JSON.parse(readFileSync(resolve(blueprintRoot, 'manifest.json'), 'utf8'));
  const receipt = manifest.status?.p5_execution?.local_slice_receipts?.['08'];
  if (
    manifest.status?.current_product_head !== plan.productCommit ||
    receipt?.resulting_product_commit !== plan.productCommit ||
    receipt?.tested_product_tree !== gitOutput(plan.repositoryRoot, ['rev-parse', `${plan.productCommit}^{tree}`])
  ) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: product SHA is not the P5-08 candidate in the blueprint');
  }
}

function assertNativeInstallations(plan) {
  const nativeRootMetadata = lstatSync(plan.nativeAgentRoot);
  if (!nativeRootMetadata.isDirectory() || nativeRootMetadata.isSymbolicLink()) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: native Agent root is not one isolated directory');
  }
  const nativeRoot = realpathSync.native(plan.nativeAgentRoot);
  for (const command of plan.childProcesses) {
    if (command.nativeExecutable === undefined) continue;
    const target = realpathSync.native(command.nativeExecutable);
    const within = relative(nativeRoot, target);
    if (within === '' || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within) || !statSync(target).isFile()) {
      throw new Error(`MACOS_REAL_SCOPE_INVALID: ${command.cell} native executable escapes its isolated installation`);
    }
  }
}

function macosVersion(argument) {
  const result = spawnSync('/usr/bin/sw_vers', [argument], { encoding: 'utf8' });
  if (result.status !== 0 || result.error !== undefined) throw new Error('MACOS_REAL_SCOPE_INVALID: macOS version is unavailable');
  return result.stdout.trim();
}

const command = parseCommand(process.argv.slice(2));
const uid = process.getuid?.() ?? 501;
const repositoryRoot = resolve(import.meta.dirname, '..');
const blueprintRoot = inspectBlueprintRoot(requiredEnvironment('SAPILUME_MACOS_REAL_BLUEPRINT_ROOT')).canonicalPath;
const plan = buildMacosRealPlan({
  platform: process.platform,
  uid,
  repositoryRoot,
  productCommit: requiredEnvironment('SAPILUME_MACOS_REAL_PRODUCT_COMMIT'),
  blueprintCommit: gitOutput(blueprintRoot, ['rev-parse', '--verify', 'HEAD']),
  architecture: process.arch,
  osVersion: macosVersion('-productVersion'),
  osBuild: macosVersion('-buildVersion'),
  nodeExecutable: process.execPath,
  pnpmEntrypoint: requiredEnvironment('npm_execpath'),
  temporaryParent: tmpdir(),
  tempRoot: requiredEnvironment('SAPILUME_MACOS_REAL_TEMP_ROOT'),
  nativeAgentRoot: requiredEnvironment('SAPILUME_MACOS_REAL_AGENT_ROOT'),
  launchdLabel: requiredEnvironment('SAPILUME_MACOS_REAL_LAUNCHD_LABEL'),
});

if (command.command === 'plan') {
  assertExactRepositories(plan, blueprintRoot);
  process.stdout.write(`${JSON.stringify(plan)}\n`);
} else {
  authorizeMacosRealExecution(plan, command.digest, process.env);
  assertExactRepositories(plan, blueprintRoot);
  assertNativeInstallations(plan);
  mkdirSync(plan.tempRoot, { recursive: false, mode: 0o700 });
  const ownedRoot = lstatSync(plan.tempRoot, { bigint: true });
  if (!ownedRoot.isDirectory() || ownedRoot.isSymbolicLink() || ownedRoot.nlink < 2n) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: newly created temporary root is not one owned directory');
  }

  function cleanup() {
    spawnSync('/bin/launchctl', ['bootout', plan.launchdTarget], { stdio: 'ignore' });
    spawnSync('/usr/bin/security', ['delete-keychain', plan.keychainPath], { stdio: 'ignore' });
    try {
      const current = lstatSync(plan.tempRoot, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== ownedRoot.dev || current.ino !== ownedRoot.ino) {
        throw new Error('temporary root identity drifted; refusing recursive cleanup');
      }
      rmSync(plan.tempRoot, { recursive: true, force: false });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
  }

  process.stdout.write(`Executing authorized macOS-real plan ${plan.planDigest}\n`);
  process.stdout.write(`${JSON.stringify(plan)}\n`);

  let child;
  for (const [signal, exitCode] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    process.once(signal, () => {
      child?.kill(signal);
      cleanup();
      process.exit(exitCode);
    });
  }

  try {
    for (const command of plan.childProcesses) {
      process.stdout.write(`macOS platform cell ${command.cell}: START\n`);
      const profile = join(plan.tempRoot, 'profiles', command.cell);
      for (const path of ['', 'config', 'cache', 'data', 'codex', 'claude', 'hermes', 'openclaw', 'opencode', 'cline']) {
        mkdirSync(join(profile, path), { recursive: true, mode: 0o700 });
      }
      const nativeBin =
        command.nativeExecutable === undefined
          ? command.cell === 'control-center-render-a11y'
            ? join(plan.nativeAgentRoot, 'codex', 'bin')
            : null
          : dirname(command.nativeExecutable);
      const isolatedEnvironment = {
        PATH: [dirname(command.executable), ...(nativeBin === null ? [] : [nativeBin]), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
        TMPDIR: plan.tempRoot,
        HOME: profile,
        XDG_CONFIG_HOME: join(profile, 'config'),
        XDG_CACHE_HOME: join(profile, 'cache'),
        XDG_DATA_HOME: join(profile, 'data'),
        CODEX_HOME: join(profile, 'codex'),
        CLAUDE_CONFIG_DIR: join(profile, 'claude'),
        HERMES_HOME: join(profile, 'hermes'),
        OPENCLAW_STATE_DIR: join(profile, 'openclaw'),
        OPENCLAW_CONFIG_PATH: join(profile, 'openclaw', 'openclaw.json'),
        OPENCODE_CONFIG_DIR: join(profile, 'opencode'),
        CLINE_HOME: join(profile, 'cline'),
        SAPILUME_MACOS_REAL_TESTS: '1',
        SAPILUME_MACOS_REAL_TEMP_ROOT: plan.tempRoot,
        SAPILUME_MACOS_REAL_KEYCHAIN: plan.keychainPath,
        SAPILUME_MACOS_REAL_LAUNCHD_LABEL: plan.launchdLabel,
      };
      if (command.nativeExecutable !== undefined) {
        const version = spawnSync(command.nativeExecutable, ['--version'], {
          cwd: plan.repositoryRoot,
          encoding: 'utf8',
          timeout: 15_000,
          env: isolatedEnvironment,
        });
        verifyMacosAgentVersion(command, version);
        process.stdout.write(`macOS platform cell ${command.cell}: native ${version.stdout.trim()}\n`);
      }
      child = spawn(command.executable, command.arguments, {
        cwd: plan.repositoryRoot,
        env: isolatedEnvironment,
        stdio: 'inherit',
      });
      const exitCode = await new Promise((resolveExit, rejectExit) => {
        child.once('error', rejectExit);
        child.once('exit', (code, signal) => resolveExit(code ?? (signal === null ? 1 : 128)));
      });
      child = undefined;
      const result =
        exitCode === 0 ? (command.nativeExecutable === undefined ? 'PASS' : 'CONTRACT_CHECKS_PASS; native handoff unverified') : `FAIL (${exitCode})`;
      process.stdout.write(`macOS platform cell ${command.cell}: ${result}\n`);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
        break;
      }
    }
  } finally {
    cleanup();
  }
}
