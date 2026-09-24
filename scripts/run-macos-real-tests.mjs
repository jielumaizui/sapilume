import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { authorizeMacosRealExecution, buildMacosRealPlan } from './macos-real-scope.mjs';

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

function assertExactRepository(plan) {
  if (gitOutput(plan.repositoryRoot, ['rev-parse', '--verify', 'HEAD']) !== plan.productCommit) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: repository HEAD differs from the reviewed product SHA');
  }
  if (gitOutput(plan.repositoryRoot, ['status', '--porcelain=v1', '--untracked-files=all']) !== '') {
    throw new Error('MACOS_REAL_SCOPE_INVALID: repository is not an exact clean checkout of the reviewed product SHA');
  }
}

const command = parseCommand(process.argv.slice(2));
const uid = process.getuid?.() ?? 501;
const repositoryRoot = resolve(import.meta.dirname, '..');
const plan = buildMacosRealPlan({
  platform: process.platform,
  uid,
  repositoryRoot,
  productCommit: gitOutput(repositoryRoot, ['rev-parse', '--verify', 'HEAD']),
  nodeExecutable: process.execPath,
  pnpmEntrypoint: requiredEnvironment('npm_execpath'),
  temporaryParent: tmpdir(),
  tempRoot: requiredEnvironment('SAPILUME_MACOS_REAL_TEMP_ROOT'),
  launchdLabel: requiredEnvironment('SAPILUME_MACOS_REAL_LAUNCHD_LABEL'),
});

if (command.command === 'plan') {
  process.stdout.write(`${JSON.stringify(plan)}\n`);
} else {
  authorizeMacosRealExecution(plan, command.digest, process.env);
  assertExactRepository(plan);
  mkdirSync(plan.tempRoot, { recursive: false, mode: 0o700 });
  const ownedRoot = lstatSync(plan.tempRoot, { bigint: true });
  if (!ownedRoot.isDirectory() || ownedRoot.isSymbolicLink() || ownedRoot.nlink < 2n) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: newly created temporary root is not one owned directory');
  }

  function cleanup() {
    spawnSync('launchctl', ['bootout', plan.launchdTarget], { stdio: 'ignore' });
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
      child = spawn(command.executable, command.arguments, {
        cwd: plan.repositoryRoot,
        env: {
          ...process.env,
          SAPILUME_MACOS_REAL_TESTS: '1',
          SAPILUME_MACOS_REAL_TEMP_ROOT: plan.tempRoot,
          SAPILUME_MACOS_REAL_KEYCHAIN: plan.keychainPath,
          SAPILUME_MACOS_REAL_LAUNCHD_LABEL: plan.launchdLabel,
        },
        stdio: 'inherit',
      });
      const exitCode = await new Promise((resolveExit, rejectExit) => {
        child.once('error', rejectExit);
        child.once('exit', (code, signal) => resolveExit(code ?? (signal === null ? 1 : 128)));
      });
      child = undefined;
      process.stdout.write(`macOS platform cell ${command.cell}: ${exitCode === 0 ? 'PASS' : `FAIL (${exitCode})`}\n`);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
        break;
      }
    }
  } finally {
    cleanup();
  }
}
