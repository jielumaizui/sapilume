import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runMacosNativeCommand, runMacosRealWithCleanup } from './macos-real-process.mjs';
import {
  assertMacosPlatformCandidate,
  authorizeMacosRealExecution,
  buildMacosRealPlan,
  macosRealNativeExecutables,
  runMacosAgentVersionProbe,
} from './macos-real-scope.mjs';
import { verifyMacosRetirementInstallation } from './macos-retirement-agent-delivery.mjs';
import { macosRetirementAgents } from './macos-retirement-locks/agents.mjs';
import { approvedRegularArtifact } from './node-toolchain-archive.mjs';
import { NODE_HEADERS_ARTIFACT, nodeArtifactFor } from './node-toolchain-contract.mjs';
import { inspectBlueprintRoot } from './p2-standing-blueprint-root.mjs';
import { productDocumentationDescendant } from './p5-standing-consistency-lib.mjs';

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

function productCheckout(root) {
  return {
    productHead: gitOutput(root, ['rev-parse', '--verify', 'HEAD']),
    productCommitsSinceTested: (ancestor, descendant) =>
      gitOutput(root, ['rev-list', '--first-parent', '--reverse', `${ancestor}..${descendant}`])
        .split('\n')
        .filter(Boolean)
        .map((commit) => ({
          commit,
          parentCount: gitOutput(root, ['rev-list', '--parents', '-n', '1', commit]).split(' ').length - 1,
          paths: gitOutput(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]).split('\n').filter(Boolean),
        })),
    productFirstParent: (commit) => gitOutput(root, ['rev-parse', `${commit}^`]),
    productFileText: (commit, path) => {
      const result = spawnSync('/usr/bin/git', ['show', `${commit}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 });
      if (result.error !== undefined || result.status !== 0) throw new Error('MACOS_REAL_SCOPE_INVALID: product document cannot be read');
      return result.stdout;
    },
  };
}

function assertExactRepositories(plan, blueprintRoot) {
  const manifest = JSON.parse(readFileSync(resolve(blueprintRoot, 'manifest.json'), 'utf8'));
  const executionRecordPath = manifest.status?.p6_execution === undefined ? 'docs/p5-execution-record.md' : manifest.status.p6_execution.productExecutionRecord;
  if (!productDocumentationDescendant(productCheckout(plan.repositoryRoot), plan.productCommit, executionRecordPath)) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: repository HEAD is not the reviewed candidate or its append-only documentation successor');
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
  assertMacosPlatformCandidate(manifest, plan.productCommit, gitOutput(plan.repositoryRoot, ['rev-parse', `${plan.productCommit}^{tree}`]));
}

function assertNativeInstallations(plan) {
  const browserRoot = lstatSync(plan.playwrightBrowsersPath);
  if (!browserRoot.isDirectory() || browserRoot.isSymbolicLink()) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: Playwright browser installation is not one directory');
  }
  const nativeRootMetadata = lstatSync(plan.nativeAgentRoot);
  if (!nativeRootMetadata.isDirectory() || nativeRootMetadata.isSymbolicLink()) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: native Agent root is not one isolated directory');
  }
  const nativeRoot = realpathSync.native(plan.nativeAgentRoot);
  const dependencies = lstatSync(plan.openCodeDependencies.root);
  const dependencyRelative = relative(nativeRoot, realpathSync.native(plan.openCodeDependencies.root));
  if (
    !dependencies.isDirectory() ||
    dependencies.isSymbolicLink() ||
    dependencyRelative === '' ||
    dependencyRelative === '..' ||
    dependencyRelative.startsWith(`..${sep}`) ||
    isAbsolute(dependencyRelative)
  ) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: OpenCode native dependencies escape the isolated installation');
  }
  const plugin = JSON.parse(readFileSync(join(plan.openCodeDependencies.root, 'node_modules/@opencode-ai/plugin/package.json'), 'utf8'));
  if (plugin.version !== plan.childProcesses.find(({ cell }) => cell === 'opencode').nativeVersion) {
    throw new Error('MACOS_REAL_SCOPE_INVALID: OpenCode native plugin dependency version differs');
  }

  for (const command of plan.childProcesses) {
    if (command.nativeExecutable === undefined) continue;
    if (nativeExecutableDigest(nativeRoot, command.cell, command.nativeExecutable) !== command.nativeExecutableSha256) {
      throw new Error(`MACOS_REAL_SCOPE_INVALID: ${command.cell} native executable changed after planning`);
    }
    if (command.nativeArtifactSha256 !== undefined && verifyMacosRetirementInstallation(plan.nativeAgentRoot, command.cell) !== command.nativeArtifactSha256) {
      throw new Error(`MACOS_REAL_SCOPE_INVALID: ${command.cell} native delivery changed after planning`);
    }
  }
}

function nativeExecutableDigest(nativeRoot, cell, executable) {
  const target = realpathSync.native(executable);
  const within = relative(nativeRoot, target);
  if (within === '' || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within) || !statSync(target).isFile()) {
    throw new Error(`MACOS_REAL_SCOPE_INVALID: ${cell} native executable escapes its isolated installation`);
  }
  return createHash('sha256').update(readFileSync(target)).digest('hex');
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
const verifiedNodeArchive = approvedRegularArtifact(
  requiredEnvironment('SAPILUME_VERIFIED_NODE_ARCHIVE'),
  nodeArtifactFor(process.platform, process.arch),
  (detail) => {
    throw new Error(`MACOS_REAL_SCOPE_INVALID: verified Node archive ${detail}`);
  },
);
const verifiedHeadersArchive = approvedRegularArtifact(requiredEnvironment('SAPILUME_VERIFIED_HEADERS_ARCHIVE'), NODE_HEADERS_ARTIFACT, (detail) => {
  throw new Error(`MACOS_REAL_SCOPE_INVALID: verified Node headers archive ${detail}`);
});
const nativeAgentRoot = requiredEnvironment('SAPILUME_MACOS_REAL_AGENT_ROOT');
const nativeRoot = realpathSync.native(nativeAgentRoot);
const nativeVersions = JSON.parse(requiredEnvironment('SAPILUME_MACOS_REAL_AGENT_VERSIONS'));
const nativeExecutableDigests = Object.fromEntries(
  Object.entries(macosRealNativeExecutables(nativeAgentRoot)).map(([cell, executable]) => [cell, nativeExecutableDigest(nativeRoot, cell, executable)]),
);
const nativeRetirementArtifacts = Object.fromEntries(
  Object.keys(macosRetirementAgents)
    .filter((agent) => existsSync(join(nativeAgentRoot, agent, 'sapilume-native-delivery.json')))
    .map((agent) => [agent, verifyMacosRetirementInstallation(nativeAgentRoot, agent)]),
);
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
  verifiedNodeArchive,
  verifiedHeadersArchive,
  playwrightBrowsersPath: requiredEnvironment('SAPILUME_MACOS_REAL_PLAYWRIGHT_BROWSERS_PATH'),
  temporaryParent: tmpdir(),
  tempRoot: requiredEnvironment('SAPILUME_MACOS_REAL_TEMP_ROOT'),
  nativeAgentRoot,
  nativeVersions,
  nativeExecutableDigests,
  nativeRetirementArtifacts,
  openCodeDependenciesLockSha256: createHash('sha256')
    .update(readFileSync(join(nativeAgentRoot, 'opencode', 'native-plugin-dependencies', 'package-lock.json')))
    .digest('hex'),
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
  const controller = new AbortController();
  let currentCell;
  for (const [signal, exitCode] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    process.once(signal, () => {
      if (controller.signal.aborted) return;
      process.exitCode = exitCode;
      controller.abort();
      child?.kill(signal);
    });
  }

  await runMacosRealWithCleanup(async () => {
    try {
      for (const command of plan.childProcesses) {
        currentCell = command.cell;
        process.stdout.write(`macOS platform cell ${command.cell}: START\n`);
        if (controller.signal.aborted) throw new Error('macOS-real execution interrupted');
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
          // Browser fixtures own short, random temp roots; nesting them here would exceed macOS Unix-socket path limits.
          TMPDIR: command.cell === 'control-center-render-a11y' ? plan.temporaryParent : plan.tempRoot,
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
          SAPILUME_MACOS_REAL_OPENCODE_DEPENDENCIES: plan.openCodeDependencies.root,
          SAPILUME_MACOS_REAL_OPENCODE_DEPENDENCIES_LOCK_SHA256: plan.openCodeDependencies.lockSha256,
          SAPILUME_MACOS_REAL_TEMP_ROOT: plan.tempRoot,
          SAPILUME_MACOS_REAL_KEYCHAIN: plan.keychainPath,
          SAPILUME_MACOS_REAL_LAUNCHD_LABEL: plan.launchdLabel,
          PLAYWRIGHT_BROWSERS_PATH: plan.playwrightBrowsersPath,
          ...(command.nativeExecutable === undefined
            ? {}
            : {
                SAPILUME_MACOS_REAL_AGENT: command.cell,
                SAPILUME_MACOS_REAL_AGENT_EXECUTABLE: command.nativeExecutable,
                SAPILUME_MACOS_REAL_AGENT_VERSION: command.nativeVersion,
              }),
        };
        if (command.nativeExecutable !== undefined) {
          const version = await runMacosAgentVersionProbe(command, (argumentsList, timeout) =>
            runMacosNativeCommand(command.nativeExecutable, argumentsList, {
              cwd: plan.repositoryRoot,
              timeout,
              env: isolatedEnvironment,
              signal: controller.signal,
            }),
          );
          process.stdout.write(`macOS platform cell ${command.cell}: native ${version}\n`);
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
        const result = exitCode === 0 ? 'PASS' : `FAIL (${exitCode})`;
        process.stdout.write(`macOS platform cell ${command.cell}: ${result}\n`);
        if (exitCode !== 0) {
          process.exitCode ??= exitCode;
          break;
        }
      }
    } catch (error) {
      process.stdout.write(`macOS platform cell ${currentCell}: FAIL (1)\n`);
      throw error;
    }
  }, cleanup);
}
