import { checkP2WindowsAgentInstallContract } from '../check-p2-windows-agent-install-contract.mjs';

export function checkPlatformRuntimeContract(context) {
  const { fail, read, requireText, root } = context;
  const packageJson = JSON.parse(read('package.json'));
  const gateRuntime = read('scripts/p2-gate-runtime.mjs');
  const windowsGateProcessOwner = read('scripts/p2-windows-gate-process-owner.ps1');
  const windowsJobProcessOwner = read('scripts/p2-windows-job-process-owner.cs');
  const lockedPnpm = read('scripts/run-locked-pnpm.mjs');
  const headers = read('scripts/prepare-node-build-headers.mjs');
  const bootstrap = read('scripts/bootstrap-node-toolchain.mjs');
  const archives = read('scripts/node-toolchain-archive.mjs');
  const gitAttributes = read('.gitattributes');
  const developmentInstallArtifacts = read('apps/core/src/composition/development-install-artifacts.ts');
  const lifecycleInstallPreparation = read('apps/core/src/composition/installation-lifecycle-install-preparation.ts');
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
    'removeUtf8RegularFileIfExact(input.path, current.content, input.expectedParent)',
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
    '  assertExactRepositories(plan, blueprintRoot);\n  assertNativeInstallations(plan);\n  mkdirSync(plan.tempRoot',
    'macOS-real execution does not re-attest the reviewed clean product and blueprint before creating any object',
  );
  requireText(macosRealRunner, 'runMacosAgentVersionProbe(command, (argumentsList, timeout) =>', 'macOS-real Agent cell bypasses the native probe owner');
  requireText(
    macosRealRunner,
    `runMacosNativeCommand(command.nativeExecutable, argumentsList, {
              cwd: plan.repositoryRoot,
              timeout,
              env: isolatedEnvironment,
              signal: controller.signal,`,
    'macOS-real native preparation/version probe bypasses the reviewed executable, deadline or isolated environment',
  );
  requireText(macosRealScope, 'verifyMacosAgentVersion(command, result);', 'macOS-real native probe bypasses exact version verification');
  requireText(
    macosRealScope,
    'if (prepared.status !== 0 || prepared.error !== undefined) invalid(`${command.cell} native profile preparation failed: ${nativeDiagnostic(prepared)}`);',
    'macOS-real native probe proceeds after profile preparation failure',
  );
  requireText(macosRealRunner, 'mkdirSync(plan.tempRoot, { recursive: false, mode: 0o700 })', 'macOS-real temporary root is not exclusively created');
  requireText(macosRealRunner, 'for (const command of plan.childProcesses)', 'macOS-real execution omits reviewed platform cells');
  requireText(macosRealRunner, 'child = spawn(command.executable, command.arguments', 'macOS-real child process differs from the reviewed plan');
  if (/randomUUID|mkdtempSync/u.test(macosRealRunner)) fail('macOS-real runner still chooses post-authorization random objects');
  requireText(macosPlatform, "from '@sapilume/agent-connector-bridge/macos-keychain'", 'Core bypasses the shared macOS Keychain owner');
  requireText(coreClient, "from './macos-keychain.js'", 'Agent bridges bypass the shared macOS Keychain owner');
  requireText(
    macosKeychain,
    'this.native.createMacosCredential(service, account, secret, this.keychainPath',
    'macOS secret creation bypasses the native owner',
  );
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
  if (/\/usr\/bin\/security|add-generic-password|ADD_GENERIC_PASSWORD_EXPECT_SCRIPT/u.test(`${macosPlatform}\n${coreClient}`)) {
    fail('macOS credential path still retains a security CLI or Expect owner');
  }
  requireText(gateRuntime, 'prependExecutableDirectory(dirname(nodeExecutable)', 'formal gate PATH is not platform-owned');
  requireText(gateRuntime, "PYTHONDONTWRITEBYTECODE: '1'", 'gate-spawned node-gyp can pollute the verified pnpm tree with Python bytecode');
  requireText(gateRuntime, "process.platform === 'win32'", 'formal gate runtime does not select a Windows process-tree owner');
  requireText(gateRuntime, '? windowsOwned(executable, argumentsList, options)', 'formal Windows gate commands bypass their process-tree owner');
  requireText(gateRuntime, "'p2-windows-gate-process-owner.ps1'", 'formal Windows gate commands omit the shared Job Object adapter');
  requireText(gateRuntime, "receipt.cleanupStatus === 'PASS'", 'formal Windows gate accepts an unproven cleanup receipt');
  requireText(gateRuntime, 'receipt.activeAfterCleanup === 0', 'formal Windows gate accepts a nonempty process tree');
  requireText(gateRuntime, 'timeout: options.timeoutMs ?? P2_GATE_COMMAND_TIMEOUT_MS', 'POSIX formal gate child processes have no bounded deadline');
  requireText(windowsGateProcessOwner, '[Sapilume.P2.WindowsCi.JobProcessOwner]::Run(', 'formal Windows gate adapter bypasses the canonical Job Object owner');
  requireText(windowsGateProcessOwner, "cleanupStatus = 'PASS'", 'formal Windows gate adapter omits its clean-tree receipt');
  requireText(windowsJobProcessOwner, 'CREATE_SUSPENDED', 'formal Windows gate workload can run before Job Object assignment');
  if (
    windowsJobProcessOwner.indexOf('AssignProcessToJobObject(job, processInformation.hProcess)') >=
    windowsJobProcessOwner.indexOf('ResumeThread(processInformation.hThread)')
  ) {
    fail('formal Windows gate workload can escape before Job Object assignment');
  }
  requireText(windowsJobProcessOwner, 'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE', 'formal Windows gate owner does not fail closed with its wrapper');
  requireText(lockedPnpm, 'nodeGypShim(process.platform, nodeExecutable, nodeGypEntrypoint)', 'node-gyp shim is not platform-owned');
  requireText(lockedPnpm, 'pnpmShim(process.platform, nodeExecutable, pnpmEntrypoint)', 'descendant pnpm scripts bypass the published resolver');
  requireText(
    lockedPnpm,
    'npm_config_node_gyp: nodeGypNpmConfigPath(process.platform, nodeGypShimPath, nodeGypEntrypoint)',
    'npm_config_node_gyp launch form is not platform-owned',
  );
  requireText(lockedPnpm, 'network fetch is allowed only for an exact frozen-lockfile install', 'dependency fetch boundary is not exact');
  checkP2WindowsAgentInstallContract(root, fail);
  requireText(headers, 'approvedRegularArtifact(requestedArchive, NODE_HEADERS_ARTIFACT, fail)', 'Node headers do not use their independent artifact owner');
  requireText(headers, 'nodeImportLibraryArtifactFor(process.platform, process.arch)', 'Windows node.lib does not use its architecture artifact owner');
  requireText(headers, "join(release, 'node.lib')", "verified Windows node.lib is not installed at node-gyp's canonical path");
  const extractionRootContract = "const extractionRoot = process.platform === 'win32' ? parent : staging";
  requireText(headers, extractionRootContract, 'Windows headers extraction does not avoid the blocked rename path');
  requireText(headers, "extractTarSelection(archive, 'z', selected, extractionRoot, fail)", 'official Node headers extraction is absent');
  requireText(bootstrap, "tarEntries(path, 'z', fail)", 'pnpm archive inspection lost its typed failure owner');
  if (archives.split('split(/\\r?\\n/u)').length !== 3) fail('Windows tar CRLF is not normalized by the archive owner');
  requireText(gitAttributes, '.node-version text eol=lf', 'Windows checkout may rewrite the exact Node version contract');
  requireText(gitAttributes, '*.sql text eol=lf', 'migration SQL checkout may rewrite the checksum contract');
  requireText(
    read('apps/core/src/adapters/sqlite/migrations.ts'),
    "replaceAll('\\r\\n', '\\n').replaceAll('\\r', '\\n')",
    'migration checksum bytes are not canonicalized',
  );
}
