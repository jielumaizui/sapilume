import { createHash } from 'node:crypto';
import { posix as macosPath } from 'node:path';

const { isAbsolute, join, relative, resolve, sep } = macosPath;

const authorizationVariable = 'SAPILUME_ALLOW_MACOS_REAL_TESTS';
const digestPattern = /^sha256:[0-9a-f]{64}$/u;
const productCommitPattern = /^[0-9a-f]{40}$/u;
const labelPattern = /^com\.sapilume\.core\.test\.[a-z0-9][a-z0-9-]{7,63}$/u;
const leafPattern = /^sapilume-macos-real-[a-z0-9][a-z0-9-]{7,63}$/u;
const nativeAgentTests = Object.freeze([
  [
    'claude-code',
    'src/adapters/claude-code/claude-code-native-history-source.test.ts',
    'src/adapters/claude-code/claude-code-hook-installer.test.ts',
    'claude',
  ],
  ['codex', 'src/adapters/codex/codex-native-history-source.test.ts', 'src/adapters/codex/codex-plugin-installer.test.ts', 'codex'],
  [
    'openclaw',
    'src/adapters/openclaw/openclaw-native-history-source.test.ts',
    'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
    'openclaw',
  ],
  [
    'hermes',
    'src/adapters/hermes/hermes-native-history-source.test.ts',
    'src/adapters/hermes/hermes-plugin-installer.test.ts',
    'hermes',
    ['plugins', 'list', '--enabled', '--user', '--json'],
  ],
  ['opencode', 'src/adapters/opencode/opencode-native-history-source.test.ts', 'src/adapters/opencode/opencode-plugin-installer.test.ts', 'opencode'],
  ['cline', 'src/adapters/cline/cline-native-history-source.test.ts', 'src/adapters/cline/cline-plugin-installer.test.ts', 'cline'],
]);

export function macosRealNativeExecutables(nativeAgentRoot) {
  return Object.fromEntries(nativeAgentTests.map(([cell, , , executable]) => [cell, join(nativeAgentRoot, cell, 'bin', executable)]));
}

function invalid(detail) {
  throw new Error(`MACOS_REAL_SCOPE_INVALID: ${detail}`);
}

function exactString(value, name) {
  if (typeof value !== 'string' || value.length < 1 || value.includes('\0')) invalid(`${name} is absent or invalid`);
  return value;
}

function absoluteMacosPath(value, name) {
  const path = exactString(value, name);
  if (!isAbsolute(path)) invalid(`${name} must be an absolute macOS path`);
  return resolve(path);
}

export function buildMacosRealPlan(input) {
  if (input.platform !== 'darwin') invalid('test:macos-real is supported only on macOS');
  if (!Number.isSafeInteger(input.uid) || input.uid < 0) invalid('current uid is invalid');
  const repositoryRoot = absoluteMacosPath(input.repositoryRoot, 'repositoryRoot');
  const productCommit = exactString(input.productCommit, 'productCommit');
  if (!productCommitPattern.test(productCommit)) invalid('productCommit must be one exact 40-character Git SHA');
  const blueprintCommit = exactString(input.blueprintCommit, 'blueprintCommit');
  if (!productCommitPattern.test(blueprintCommit)) invalid('blueprintCommit must be one exact 40-character Git SHA');
  if (!['arm64', 'x64'].includes(input.architecture)) invalid('macOS architecture must be arm64 or x64');
  const osVersion = exactString(input.osVersion, 'osVersion');
  const osBuild = exactString(input.osBuild, 'osBuild');
  const nodeExecutable = absoluteMacosPath(input.nodeExecutable, 'nodeExecutable');
  const verifiedNodeArchive = absoluteMacosPath(input.verifiedNodeArchive, 'verifiedNodeArchive');
  const verifiedHeadersArchive = absoluteMacosPath(input.verifiedHeadersArchive, 'verifiedHeadersArchive');
  const playwrightBrowsersPath = absoluteMacosPath(input.playwrightBrowsersPath, 'playwrightBrowsersPath');
  const lockedPnpm = (...argumentsList) => [
    join(repositoryRoot, 'scripts', 'run-locked-pnpm.mjs'),
    '--node-archive',
    verifiedNodeArchive,
    '--node-headers-archive',
    verifiedHeadersArchive,
    '--',
    ...argumentsList,
  ];
  const temporaryParent = absoluteMacosPath(input.temporaryParent, 'temporaryParent');
  const tempRoot = absoluteMacosPath(input.tempRoot, 'tempRoot');
  const nativeAgentRoot = absoluteMacosPath(input.nativeAgentRoot, 'nativeAgentRoot');
  if (!/^[a-f0-9]{64}$/u.test(input.openCodeDependenciesLockSha256 ?? '')) invalid('OpenCode dependency lock digest is absent or invalid');
  const relativeRoot = relative(temporaryParent, tempRoot);
  if (
    relativeRoot.length < 1 ||
    relativeRoot.includes(sep) ||
    relativeRoot === '..' ||
    relativeRoot.startsWith(`..${sep}`) ||
    !leafPattern.test(relativeRoot)
  ) {
    invalid('temporary root must be one dedicated leaf in the system temporary directory');
  }
  const relativeNativeRoot = relative(temporaryParent, nativeAgentRoot);
  if (relativeNativeRoot.length < 1 || relativeNativeRoot.includes(sep) || !leafPattern.test(relativeNativeRoot)) {
    invalid('native Agent root must be one dedicated leaf in the system temporary directory');
  }
  if (nativeAgentRoot === tempRoot) invalid('native Agent root must be different from the temporary root');
  const launchdLabel = exactString(input.launchdLabel, 'launchdLabel');
  if (!labelPattern.test(launchdLabel)) invalid('launchd label is outside the dedicated test namespace');
  const keychainPath = join(tempRoot, 'isolated-test.keychain-db');
  const plistPath = join(tempRoot, 'Library', 'LaunchAgents', `${launchdLabel}.plist`);
  const withoutDigest = {
    schema: 'SAPILUME_MACOS_REAL_PLAN_V1',
    platform: 'darwin',
    uid: input.uid,
    repositoryRoot,
    productCommit,
    blueprintCommit,
    architecture: input.architecture,
    osVersion,
    osBuild,
    verifiedNodeArchive,
    verifiedHeadersArchive,
    playwrightBrowsersPath,
    temporaryParent,
    tempRoot,
    nativeAgentRoot,
    openCodeDependencies: {
      root: join(nativeAgentRoot, 'opencode', 'native-plugin-dependencies'),
      lockSha256: input.openCodeDependenciesLockSha256,
    },
    keychainPath,
    launchdLabel,
    launchdTarget: `gui/${input.uid}/${launchdLabel}`,
    plistPath,
    logs: {
      stdoutPath: join(tempRoot, 'logs', 'core.stdout.log'),
      stderrPath: join(tempRoot, 'logs', 'core.stderr.log'),
    },
    childProcesses: [
      {
        cell: 'shared-preflight',
        executable: nodeExecutable,
        arguments: lockedPnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.macos-real.config.ts'),
      },
      {
        cell: 'core-lifecycle-search-safety',
        executable: nodeExecutable,
        arguments: lockedPnpm(
          '--filter',
          '@sapilume/core',
          'exec',
          'vitest',
          'run',
          'src/adapters/loopback-http/judgment-routes.test.ts',
          'src/adapters/sqlite/judgment-feedback.integration.test.ts',
          'src/modules/source-evidence/external-evidence-search.test.ts',
          'src/adapters/external-search/public-web-transport.test.ts',
          'src/adapters/capability-runtime/quickjs-runtime.test.ts',
          'src/adapters/capability-runtime/quickjs-child.integration.test.ts',
          'src/adapters/capability-runtime/quickjs-packaged-runtime.test.ts',
          'src/adapters/capability-runtime/quickjs-bootstrap.test.ts',
          'src/modules/action/action-lifecycle.test.ts',
          'src/support/request-quiescence.test.ts',
          'src/composition/backup-restore.test.ts',
          'src/modules/evolution/capability-learning-lifecycle.test.ts',
        ),
      },
      {
        cell: 'control-center-render-a11y',
        executable: nodeExecutable,
        arguments: lockedPnpm('test:e2e'),
      },
      ...nativeAgentTests.map(([cell, nativeTest, installerTest, nativeExecutable, nativePreparationArguments]) => ({
        cell,
        nativeExecutable: join(nativeAgentRoot, cell, 'bin', nativeExecutable),
        ...nativeAgentEvidence(input, cell),
        ...(nativePreparationArguments === undefined ? {} : { nativePreparationArguments }),
        executable: nodeExecutable,
        arguments: lockedPnpm(
          '--filter',
          '@sapilume/core',
          'exec',
          'vitest',
          'run',
          `src/platform/macos-native-${cell}.integration.test.ts`,
          nativeTest,
          installerTest,
          ...(cell === 'openclaw' ? ['src/adapters/openclaw/openclaw-public-config-plugin-observation.test.ts'] : []),
          'src/adapters/agent-connector/agent-connector-binding.integration.test.ts',
          'src/adapters/sqlite/judgment-feedback.integration.test.ts',
          ...(cell === 'codex' ? ['src/adapters/agent-connector/agent-connector-capability-exchange.test.ts'] : []),
        ),
      })),
    ],
  };
  const planDigest = `sha256:${createHash('sha256')
    .update(Buffer.from(JSON.stringify(withoutDigest), 'utf8'))
    .digest('hex')}`;
  return Object.freeze({ ...withoutDigest, planDigest });
}

function nativeAgentEvidence(input, cell) {
  const nativeVersion = input.nativeVersions?.[cell];
  const supportedShape = cell === 'openclaw' ? /^\d{4}\.\d+\.\d+(?:-[1-9]\d*)?$/u : /^\d+\.\d+\.\d+$/u;
  if (typeof nativeVersion !== 'string' || !supportedShape.test(nativeVersion)) invalid(`${cell} requires an exact stable release in the run inputs`);
  const nativeExecutableSha256 = input.nativeExecutableDigests?.[cell];
  if (!/^[a-f0-9]{64}$/u.test(nativeExecutableSha256 ?? '')) invalid(`${cell} requires an exact native executable SHA-256`);
  const nativeArtifactSha256 = input.nativeRetirementArtifacts?.[cell];
  if (nativeArtifactSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(nativeArtifactSha256)) invalid(`${cell} verified macOS delivery artifact is invalid`);
  return { nativeVersion, nativeExecutableSha256, ...(nativeArtifactSha256 === undefined ? {} : { nativeArtifactSha256 }) };
}

export function assertMacosPlatformCandidate(manifest, productCommit, productTree) {
  const execution = manifest.status?.p6_execution;
  const repairs = execution?.repair_candidates === undefined ? [] : execution.repair_candidates;
  if (!Array.isArray(repairs)) invalid('P6 repair candidates must be an ordered array');
  const repaired = repairs.length > 0;
  const candidate =
    execution === undefined
      ? manifest.status?.p5_execution?.p5_09_tracks?.platform
      : execution.local_slice_status?.['07'] === 'IMPLEMENTED'
        ? repaired
          ? repairs.at(-1)
          : execution.local_slice_receipts?.['07']
        : undefined;
  const testedCommit = execution === undefined ? candidate?.tested_product_commit : candidate?.resulting_product_commit;
  const testedTree = repaired ? candidate?.product_tree : candidate?.tested_product_tree;
  if (
    !productCommitPattern.test(productCommit ?? '') ||
    !productCommitPattern.test(productTree ?? '') ||
    manifest.status?.current_product_head !== productCommit ||
    testedCommit !== productCommit ||
    testedTree !== productTree
  ) {
    invalid('product SHA/tree is not the exact current platform candidate in the blueprint');
  }
}

function nativeDiagnostic(result) {
  return `exit=${result.status}, error=${result.error?.code ?? result.error?.message ?? 'none'}; ${(result.stderr ?? '').trim().slice(-4096)}`;
}

export function verifyMacosAgentVersion(command, result) {
  if (result.status !== 0 || result.error !== undefined) invalid(`${command.cell} native CLI did not run: ${nativeDiagnostic(result)}`);
  const pattern = command.cell === 'openclaw' ? /\bv?(\d{4}\.\d+\.\d+(?:-[1-9]\d*)?)(?=\s|$)/u : /\bv?(\d+\.\d+\.\d+)(?=\s|$)/u;
  const actual = pattern.exec(result.stdout)?.[1] ?? null;
  if (actual !== command.nativeVersion) invalid(`${command.cell} native CLI version differs: expected ${command.nativeVersion}, observed ${actual}`);
  return actual;
}

export async function runMacosAgentVersionProbe(command, execute) {
  // Hermes metadata commands do not initialize a new profile's dependency environment.
  // The public plugin-list command prepares a full cold dependency environment,
  // with a separate bounded setup budget; version lookup stays at 15 seconds.
  if (command.nativePreparationArguments !== undefined) {
    const prepared = await execute(command.nativePreparationArguments, 120_000);
    if (prepared.status !== 0 || prepared.error !== undefined) invalid(`${command.cell} native profile preparation failed: ${nativeDiagnostic(prepared)}`);
  }
  const result = await execute(['--version'], 15_000);
  verifyMacosAgentVersion(command, result);
  return result.stdout.trim();
}

export function authorizeMacosRealExecution(plan, suppliedDigest, environment) {
  if (environment[authorizationVariable] !== '1') invalid(`execution requires explicit opt-in with ${authorizationVariable}=1`);
  if (typeof suppliedDigest !== 'string' || !digestPattern.test(suppliedDigest)) invalid('execution plan digest is absent or malformed');
  if (suppliedDigest !== plan.planDigest) invalid('reviewed plan digest differs from the exact execution plan');
}
