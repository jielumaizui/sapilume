import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const SUITES = ['claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode'];
const DELETED_PATHS = [
  'apps/core/src/composition/cline-plugin-lifecycle.ts',
  'apps/core/src/composition/core-service-uninstall.ts',
  'apps/core/src/composition/external-change-inventory.ts',
  'apps/core/src/composition/hermes-plugin-lifecycle.ts',
  'apps/core/src/composition/installer-opencode-plugin.test.ts',
  'apps/core/src/composition/installer.ts',
  'apps/core/src/composition/openclaw-plugin-lifecycle.ts',
  'apps/core/src/composition/opencode-plugin-lifecycle.ts',
];

function fail(message) {
  throw new Error(`P2_PLATFORM_RELIABILITY_CHECK_FAILED: ${message}`);
}

function repositoryRoot(argv) {
  if (argv.length === 0) return resolve(import.meta.dirname, '..');
  if (argv.length === 2 && argv[0] === '--root') return resolve(argv[1]);
  fail('usage: [--root <repository>]');
}

const root = repositoryRoot(process.argv.slice(2));
const read = (path) => readFileSync(join(root, path), 'utf8');
for (const path of ['.github/workflows/p2-windows-validation.yml', '.github/workflows/p2-windows-shared-preflight.yml']) {
  if (!existsSync(join(root, path))) fail(`Windows eight-cell workflow is missing: ${path}`);
}
const orchestrator = read('.github/workflows/p2-windows-validation.yml');
const sharedPreflight = read('.github/workflows/p2-windows-shared-preflight.yml');
const reusable = read('.github/workflows/p2-windows-reusable.yml');
const packageJson = JSON.parse(read('package.json'));

function requireText(source, text, detail) {
  if (!source.includes(text)) fail(detail);
}

function requireCount(source, text, expected, detail) {
  if (source.split(text).length - 1 !== expected) fail(detail);
}

function windowsOwnerOnlySecurityContextConsumer(name) {
  return [
    `bool ${name}(napi_env env, HANDLE file, const std::string& path) {`,
    '  std::vector<BYTE> user;',
    '  std::vector<BYTE> system;',
    '  std::vector<BYTE> administrators;',
    '  if (!current_security_context_owns_windows_path(env, file, path, &user, &system, &administrators))',
  ].join('\n');
}

function requireReadOnlyPermissions(source, expectedBlocks, detail) {
  const lines = source.split('\n');
  let blocks = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const start = /^(\s*)permissions:\s*$/u.exec(lines[index]);
    if (start === null) continue;
    blocks += 1;
    const indent = start[1].length;
    const entries = [];
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
      const currentIndent = line.length - line.trimStart().length;
      if (currentIndent <= indent) {
        index -= 1;
        break;
      }
      entries.push(line.trim());
    }
    if (entries.length !== 1 || entries[0] !== 'contents: read') fail(detail);
  }
  if (blocks !== expectedBlocks) fail(detail);
}

function triggerPathExists(pattern) {
  const wildcard = pattern.search(/[*?]/u);
  if (wildcard < 0) return existsSync(join(root, pattern));
  const prefix = pattern.slice(0, wildcard).replace(/\/$/u, '');
  if (existsSync(join(root, prefix))) return true;
  const parent = dirname(prefix);
  const leafPrefix = prefix.slice(parent.length + (parent === '.' ? 0 : 1));
  const absoluteParent = join(root, parent);
  return existsSync(absoluteParent) && readdirSync(absoluteParent, { encoding: 'utf8' }).some((name) => name.startsWith(leafPrefix));
}

requireText(orchestrator, 'workflow_dispatch:', 'Windows orchestrator has no manual trigger');
requireText(orchestrator, 'push:', 'Windows orchestrator has no publication trigger');
requireReadOnlyPermissions(orchestrator, 9, 'Windows orchestrator permissions drifted');
requireText(orchestrator, 'uses: ./.github/workflows/p2-windows-shared-preflight.yml', 'Windows orchestrator bypasses the shared preflight owner');
for (const suite of SUITES) {
  requireText(orchestrator, `needs: shared-preflight`, `${suite} is not blocked by the shared preflight`);
  requireText(orchestrator, `uses: ./.github/workflows/p2-${suite}-windows.yml`, `${suite} is absent from the Windows orchestrator`);
}
if ((orchestrator.match(/^\s*needs:\s*shared-preflight\s*$/gmu) ?? []).length !== SUITES.length) {
  fail('Windows orchestrator must gate exactly seven x64 suites behind shared preflight');
}
if ((orchestrator.match(/^\s*uses:\s*\.\/\.github\/workflows\/p2-[^\s]+-windows\.yml\s*$/gmu) ?? []).length !== SUITES.length) {
  fail('Windows orchestrator must call exactly seven x64 suite workflows');
}
requireText(sharedPreflight, 'workflow_call:', 'shared preflight must be reusable-only');
if (/^\s{2}(?:push|pull_request|workflow_dispatch):/mu.test(sharedPreflight)) fail('shared preflight has an independent trigger');
if (/^\s*strategy:\s*$/mu.test(sharedPreflight)) fail('x64-only shared preflight must not expand a platform matrix');
requireText(sharedPreflight, 'runner: windows-2022', 'shared preflight must use only the formal-support x64 runner');
if (sharedPreflight.includes('windows-11-arm')) fail('unsupported Windows ARM64 runner returned to the active preflight');
requireText(sharedPreflight, 'uses: ./.github/workflows/p2-windows-reusable.yml', 'shared preflight bypasses the reusable cell owner');
requireText(sharedPreflight, 'suite: shared-preflight', 'shared preflight uses the wrong logical suite');
requireReadOnlyPermissions(sharedPreflight, 2, 'shared preflight permissions drifted');
if (/^\s*strategy:\s*$/mu.test(reusable)) fail('reusable cell owner must not expand an architecture matrix');
requireText(reusable, 'runner:', 'reusable cell owner has no explicit runner input');
requireText(reusable, 'runs-on: ${{ inputs.runner }}', 'reusable cell owner does not honor the explicit runner');
requireReadOnlyPermissions(reusable, 1, 'reusable workflow permissions drifted');
requireText(reusable, 'persist-credentials: false', 'checkout credentials must not persist');
if (reusable.indexOf('- name: Create isolated runner roots') >= reusable.indexOf('- name: Checkout exact event commit')) {
  fail('isolated profile roots must exist before checkout consumes the job environment');
}
const stepsOffset = reusable.indexOf('    steps:');
if (stepsOffset < 0 || reusable.slice(0, stepsOffset).includes('${{ runner.')) {
  fail('runner context must not be evaluated before a runner starts');
}
requireText(reusable, 'retention-days: 1', 'remote receipts must expire after one day');
requireText(reusable, 'if-no-files-found: error', 'missing remote receipt must fail');
requireText(reusable, 'name: p2-${{ inputs.suite }}-${{ runner.arch }}-${{ github.sha }}', 'remote receipt artifact is not bound to the exact event commit');
requireText(reusable, "schema = 'P2_WINDOWS_CELL_OUTCOME_V2'", 'failed Windows cells have no typed eight-cell outcome receipt');
if (reusable.includes("'ARM64' { 'arm64' }")) fail('reusable Windows owner still accepts unsupported ARM64 runners');
requireText(reusable, "initialize = '${{ steps.initialize.outcome }}'", 'cell outcome omits isolated-root initialization');
requireText(reusable, "toolchain = '${{ steps.toolchain.outcome }}'", 'cell outcome does not bind the failed stage');
requireText(reusable, "preflight = '${{ steps.preflight.outcome }}'", 'cell outcome omits shared preflight');
requireText(reusable, "inputs.suite == 'shared-preflight'", 'reusable cell owner cannot select the shared preflight');
requireText(reusable, 'run check:p2-windows-shared-preflight', 'shared preflight does not use its canonical script owner');
requireText(reusable, 'path: ${{ runner.temp }}/sapilume-cell-evidence', 'cell artifact omits failure evidence');
if ((reusable.match(/^\s*if: always\(\)$/gmu) ?? []).length !== 2) fail('cell outcome and artifact must survive every failed stage');
requireText(reusable, 'scripts/print-node-toolchain-download-contract.mjs', 'exact toolchain download owner is absent');
requireText(reusable, 'scripts/run-locked-pnpm.mjs', 'published pnpm resolver is absent');
requireText(reusable, 'contract.nodeHeaders.url', 'independently authenticated Node headers download is absent');
requireText(reusable, 'contract.nodeImportLibrary.url', 'independently authenticated Node import library download is absent');
requireText(reusable, '--node-headers-archive', 'verified Node headers do not reach every native-build owner');
if ((reusable.match(/--node-import-library/gmu) ?? []).length !== 5) {
  fail('verified Node import library must reach install, preflight, Agent install, suite, and receipt owners');
}
for (const [variable, relativePath] of Object.entries({
  SAPILUME_DATA_DIR: 'sapilume-data',
  CODEX_HOME: 'sapilume-codex',
  CLAUDE_CONFIG_DIR: 'sapilume-claude',
  OPENCODE_CONFIG_DIR: 'sapilume-opencode',
  HERMES_HOME: 'sapilume-hermes',
  CLINE_HOME: 'sapilume-cline',
  OPENCLAW_STATE_DIR: 'sapilume-openclaw',
  OPENCLAW_CONFIG_PATH: 'sapilume-openclaw/openclaw.json',
  USERPROFILE: 'sapilume-user-profile',
  APPDATA: 'sapilume-user-profile/AppData/Roaming',
  LOCALAPPDATA: 'sapilume-user-profile/AppData/Local',
  NPM_CONFIG_USERCONFIG: 'sapilume-user-profile/npmrc',
  TEMP: 'sapilume-temp',
  TMP: 'sapilume-temp',
})) {
  requireText(reusable, `${variable} = Join-Path $env:RUNNER_TEMP '${relativePath}'`, `${variable} escaped runner.temp`);
}
requireText(reusable, '$env:GITHUB_ENV', 'isolated runner environment is not published to later steps');
const windowsSharedPreflight = read('scripts/p2-windows-shared-preflight.mjs');
requireText(
  windowsSharedPreflight,
  "const CORE_SERIAL_TESTS = ['src/composition/stable-launcher-bundle.integration.test.ts'];",
  'stable launcher integration lost its isolated Core preflight denominator',
);
requireText(
  windowsSharedPreflight,
  "['--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...CORE_SERIAL_TESTS]",
  'stable launcher integration again contends with the parallel Core smoke set',
);
if (
  windowsSharedPreflight
    .slice(windowsSharedPreflight.indexOf('const CORE_SMOKE_TESTS'), windowsSharedPreflight.indexOf('const CORE_SERIAL_TESTS'))
    .includes('stable-launcher-bundle')
) {
  fail('stable launcher integration remains in the parallel Core smoke set');
}

for (const match of reusable.matchAll(/^\s*uses:\s*([^\s#]+)/gmu)) {
  const action = match[1];
  if (!/^actions\/(?:checkout|upload-artifact)@[a-f0-9]{40}$/u.test(action)) {
    fail(`external action is not an approved immutable SHA: ${action}`);
  }
}
if (
  /pnpm\/action-setup|actions\/setup-node|@(?![a-f0-9]{40}(?:\s|$))/u.test(
    reusable
      .split('\n')
      .filter((line) => line.includes('uses: actions/'))
      .join('\n'),
  )
)
  fail('mutable or duplicate toolchain action remains');

for (const suite of SUITES) {
  const path = `.github/workflows/p2-${suite}-windows.yml`;
  const workflow = read(path);
  requireText(workflow, 'workflow_call:', `${suite} must be reusable-only`);
  if (/^\s{2}(?:push|pull_request|workflow_dispatch):/mu.test(workflow)) fail(`${suite} has an independent trigger`);
  requireText(workflow, 'uses: ./.github/workflows/p2-windows-reusable.yml', `${suite} bypasses the reusable owner`);
  requireText(workflow, `suite: ${suite}`, `${suite} caller is bound to the wrong suite`);
  requireText(workflow, 'runner: windows-2022', `${suite} must run only on the formal-support x64 runner`);
  if (workflow.includes('shared-preflight') || /^\s*strategy:\s*$/mu.test(workflow)) fail(`${suite} repeats the shared preflight or a platform matrix`);
  requireReadOnlyPermissions(workflow, 2, `${suite} permissions drifted`);
  const callerUses = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gmu)].map((match) => match[1]);
  if (callerUses.some((value) => !value.startsWith('./'))) fail(`${suite} caller owns an external action`);
  const paths = [...workflow.matchAll(/^\s*- '([^']+)'\s*$/gmu)].map((match) => match[1]);
  for (const pathPattern of paths) {
    if (!triggerPathExists(pathPattern)) fail(`${suite} trigger references a missing path: ${pathPattern}`);
  }
}

const workflowText = readdirSync(join(root, '.github/workflows'), { encoding: 'utf8' })
  .filter((name) => name.endsWith('.yml'))
  .map((name) => read(`.github/workflows/${name}`))
  .join('\n');
if (/\$\{\{\s*(?:secrets\.|github\.token\b)/u.test(workflowText)) {
  fail('Windows workflows must not consume repository secrets or the ambient token');
}
for (const deleted of DELETED_PATHS) {
  if (workflowText.includes(deleted)) fail(`deleted production path remains in a workflow: ${deleted}`);
}

const gateRuntime = read('scripts/p2-gate-runtime.mjs');
const lockedPnpm = read('scripts/run-locked-pnpm.mjs');
const headers = read('scripts/prepare-node-build-headers.mjs');
const bootstrap = read('scripts/bootstrap-node-toolchain.mjs');
const archives = read('scripts/node-toolchain-archive.mjs');
const gitAttributes = read('.gitattributes');
const nativeHeaders = read('packages/agent-connector-bridge/native/secure_files_common.h');
const nativeDesktop = read('packages/agent-connector-bridge/native/secure_files_windows_desktop.cc');
const nativePosixBase = read('packages/agent-connector-bridge/native/secure_files_posix_base.cc');
const nativePosixInternal = read('packages/agent-connector-bridge/native/secure_files_posix_internal.h');
const nativeWindowsCredentials = read('packages/agent-connector-bridge/native/secure_files_windows_credentials.cc');
const nativeWindowsBasic = read('packages/agent-connector-bridge/native/secure_files_windows_basic.cc');
const nativeWindowsInternal = read('packages/agent-connector-bridge/native/secure_files_windows_internal.h');
const nativeWindowsOwner = read('packages/agent-connector-bridge/native/secure_files_windows_owner.cc');
const nativeWindowsSecurity = read('packages/agent-connector-bridge/native/secure_files_windows_security.cc');
const nativeWindowsToken = read('packages/agent-connector-bridge/native/secure_files_windows_token.cc');
const nativeWindowsProcess = read('packages/agent-connector-bridge/native/secure_files_windows_process.cc');
const windowsCoreService = read('packages/agent-connector-bridge/src/windows-core-service.ts');
const nativeBinding = read('packages/agent-connector-bridge/binding.gyp');
const stableLauncherMain = read('apps/core/src/composition/stable-launcher-main.ts');
const stableLauncherFiles = read('apps/core/src/composition/stable-launcher-files.ts');
const packageCandidate = read('apps/core/src/composition/package-candidate.ts');
const installationReset = read('apps/core/src/composition/installation-reset.ts');
const agentAdapterStack = read('apps/core/src/composition/agent-adapter-stack.ts');
const rootAgentAdapterTest = read('apps/core/src/composition/root-agent-adapter-composition.test.ts');
const agentInstaller = read('scripts/install-p2-windows-agent.mjs');
const processMemory = read('apps/core/performance/process-memory.ts');
const processLock = read('apps/core/src/composition/process-directory-lock.ts');
const nativeApi = read('packages/agent-connector-bridge/native/secure_files.cc');
const nativeTypes = read('packages/agent-connector-bridge/src/secure-native-files.ts');
const noFollowOwner = read('apps/core/src/platform/open-regular-file-no-follow.ts');
const fsTargetDiscipline = read('apps/core/src/composition/fs-target-discipline.ts');
const portableArchiveExport = read('apps/core/src/composition/portable-archive-export.ts');
const backupRestore = read('apps/core/src/composition/backup-restore.ts');
const supportBundle = read('apps/core/src/composition/support-bundle.ts');
const buildReceipt = read('scripts/build-with-receipt.mjs');
const developmentExecutableGeneration = read('scripts/build-development-executable-generation.mjs');
const developmentExecutableGenerationTest = read('scripts/build-development-executable-generation.test.mjs');
const developmentExecutableContractOwner = read('apps/core/src/composition/development-executable-contract.ts');
const stableRuntimeContractOwner = read('apps/core/src/composition/stable-runtime-contract.ts');
const developmentInstallArtifacts = read('apps/core/src/composition/development-install-artifacts.ts');
const lifecycleInstallPreparation = read('apps/core/src/composition/installation-lifecycle-install-preparation.ts');
const stableLauncherAttestation = read('apps/core/src/composition/stable-launcher-attestation.ts');
const packageUpgrade = read('apps/core/src/composition/package-upgrade.ts');
const packageUpgradeActivation = read('apps/core/src/composition/package-upgrade-activation.ts');
const installedArtifactAttestation = read('apps/core/src/composition/installed-artifact-attestation.ts');
const retainedUninstall = read('apps/core/src/composition/installation-lifecycle-retained-uninstall.ts');
const lifecycleArtifactCleanup = read('apps/core/src/composition/lifecycle-owned-artifact-cleanup.ts');
const nodeToolchainTestHelper = read('scripts/node-toolchain-test-helper.mjs');
const macosRealRunner = read('scripts/run-macos-real-tests.mjs');
const macosRealScope = read('scripts/macos-real-scope.mjs');
const macosPlatform = read('apps/core/src/platform/macos-platform.ts');
const rootIdentityOwner = read('apps/core/src/composition/root-identity-v1.ts');
const lifecycleRepair = read('apps/core/src/composition/installation-lifecycle-repair.ts');
const productionLifecycle = read('apps/core/src/composition/production-installation-lifecycle.ts');
const macosKeychain = read('packages/agent-connector-bridge/src/macos-keychain.ts');
const macosKeychainNative = read('packages/agent-connector-bridge/native/secure_files_macos_credentials.cc');
const bridgeBinding = read('packages/agent-connector-bridge/binding.gyp');
const coreClient = read('packages/agent-connector-bridge/src/core-client.ts');
requireText(
  packageJson.scripts['test:build-contract'],
  'scripts/macos-real-scope.test.mjs',
  'macOS-real plan contract test is outside the ordinary test denominator',
);
requireText(developmentInstallArtifacts, 'currentDigest !== input.existing.digest', 'retained reinstall no longer rejects a foreign stable launcher');
requireText(
  developmentInstallArtifacts,
  'removeUtf8RegularFileIfExact(input.path, current.content)',
  'retained reinstall overwrites the stable launcher outside its exact owner',
);
if ((lifecycleInstallPreparation.match(/existingStableLauncher: current\.launcherControl\.stableLauncher/gmu) ?? []).length !== 2) {
  fail('fresh/retained reinstall does not bind the previous stable launcher descriptor');
}
requireText(macosRealScope, "schema: 'SAPILUME_MACOS_REAL_PLAN_V1'", 'macOS-real exact plan schema is absent');
requireText(macosRealScope, 'productCommit,', 'macOS-real plan is not bound to an exact product SHA');
requireText(macosRealScope, 'const planDigest = `sha256:', 'macOS-real plan is not bound to an exact digest');
requireText(macosRealRunner, 'authorizeMacosRealExecution(plan, command.digest, process.env)', 'macOS-real execution bypasses reviewed plan authorization');
requireText(
  macosRealRunner,
  '  assertExactRepository(plan);\n  mkdirSync(plan.tempRoot',
  'macOS-real execution does not re-attest the reviewed clean product SHA before creating any object',
);
requireText(macosRealRunner, 'mkdirSync(plan.tempRoot, { recursive: false, mode: 0o700 })', 'macOS-real temporary root is not exclusively created');
requireText(
  macosRealRunner,
  'child = spawn(plan.childProcess.executable, plan.childProcess.arguments',
  'macOS-real child process differs from the reviewed plan',
);
if (/randomUUID|mkdtempSync/u.test(macosRealRunner)) fail('macOS-real runner still chooses post-authorization random objects');
requireText(macosPlatform, "from '@sapilume/agent-connector-bridge/macos-keychain'", 'Core bypasses the shared macOS Keychain owner');
requireText(coreClient, "from './macos-keychain.js'", 'Agent bridges bypass the shared macOS Keychain owner');
requireText(macosKeychain, 'this.native.createMacosCredential(service, account, secret, this.keychainPath', 'macOS secret creation bypasses the native owner');
requireText(macosKeychainNative, 'SecKeychainItemCreateFromContent(', 'native macOS Keychain create owner is absent');
requireText(macosKeychainNative, 'SecAccessCreate(', 'native macOS Keychain explicit access owner is absent');
requireText(macosKeychainNative, 'SecKeychainSetUserInteractionAllowed(false)', 'native macOS Keychain owner can still open interactive authorization UI');
requireText(macosKeychainNative, 'create_password_item(keychain, service, account, secret.value', 'native macOS Keychain access replacement owner is absent');
requireText(
  macosKeychainNative,
  'MACOS_KEYCHAIN_ACCESS_REPAIR_REQUIRES_TRUSTED_CALLER',
  'macOS Keychain access repair can request interactive authorization for an untrusted caller',
);
requireText(macosPlatform, 'installationCredentials(layout: InstallLayout)', 'macOS lifecycle credentials are not bound to the installed stable runtime');
requireText(
  rootIdentityOwner,
  "left.platform === 'darwin' || left.deviceIdDecimal === right.deviceIdDecimal",
  'Darwin persisted root identity still treats the boot-scoped device number as stable',
);
requireText(
  lifecycleRepair,
  'executableRootIdentity: rootIdentityV1(pair.executableRoot, invalid, pair.platform)',
  'lifecycle repair does not atomically refresh the current root device observation',
);
requireText(
  productionLifecycle,
  "current?.coordinatorPayload.currentOperation?.kind === 'REPAIR'",
  'production repair command cannot resume its own durable operation',
);
requireText(macosKeychainNative, 'SecKeychainFindGenericPassword(', 'native macOS Keychain read owner is absent');
requireText(macosKeychainNative, 'SecKeychainItemDelete(', 'native macOS Keychain delete owner is absent');
requireText(bridgeBinding, '"-framework Security"', 'native macOS Keychain owner is not linked to Security.framework');
if (/\/usr\/bin\/security|add-generic-password|ADD_GENERIC_PASSWORD_EXPECT_SCRIPT/u.test(`${macosPlatform}\n${coreClient}`))
  fail('macOS credential path still retains a security CLI or Expect owner');
requireText(gateRuntime, 'prependExecutableDirectory(dirname(nodeExecutable)', 'formal gate PATH is not platform-owned');
requireText(lockedPnpm, 'nodeGypShim(process.platform, nodeExecutable, nodeGypEntrypoint)', 'node-gyp shim is not platform-owned');
requireText(lockedPnpm, 'pnpmShim(process.platform, nodeExecutable, pnpmEntrypoint)', 'descendant pnpm scripts bypass the published resolver');
requireText(
  lockedPnpm,
  'npm_config_node_gyp: nodeGypNpmConfigPath(process.platform, nodeGypShimPath, nodeGypEntrypoint)',
  'npm_config_node_gyp launch form is not platform-owned',
);
requireText(lockedPnpm, 'network fetch is allowed only for an exact frozen-lockfile install', 'dependency fetch boundary is not exact');
requireText(lockedPnpm, 'verified Agent package fetch is allowed only for one exact global archive install', 'Agent package fetch boundary is not exact');
if (existsSync(join(root, 'scripts/install-p2-windows-agent.ps1'))) fail('unverified PowerShell Agent installer remains');
requireText(reusable, 'scripts/install-p2-windows-agent.mjs', 'Windows workflow does not use the verified Agent installer owner');
for (const contract of ['--node-archive', '--node-headers-archive', '--node-import-library'])
  requireText(reusable, contract, `Agent installer omits ${contract}`);
if (agentInstaller.includes('npm.cmd') || agentInstaller.includes('Invoke-RestMethod'))
  fail('Agent installer retains a system npm or download-and-execute path');
if ((agentInstaller.match(/integrity: 'sha512-/gu) ?? []).length !== 5) fail('five synthetic Agent package integrity pins are not frozen');
requireText(agentInstaller, "sha256: '74225bf244253bfa5bc2b1d16fa3bb8618e199a53d1c0344b37ab9930696d3ba'", 'Hermes installer digest is not frozen');
requireText(agentInstaller, "headers: { 'accept-encoding': 'identity' }", 'Agent installer download encoding is not byte-exact');
requireText(agentInstaller, 'receivedBytes + value.byteLength > expectedBytes', 'Agent installer buffers an unbounded download before verification');
requireText(agentInstaller, 'downloaded artifact did not match its pre-pinned digest and byte count', 'Agent installer does not verify bytes before execution');
requireText(headers, 'approvedRegularArtifact(requestedArchive, NODE_HEADERS_ARTIFACT, fail)', 'Node headers do not use their independent artifact owner');
requireText(headers, 'nodeImportLibraryArtifactFor(process.platform, process.arch)', 'Windows node.lib does not use its architecture artifact owner');
requireText(headers, "join(release, 'node.lib')", "verified Windows node.lib is not installed at node-gyp's canonical path");
requireText(headers, "extractTarSelection(archive, 'z', selected, staging, fail)", 'official Node headers extraction is absent');
requireText(bootstrap, "tarEntries(path, 'z', fail)", 'pnpm archive inspection lost its typed failure owner');
if (archives.split('split(/\\r?\\n/u)').length !== 3) fail('Windows tar CRLF is not normalized by the archive owner');
requireText(gitAttributes, '.node-version text eol=lf', 'Windows checkout may rewrite the exact Node version contract');
requireText(gitAttributes, '*.sql text eol=lf', 'migration SQL checkout may rewrite the checksum contract');
requireText(
  read('apps/core/src/adapters/sqlite/migrations.ts'),
  "replaceAll('\\r\\n', '\\n').replaceAll('\\r', '\\n')",
  'migration checksum bytes are not canonicalized',
);
const windowsHeaderOffset = nativeHeaders.indexOf('#include <windows.h>');
for (const dependentHeader of ['#include <aclapi.h>', '#include <taskschd.h>', '#include <winternl.h>']) {
  const dependentOffset = nativeHeaders.indexOf(dependentHeader);
  if (windowsHeaderOffset < 0 || dependentOffset < windowsHeaderOffset) fail(`Windows header dependency order is invalid: ${dependentHeader}`);
}
if (nativeHeaders.includes('#include <secext.h>') || nativeDesktop.includes('#include <secext.h>')) {
  fail('Windows identity consumer must include the supported security.h surface');
}
const securityWin32Offset = nativeDesktop.indexOf('#define SECURITY_WIN32');
const securityHeaderOffset = nativeDesktop.indexOf('#include <security.h>');
if (securityWin32Offset < 0 || securityHeaderOffset <= securityWin32Offset) {
  fail('Windows identity consumer does not select the Win32 SSPI surface before including security.h');
}
requireText(nativeDesktop, 'ConvertStringSidToSidW(identity.c_str()', 'Task Scheduler ownership compares display text instead of Windows SIDs');
requireText(nativeDesktop, 'definition.get()->get_Data(&metadata)', 'Task metadata is read from the wrong COM owner');
requireText(nativeDesktop, 'definition.get()->put_Data(metadata_bstr.get())', 'Task metadata is written through the wrong COM owner');
requireText(nativeDesktop, 'triggers.get()->get_Item(1, trigger.out())', 'Task trigger collection uses the wrong COM index ABI');
requireText(nativeDesktop, 'actions.get()->get_Item(1, action.out())', 'Task action collection uses the wrong COM index ABI');
if (/registration\.get\(\)->(?:get|put)_Data|VARIANT (?:trigger_index|index)/u.test(nativeDesktop)) {
  fail('obsolete Task Scheduler COM access path remains');
}
for (const helper of ['leaf_name', 'retained_complete_lines']) {
  requireText(
    nativeHeaders,
    `inline ${helper === 'leaf_name' ? 'bool' : 'std::string'} ${helper}(`,
    `${helper} is not owned by the cross-platform native header`,
  );
  const returnType = helper === 'leaf_name' ? 'bool' : 'std::string';
  const posixOwnerPattern = new RegExp(`^${returnType.replace('.', '\\.')} ${helper}\\(`, 'mu');
  if (posixOwnerPattern.test(nativePosixBase) || posixOwnerPattern.test(nativePosixInternal)) {
    fail(`${helper} retains a POSIX-only declaration or definition`);
  }
}
if (nativeWindowsCredentials.includes('constexpr wchar_t kCoreTaskMutationMutex')) fail('Windows task mutation mutex has a duplicate definition');
requireText(nativeWindowsCredentials, '#include <wincred.h>', 'Credential Manager declarations are not owned by their consumer');
if ((nativeWindowsCredentials.match(/kCredentialMutationMutex/gmu) ?? []).length !== 2) {
  fail('Credential Manager must consume, not redefine, the shared mutation owner');
}
requireText(
  nativeWindowsCredentials,
  'WINDOWS_CREDENTIAL_INVALID: credential secret must not be empty',
  'credential error code is absent from its message contract',
);
for (const declaration of [
  'DWORD nt_status_to_windows_error(NTSTATUS status);',
  'extern std::atomic<uint64_t> windows_temporary_file_nonce;',
  'bool windows_regular_or_missing_at(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path);',
  'bool open_windows_directory(napi_env env, const std::string& path, bool create, WindowsHandle* output,',
  'bool windows_leaf_is_absent(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path,',
]) {
  requireText(nativeWindowsInternal, declaration, `Windows cross-translation-unit declaration is absent: ${declaration}`);
}
requireText(nativeWindowsInternal, 'std::vector<BYTE>* administrators);', 'Windows current-user owner declaration is stale');
for (const abi of [
  'kNtFileRenameInformation = 10',
  'kNtFileLinkInformation = 11',
  'static_assert(sizeof(NtRelativeNameInformation) == 24',
  'static_assert(offsetof(NtRelativeNameInformation, root_directory) == 8',
  'static_assert(offsetof(NtRelativeNameInformation, file_name_length) == 16',
  'static_assert(offsetof(NtRelativeNameInformation, file_name) == 20',
]) {
  requireText(nativeWindowsInternal, abi, `minimal NT relative-name ABI is incomplete: ${abi}`);
}
requireText(nativeWindowsSecurity, '*root = L"\\\\??\\\\";', 'Windows NT volume root has the wrong object-manager grammar');
requireText(nativeWindowsSecurity, 'GetProcAddress(module, "NtSetInformationFile")', 'NT relative-name owner is not dynamically resolved');
requireText(nativeWindowsSecurity, 'error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND', 'Windows missing paths do not preserve ENOENT semantics');
requireText(
  nativeWindowsSecurity,
  ': static_cast<BYTE>(OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);',
  'owner-only directory DACL can strand existing children without inherited owner access',
);
requireText(nativeWindowsSecurity, 'header->AceFlags != expected_ace_flags', 'owner-only DACL verification ignores object kind');
for (const obsolete of ['FILE_LINK_INFO', 'FileLinkInfo', 'FILE_RENAME_INFO', 'FileRenameInfo']) {
  if (new RegExp(`\\b${obsolete}\\b`, 'u').test(`${nativeWindowsOwner}\n${nativeWindowsBasic}`)) {
    fail(`obsolete Win32 relative-name path remains: ${obsolete}`);
  }
}
requireText(nativeWindowsOwner, 'kNtFileLinkInformation', 'hard-link publication bypasses the NT relative-name owner');
requireText(nativeWindowsBasic, 'kNtFileRenameInformation', 'atomic replace bypasses the NT relative-name owner');
requireText(nativeBinding, '"_WIN32_WINNT=0x0A00"', 'Windows native target does not expose the supported Win10 SDK contract');
requireText(nativeBinding, '"WINVER=0x0A00"', 'Windows native target does not bind the supported Win10 SDK contract');
if (/bool windows_leaf_is_absent[\s\S]*?WindowsHandle file;[\s\S]*?WindowsHandle file\(raw\);/u.test(nativeWindowsOwner)) {
  fail('windows_leaf_is_absent retains a duplicate file handle declaration');
}
if ((`${nativeWindowsSecurity}\n${nativeWindowsOwner}`.match(/FILE_SHARE_READ \| FILE_SHARE_WRITE(?! \| FILE_SHARE_DELETE)/gu) ?? []).length > 0) {
  fail('Windows native read handles can block atomic replacement');
}
if (nativeWindowsSecurity.includes('if (directory && (error == ERROR_ACCESS_DENIED || error == ERROR_INVALID_FUNCTION))')) {
  fail('Windows directory durability silently accepts a failed flush');
}
requireText(nativeWindowsOwner, 'open_windows_directory(env, path, false, &directory, FILE_WRITE_DATA)', 'Windows directory flush lacks write access');
requireText(nativeWindowsOwner, 'FILE_READ_ATTRIBUTES | FILE_WRITE_DATA | SYNCHRONIZE', 'Windows regular-file flush lacks write access');
requireText(
  nativeWindowsOwner,
  'FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES',
  'Windows published staging-file flush lacks write access',
);
requireCount(
  nativeWindowsOwner,
  'open_windows_directory(env, parent_path, false, &parent, READ_CONTROL | FILE_WRITE_DATA)',
  2,
  'Windows directory-creation flush denominator lacks parent write access',
);
requireCount(
  nativeWindowsOwner,
  'open_windows_parent(env, destination_path, &destination_parent, &destination_leaf, FILE_WRITE_DATA)',
  1,
  'Windows regular-file publication flush lacks destination-parent write access',
);
requireCount(
  nativeWindowsOwner,
  'open_windows_parent(env, path, &parent, &leaf, FILE_WRITE_DATA)',
  3,
  'Windows removal flush denominator lacks parent write access',
);
requireCount(nativeWindowsOwner, 'flush_windows_handle(env, ', 10, 'Windows flush consumer denominator drifted');
if ((nativeWindowsOwner.match(/flush_windows_handle\(env,[^\n]+, true\)/gu) ?? []).length !== 8) {
  fail('Windows directory flush consumer denominator drifted');
}
requireText(nativeApi, 'openRegularFileNoFollow', 'native no-follow descriptor owner is not exported');
requireText(nativeTypes, 'openRegularFileNoFollow(', 'native no-follow descriptor contract is absent');
requireText(nativeWindowsSecurity, '#include <uv.h>', 'Windows descriptor owner does not consume the Node libuv boundary');
if (nativeWindowsSecurity.indexOf('#include <uv.h>') > nativeWindowsSecurity.indexOf('#include "secure_files_windows_internal.h"'))
  fail('Windows descriptor owner includes libuv after Windows socket headers');
requireText(nativeWindowsSecurity, 'const int descriptor = uv_open_osfhandle(raw);', 'Windows native handle bypasses the Node libuv descriptor owner');
if (/\b_open_osfhandle\s*\(/u.test(nativeWindowsSecurity)) fail('Windows native addon retains a private-CRT descriptor path');
requireText(
  nativeWindowsBasic,
  '!reparse_free(env, file.get(), path, "CONNECTOR_PATH_NO_FOLLOW_INVALID")',
  'Windows no-follow owner does not reject reparse points',
);
requireText(noFollowOwner, 'secureNativeFiles.openRegularFileNoFollow(', 'Core no-follow owner bypasses the native descriptor');
requireText(nativeTypes, 'readonly changeNs: bigint;', 'native regular-file identity omits change time');
requireText(nativeWindowsSecurity, 'output->change_ns =\n      basic.ChangeTime.QuadPart', 'Windows regular-file identity omits handle-bound ChangeTime');
requireText(nativePosixBase, 'uint64_t change_ns(const struct stat& status)', 'POSIX regular-file identity omits ctime');
requireText(fsTargetDiscipline, 'left.changeNs === right.changeNs', 'shared regular-file identity ignores same-size same-mtime replacement');
requireText(fsTargetDiscipline, "contentSha256: contentHash.digest('hex')", 'staging writer omits its exact content digest');
requireText(
  fsTargetDiscipline,
  'if (assertRegularFileContent(expected, invalid, false, remove)) fsyncDirectory(dirname(current.path));',
  'staging cleanup can remove same-identity rewritten content',
);
requireText(nativeWindowsOwner, 'FILE_SHARE_READ | FILE_SHARE_DELETE', 'Windows content verification does not deny concurrent writes on its held descriptor');
for (const [source, detail] of [
  [portableArchiveExport, 'portable archive export'],
  [backupRestore, 'backup publication'],
  [supportBundle, 'support bundle publication'],
]) {
  requireText(source, 'unlinkPublishedStagingRegularFileNoFollow(', `${detail} reuses the pre-link staging identity during cleanup`);
}
for (const path of [
  'apps/core/src/composition/artifact-materializer.ts',
  'apps/core/src/composition/artifact-tree.ts',
  'apps/core/src/composition/bounded-file-digest.ts',
  'apps/core/src/composition/lifecycle-operation-artifact.ts',
  'apps/core/src/composition/package-format.ts',
  'apps/core/src/composition/portable-archive-file-identity.ts',
  'apps/core/src/adapters/codex/codex-rollout-history-source.ts',
  'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
]) {
  if (read(path).includes('constants.O_NOFOLLOW')) fail(`production read bypasses the native no-follow owner: ${path}`);
}
const candidateAttestation = read('apps/core/src/candidate-attestation-main.ts');
requireText(
  candidateAttestation,
  'return openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));',
  'sandboxed candidate bootstrap read no longer rejects links where Node supports it',
);
if (candidateAttestation.includes('openRegularFileNoFollow')) {
  fail('sandboxed candidate loads a native addon to attest its own package');
}
if (packageCandidate.includes("'--allow-addons'")) fail('sandboxed candidate can load package-supplied native addons');
if (/fsyncSync|function syncPath/u.test(stableLauncherMain) || /function fsyncDirectory/u.test(stableLauncherFiles)) {
  fail('stable launcher retains POSIX-only Node directory durability');
}
requireText(
  stableLauncherMain,
  "join(activePair.executableRoot, 'build', 'Release', 'secure_files.node')",
  'stable launcher does not load its attested native durability owner',
);
requireText(stableLauncherFiles, 'baton.syncDirectory(dirname(path))', 'stable launcher store bypasses baton durability');
if (/function fsyncDirectory/u.test(installationReset)) fail('installation reset retains a private POSIX-only directory flush');
if (agentAdapterStack.includes("process.env['VITEST']")) fail('Agent adapter production assembly retains a test-only probe fallback');
if ((rootAgentAdapterTest.match(/\.\.\.ISOLATED_AGENT_PROBES/gmu) ?? []).length < 5) {
  fail('ordinary root adapter tests do not inject the single absent-probe owner');
}
for (const path of [
  'apps/core/src/adapters/agent-connector/cli-version-runner.ts',
  'apps/core/src/adapters/hermes/hermes-cli.ts',
  'apps/core/src/adapters/openclaw/openclaw-cli.ts',
  'apps/core/src/adapters/opencode/opencode-native-history-source.ts',
]) {
  requireText(read(path), 'cliProcessInvocation(', `Windows CLI shim owner is bypassed: ${path}`);
}
requireText(processLock, 'processIdentity', 'process lock does not bind PID incarnation');
requireText(processLock, 'durability.windowsProcessIdentity(', 'process lock does not consume the native Windows process identity owner');
requireText(processLock, "(process.platform === 'win32' && value.pid! > 4294967295) ||", 'persisted lock owner accepts a non-DWORD pid on Windows');
requireText(processLock, "'/bin/ps'", 'POSIX process identity owner is absent');
if (/powershell\.exe|Get-CimInstance|wmic|cmd\.exe/u.test(processLock)) {
  fail('process lock regained an external Windows process identity owner');
}
requireText(nativeWindowsProcess, 'OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid)', 'waitable limited-query handle absent');
requireText(nativeWindowsProcess, 'GetProcessTimes(', 'Windows process identity does not read the process creation time');
requireText(nativeWindowsProcess, 'WaitForSingleObject(process.get(), 0)', 'Windows process identity does not wait on the process handle');
requireText(nativeWindowsProcess, 'WAIT_TIMEOUT', 'Windows process identity does not treat WAIT_TIMEOUT as alive');
if (/GetExitCodeProcess|STILL_ACTIVE/u.test(nativeWindowsProcess)) {
  fail('Windows process identity regained exit-code liveness (259 is a real exit code)');
}
requireText(nativeTypes, 'windowsProcessIdentity(pid: number): string | null', 'native Windows process identity type is absent');
requireText(nativeApi, '"windowsProcessIdentity"', 'native Windows process identity is not registered');
requireText(nativeBinding, 'native/secure_files_windows_process.cc', 'Windows process identity translation unit is not built');
requireText(windowsSharedPreflight, "'src/composition/windows-process-identity.test.ts'", 'identity equivalence test outside shared preflight');
requireText(read('apps/core/src/composition/native-lock-durability.ts'), 'secureNativeFiles.windowsProcessIdentity(pid)', 'Core bypasses native owner');
requireText(packageUpgradeActivation, 'replaceStableLauncherForActivatedTarget(', 'package upgrade finalize does not replace the Windows stable launcher');
requireText(packageUpgradeActivation, 'stable launcher drifted from the lifecycle owner before replacement', 'no fail-closed on foreign drift');
requireText(packageUpgradeActivation, 'stableLauncher: replacedStableLauncher,', 'stable launcher replacement is not projected to the lifecycle store');
requireText(
  packageUpgradeActivation,
  'files: walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() })',
  'package activation inventory loses its executable-declared walk',
);
requireText(developmentExecutableGeneration, "join(stagingRoot, 'core', 'stable-launcher.cjs')", 'Windows generation lacks the launcher artifact');
requireText(processMemory, 'Get-Process -Id $env:SAPILUME_RSS_PID', 'Windows resident-memory owner is absent');
requireText(processMemory, 'Get-CimInstance Win32_Process', 'Windows child-memory owner is absent');
for (const path of [
  'apps/core/performance/read-model-performance-runtime.ts',
  'apps/core/performance/p2-hybrid-retrieval.test.ts',
  'apps/core/performance/p1-global-context.test.ts',
]) {
  if (read(path).includes("'/bin/ps'")) fail(`performance consumer retains a POSIX-only RSS probe: ${path}`);
}
requireText(read('scripts/run-locked-pnpm.mjs'), 'LOCKED_PNPM_CLEANUP_FAILED', 'locked pnpm cleanup failure is silent');
requireText(read('scripts/bootstrap-node-toolchain.mjs'), 'NODE_TOOLCHAIN_CLEANUP_FAILED', 'toolchain staging cleanup failure is silent');
if (!existsSync(join(root, 'apps/core/src/adapters/cline/cline-windows-ci.integration.test.ts'))) fail('Cline Windows integration denominator is absent');
if (!existsSync(join(root, 'apps/core/src/adapters/openclaw/openclaw-windows-ci.integration.test.ts')))
  fail('OpenClaw Windows integration denominator is absent');
if (read('apps/core/src/composition/stable-launcher-bundle.integration.test.ts').includes("platform: 'darwin'"))
  fail('stable launcher fixture remains hard-coded to Darwin');
if (headers.includes('extractNodeSelection(')) fail('runtime distribution remains a second build-header owner');
const publishOffset = bootstrap.indexOf('renameSync(staging, target)');
const executeOffset = bootstrap.indexOf("checkedCommand(join(target, runtimeRelativePath), ['--version'])");
if (publishOffset < 0 || executeOffset <= publishOffset) fail('Windows staging runtime is executed before atomic publication');
requireText(
  read('scripts/p2-windows-ci-receipt.mjs'),
  'windowsRunnerArchitecture(input.runner) !== process.arch',
  'Windows receipt does not bind runner label to the tested architecture',
);
requireText(
  read('scripts/p2-windows-ci-receipt.mjs'),
  'nodeHeadersArtifactSha256: NODE_HEADERS_ARTIFACT.sha256',
  'Windows receipt omits the verified headers artifact',
);
requireText(read('scripts/p2-windows-ci-receipt.mjs'), "'shared-preflight'", 'Windows receipt rejects the shared preflight cell');
requireText(
  read('scripts/p2-windows-ci-receipt.mjs'),
  'nodeImportLibraryArtifactSha256: nodeImportLibraryArtifact.sha256',
  'Windows receipt omits the verified node.lib artifact',
);
requireText(buildReceipt, 'relative(repositoryRoot, real)', 'build receipt containment is not platform-native');
if (buildReceipt.includes('startsWith(`${repositoryRoot}/`)')) fail('build receipt retains a POSIX-only separator check');
if (developmentExecutableGeneration.includes('metadata.nlink !== 1n')) fail('development executable rejects pnpm hard-linked source artifacts');
requireText(developmentExecutableGeneration, "new Set(['candidate/main.mjs', 'core/main.mjs'])", 'development executable modes lack an explicit owner');
requireText(
  nativeWindowsOwner,
  'FILE_WRITE_DATA | READ_CONTROL',
  'Windows owner-only directory publication cannot both attest and flush its held destination parent',
);
requireText(nativeWindowsSecurity, 'ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS', 'Windows create collisions are not normalized to EEXIST');
requireText(developmentExecutableContractOwner, 'developmentExecutablePaths', 'development executable path declarations have no shared runtime owner');
for (const path of ['candidate/main.mjs', 'core/main.mjs']) {
  requireText(developmentExecutableContractOwner, path, `development executable declaration omits ${path}`);
}
for (const [source, name] of [
  [developmentInstallArtifacts, 'development install artifacts'],
  [stableLauncherAttestation, 'stable launcher attestation'],
  [packageUpgrade, 'package upgrade'],
  [packageUpgradeActivation, 'package upgrade activation'],
  [installedArtifactAttestation, 'installed artifact attestation'],
  [retainedUninstall, 'retained uninstall'],
  [lifecycleArtifactCleanup, 'lifecycle artifact cleanup'],
]) {
  requireText(source, 'developmentExecutablePaths()', `${name} loses explicit executable declarations on Windows`);
}
requireText(stableRuntimeContractOwner, 'stableRuntimeExecutablePaths', 'stable runtime executable declaration has no shared owner');
for (const source of [developmentInstallArtifacts, lifecycleArtifactCleanup]) {
  requireText(source, 'stableRuntimeExecutablePaths(', 'stable runtime inventory loses its executable declaration on Windows');
}
requireText(nodeToolchainTestHelper, "process.platform === 'win32' ? 'node.exe' : 'node'", 'foreign Node test helper is not executable on Windows');
requireText(developmentExecutableGeneration, 'before.sha256 !== after.sha256', 'development executable does not detect source mutation during copy');
requireText(
  developmentExecutableGenerationTest,
  "process.platform === 'win32' ? 60_000 : 25_000",
  'development executable smoke lacks the bounded Windows cold-start budget',
);
requireText(
  developmentExecutableGenerationTest,
  "const stage = (value) => process.stderr.write('SAPILUME_DEVELOPMENT_SMOKE_STAGE:' + value + '\\\\n');",
  'development executable smoke timeout lacks stage diagnostics',
);
requireText(developmentExecutableGenerationTest, 'USERPROFILE: profilesRoot', 'development executable smoke can fall back to the Windows runner profile');
requireText(coreClient, "return posix.join(homeDir, 'Library'", 'Darwin default path depends on the host path grammar');
requireText(
  nativeWindowsSecurity,
  'EqualSid(owner, user->data()) || EqualSid(owner, default_owner.data())',
  'Windows DACL owner rejects the current token default owner',
);
requireText(
  nativeWindowsSecurity,
  windowsOwnerOnlySecurityContextConsumer('verify_windows_owner_only_dacl'),
  'Windows owner-only DACL verifier bypasses the current security-context owner',
);
requireText(
  nativeWindowsSecurity,
  windowsOwnerOnlySecurityContextConsumer('seal_windows_owner_only_dacl'),
  'Windows owner-only DACL sealer bypasses the current security-context owner',
);
requireText(nativeWindowsToken, 'GetTokenInformation(token.get(), InformationClass', 'Windows token SID has no native owner');
requireText(nativeWindowsToken, 'current_windows_token_sid<TOKEN_OWNER, TokenOwner>', 'Windows DACL owner does not read the current token default owner');
requireText(windowsCoreService, 'runtime.pid === taskEnginePid', 'Windows task attribution does not bind the engine process PID');

const sharedPreflightScript = read('scripts/p2-windows-shared-preflight.mjs');
requireText(
  sharedPreflightScript,
  "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_CLI_TESTS)",
  'shared Windows preflight runs process-spawning CLI tests concurrently',
);
for (const command of [
  "['build']",
  "['typecheck']",
  "['build:stable-runtime']",
  "['test:development-executable']",
  "'src/safe-files.test.ts'",
  "'src/safe-files-error.test.ts'",
  "'src/core-client.test.ts'",
  "'src/windows-desktop.windows-ci.integration.test.ts'",
  "'src/adapters/sqlite/global-schema-current.test.ts'",
  "'src/composition/artifact-materializer.test.ts'",
  "'src/composition/fs-target-discipline.test.ts'",
  "'src/composition/installed-artifact-attestation.test.ts'",
  "'src/composition/lifecycle-operation-artifact.test.ts'",
  "'src/composition/portable-archive-format.test.ts'",
  "'src/composition/portable-archive-files.test.ts'",
  "'src/composition/installation-lifecycle-store.test.ts'",
  "'src/composition/package-format.test.ts'",
  "'src/composition/package-upgrade-activation-adverse.test.ts'",
  "'src/composition/package-upgrade-store-contract.test.ts'",
  "'src/composition/doctor.test.ts'",
  "'src/support/diagnostic-registry.test.ts'",
  "'scripts/process-platform-contract.test.mjs'",
  "'scripts/run-locked-pnpm.test.mjs'",
  "'scripts/install-p2-windows-agent.test.mjs'",
]) {
  requireText(sharedPreflightScript, command, `shared Windows preflight omits ${command}`);
}
const windowsSuiteScript = read('scripts/p2-windows-ci-suite.mjs');
requireText(windowsSuiteScript, "for (const args of [['build'], ...commands])", 'x64 suites do not materialize their isolated build outputs');
if (windowsSuiteScript.includes("['typecheck']") || windowsSuiteScript.includes('check:p2-windows-shared-preflight')) {
  fail('x64 suites repeat shared typecheck or bounded preflight tests');
}

const scripts = packageJson.scripts;
if (scripts['check:p2-windows-shared-preflight'] !== 'node scripts/p2-windows-shared-preflight.mjs') {
  fail('shared Windows preflight script owner is absent');
}
if (scripts['test:performance:p2-platform-reliability'] !== 'node scripts/p2-platform-reliability-gate.mjs performance') {
  fail('platform performance owner is absent');
}
if (scripts['check:p2-platform-reliability'] !== 'node scripts/p2-platform-reliability-gate.mjs test') {
  fail('platform reliability owner is absent');
}
if (scripts['check:p2-06-local'] !== 'node scripts/p2-06-local-gate.mjs') fail('H total gate owner is absent');
const rootPerformance = scripts['test:performance'];
requireText(rootPerformance, 'pnpm test:performance:p2-platform-reliability', 'root performance omits H aggregate');
for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
  if (rootPerformance.includes(`test:performance:p2-${child}`)) fail(`root performance duplicates ${child}`);
}
const performanceOwner = read('scripts/p2-platform-reliability-gate.mjs');
for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
  requireText(performanceOwner, `p2-${child}-gate.mjs`, `platform performance omits ${child}`);
}
requireText(
  performanceOwner,
  "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_TESTS)",
  'platform reliability gate runs process-spawning CLI tests concurrently',
);
requireText(
  read('scripts/p2-portable-gate.mjs'),
  "checked('--test', '--test-concurrency=1', ...TOOLCHAIN_TEST_FILES)",
  'portable gate runs process-spawning CLI tests concurrently',
);
const totalGate = read('scripts/p2-06-local-gate.mjs');
let priorCommandOffset = -1;
for (const command of [
  "['install', '--offline', '--frozen-lockfile']",
  "['build']",
  "['typecheck']",
  "['test']",
  "['test:coverage']",
  "['test:e2e']",
  "['test:performance']",
  "['test:p2-portable']",
  "['test:p2-lifecycle']",
  "['test:p2-restore']",
  "['test:p2-package']",
  "['test:p2-diagnostics']",
  "['check:p2-standing']",
  "['check:p1-global-invariants']",
  "['check:p2-platform-reliability']",
]) {
  const offset = totalGate.indexOf(command);
  if (offset <= priorCommandOffset) fail(`H total gate omits or reorders ${command}`);
  priorCommandOffset = offset;
}

await import('./check-p2-windows-launcher-reliability.mjs');

process.stdout.write('P2 platform reliability static check: PASS\n');
