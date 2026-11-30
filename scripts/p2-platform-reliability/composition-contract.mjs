import { checkP2WindowsPhase2Contract } from '../check-p2-windows-phase2-contract.mjs';
import { WINDOWS_CI_SUITE_COMMANDS } from '../p2-windows-ci-contract.mjs';

export function checkPlatformCompositionContract(context) {
  const { exists, fail, listDirectory, read, requireCount, requireText, root } = context;
  const agentAdapterStack = read('apps/core/src/composition/agent-adapter-stack.ts');
  const rootAgentAdapterTest = read('apps/core/src/composition/root-agent-adapter-composition.test.ts');
  const processMemory = read('apps/core/performance/process-memory.ts');
  const packageUpgradeActivation = read('apps/core/src/composition/package-upgrade-activation.ts');
  const windowsAgentInstall = read('scripts/install-p2-windows-agent.mjs');
  const stableRuntimeContractOwner = read('apps/core/src/composition/stable-runtime-contract.ts');
  const developmentInstallArtifacts = read('apps/core/src/composition/development-install-artifacts.ts');
  const stableLauncherAttestation = read('apps/core/src/composition/stable-launcher-attestation.ts');
  const packageUpgrade = read('apps/core/src/composition/package-upgrade.ts');
  const installedArtifactAttestation = read('apps/core/src/composition/installed-artifact-attestation.ts');
  const retainedUninstall = read('apps/core/src/composition/installation-lifecycle-retained-uninstall.ts');
  const lifecycleArtifactCleanup = read('apps/core/src/composition/lifecycle-owned-artifact-cleanup.ts');
  const nodeToolchainTestHelper = read('scripts/node-toolchain-test-helper.mjs');
  const openClawPlatformComposition = read('apps/core/src/adapters/openclaw/openclaw-platform-composition.ts');
  const productionLifecycleEffects = read('apps/core/src/composition/production-lifecycle-external-effects.ts');
  const portableArchiveExport = read('apps/core/src/composition/portable-archive-export.ts');
  const portableArchiveRecovery = read('apps/core/src/composition/portable-archive-recovery.ts');
  const portableArchivePlatformPolicy = read('apps/core/src/composition/portable-archive-platform-policy.ts');
  const portableArchiveRoutes = read('apps/core/src/adapters/loopback-http/portable-archive-routes.ts');
  const portableArchiveWriter = read('apps/core/src/composition/portable-archive-writer.ts');
  const codexPlatformPolicy = read('apps/core/src/adapters/codex/codex-platform-policy.ts');
  const codexHistoryIntegration = read('apps/core/src/adapters/codex/codex-history-integration.ts');
  const codexPosixProcessLifecycle = read('apps/core/src/adapters/codex/codex-app-server-process-lifecycle.ts');
  const codexWindowsProcessLifecycle = read('apps/core/src/adapters/codex/platform/windows-codex-app-server-process-lifecycle.ts');
  const codexSessionEndObservation = read('apps/core/src/adapters/codex/codex-session-end-observation.ts');
  const codexPluginInstaller = read('apps/core/src/adapters/codex/codex-plugin-installer.ts');
  const codexPluginProbe = read('apps/core/src/adapters/codex/codex-plugin-probe.ts');
  const headers = read('scripts/prepare-node-build-headers.mjs');
  const bootstrap = read('scripts/bootstrap-node-toolchain.mjs');
  const nativeWindowsOwner = read('packages/agent-connector-bridge/native/secure_files_windows_owner.cc');
  const nativeWindowsSecurity = read('packages/agent-connector-bridge/native/secure_files_windows_security.cc');
  const coreClient = read('packages/agent-connector-bridge/src/core-client.ts');
  const windowsCoreService = read('packages/agent-connector-bridge/src/windows-core-service.ts');

  if (agentAdapterStack.includes("process.env['VITEST']")) fail('Agent adapter production assembly retains a test-only probe fallback');
  requireCount(rootAgentAdapterTest, '...ISOLATED_AGENT_PROBES', 14, 'root adapter tests bypass the single absent-probe owner');
  for (const [path, expectedStarts] of [
    ['apps/cline-connector/src/plugin-core.integration.test.ts', 1],
    ['apps/hermes-connector/src/bridge-core.integration.test.ts', 1],
    ['apps/openclaw-connector/src/plugin-core.integration.test.ts', 1],
    ['apps/opencode-connector/src/plugin-core.integration.test.ts', 2],
  ]) {
    const source = read(path);
    requireCount(source, 'startCore({', expectedStarts, `real Core connector test startup denominator changed: ${path}`);
    requireCount(source, '...ISOLATED_AGENT_PROBES', expectedStarts, `real Core connector test bypasses the single absent-probe owner: ${path}`);
  }
  for (const path of [
    'apps/core/src/adapters/agent-connector/cli-version-runner.ts',
    'apps/core/src/adapters/hermes/hermes-cli.ts',
    'apps/core/src/adapters/openclaw/openclaw-cli.ts',
    'apps/core/src/adapters/opencode/opencode-native-history-source.ts',
  ]) {
    requireText(read(path), 'cliProcessInvocation(', `Windows CLI shim owner is bypassed: ${path}`);
  }
  const cliProcessInvocationOwner = read('apps/core/src/adapters/agent-connector/cli-process-invocation.ts');
  requireText(
    cliProcessInvocationOwner,
    "const normalized = key.toUpperCase();\n    if (normalized === 'VITEST' || normalized.startsWith('VITEST_')) delete childEnvironment[key];",
    'external Agent CLI children inherit test-runner markers that silence their stdout',
  );
  requireText(packageUpgradeActivation, 'const replacedStableLauncher = replaceStableLauncherForPackagePair(', 'upgrade bypasses the stable launcher owner');
  requireText(packageUpgradeActivation, 'stable launcher drifted from the lifecycle owner before replacement', 'no fail-closed on foreign drift');
  requireText(packageUpgradeActivation, 'stableLauncher: replacedStableLauncher,', 'stable launcher replacement is not projected to the lifecycle store');
  requireText(
    packageUpgradeActivation,
    'files: walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() })',
    'package activation inventory loses its executable-declared walk',
  );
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
  requireText(windowsAgentInstall, 'writeFileSync(descriptor, chunk);', 'Windows Agent artifact download can silently accept a short file write');
  requireText(read('scripts/bootstrap-node-toolchain.mjs'), 'NODE_TOOLCHAIN_CLEANUP_FAILED', 'toolchain staging cleanup failure is silent');
  if (!exists('apps/core/src/adapters/cline/cline-windows-ci.integration.test.ts')) fail('Cline Windows integration denominator is absent');
  if (!exists('apps/core/src/adapters/openclaw/openclaw-windows-ci.integration.test.ts')) fail('OpenClaw Windows integration denominator is absent');
  if (exists('apps/core/src/adapters/openclaw/windows-openclaw-plugin-composition.ts')) {
    fail('OpenClaw retains a second Windows lifecycle selection owner');
  }
  if (exists('apps/core/src/adapters/openclaw/windows-openclaw-probe-composition.ts')) {
    fail('OpenClaw retains a second Windows probe selection owner');
  }
  requireText(
    openClawPlatformComposition,
    'export function openClawPublicConfigPlatform(platform: NodeJS.Platform = process.platform)',
    'OpenClaw platform selection has no canonical owner',
  );
  requireText(
    openClawPlatformComposition,
    "return platform === 'darwin' || platform === 'win32';",
    'OpenClaw supported native platform selection bypasses its canonical decision',
  );
  requireText(
    openClawPlatformComposition,
    'if (!openClawPublicConfigPlatform(platform)) throw new Error(`OPENCLAW_PLATFORM_UNSUPPORTED:${platform}`);',
    'OpenClaw platform composition does not fail closed on an unsupported host',
  );
  requireText(
    openClawPlatformComposition,
    'lifecycle: new OpenClawPublicConfigPluginInstaller',
    'OpenClaw supported native lifecycle bypasses the canonical public-config owner',
  );
  requireText(
    openClawPlatformComposition,
    'plugin: new OpenClawPublicConfigPluginProbe',
    'OpenClaw supported native probe bypasses the canonical public-config owner',
  );
  if (openClawPlatformComposition.includes('new OpenClawPluginRootInstaller') || openClawPlatformComposition.includes('new FileOpenClawPluginProbe')) {
    fail('OpenClaw platform composition retains the retired registration lifecycle');
  }
  requireText(agentAdapterStack, 'createOpenClawPlatformComposition({', 'OpenClaw probe composition bypasses the canonical platform owner');
  requireText(productionLifecycleEffects, 'createOpenClawPlatformComposition({', 'OpenClaw lifecycle composition bypasses the canonical platform owner');
  requireText(
    productionLifecycleEffects,
    'const usesOpenClawPublicConfig = openClawPublicConfigPlatform();',
    'OpenClaw lifecycle effects bypass the canonical platform owner',
  );
  if (
    !/\.\.\.\(usesOpenClawPublicConfig\s*\?\s*\{\s*queryCleanupState:[\s\S]*?capturePluginRootState\(\)/u.test(productionLifecycleEffects) ||
    !/\.\.\.\(usesOpenClawPublicConfig\s*\?\s*\{\s*captureState:[\s\S]*?captureRegistrationState\(\)/u.test(productionLifecycleEffects) ||
    !/\.\.\.\(!legacy && usesOpenClawPublicConfig\s*\?\s*\{\s*resetRegistration:/u.test(productionLifecycleEffects)
  ) {
    fail('OpenClaw native prestate or conditional retirement bypasses its platform or lifecycle scope');
  }
  requireText(
    productionLifecycleEffects,
    'queryCleanupState: () => adapter.queryPluginCleanupState(input.layout.codexHome)',
    'Codex cleanup confuses plugin readiness with cache absence',
  );
  requireText(
    productionLifecycleEffects,
    'captureState: () => adapter.capturePluginState(input.layout.codexHome),',
    'Codex plugin bypasses its native prestate owner',
  );
  requireText(
    productionLifecycleEffects,
    'restoreState: (beforeState: string) => adapter.restorePluginState(input.layout.codexHome, beforeState),',
    'Codex plugin bypasses its native prestate restoration',
  );
  requireText(
    productionLifecycleEffects,
    'await adapter.restoreRegistrationState(JSON.parse(beforeState))',
    'OpenClaw registration bypasses its native prestate restoration',
  );
  requireText(productionLifecycleEffects, 'captureState: () => adapter.captureHooksState(),', 'Claude lifecycle bypasses its native hook prestate owner');
  requireText(
    productionLifecycleEffects,
    'captureState: () => adapter.captureMarketplaceState(input.layout.codexHome, codexMarketplace),',
    'Codex marketplace bypasses its native prestate owner',
  );
  requireText(
    productionLifecycleEffects,
    'restoreState: (beforeState: string) => adapter.restoreMarketplaceState(input.layout.codexHome, codexMarketplace, beforeState),',
    'Codex marketplace bypasses its native prestate restoration',
  );
  requireText(
    productionLifecycleEffects,
    'restoreState: (beforeState: string) => adapter.restoreHooksState(beforeState),',
    'Claude lifecycle bypasses its native hook restore owner',
  );
  requireText(productionLifecycleEffects, 'captureState: () => adapter.capturePluginState(),', 'Hermes lifecycle bypasses its native prestate owner');
  requireText(
    productionLifecycleEffects,
    'restoreState: (beforeState: string) => adapter.restorePluginState(beforeState),',
    'Hermes lifecycle bypasses its native restore owner',
  );
  requireText(
    productionLifecycleEffects,
    'restoreState: async (beforeState: string) => adapter.restorePluginRootState(JSON.parse(beforeState)),',
    'OpenClaw lifecycle bypasses its native file-state restore owner',
  );
  requireText(
    productionLifecycleEffects,
    'query: () => adapter.queryRegistrationCleanupState(),',
    'OpenClaw lifecycle mistakes incomplete registration configuration for absence',
  );
  requireText(
    read('apps/core/src/adapters/openclaw/openclaw-public-config-plugin-observation.ts'),
    "registryInstallRecord(await command(['plugins', 'registry', '--json']), root, options.environment ?? process.env)",
    'Windows OpenClaw observation omits the independent installation index',
  );
  requireText(
    read('apps/core/src/composition/installation-lifecycle-install-rollback.ts'),
    'await this.dependencies.externalEffects.rollbackPreparedPlan(decodeInstallExternalEffectApplyPlan(actions), context);',
    'INSTALL rollback discards the journaled native prestate',
  );
  requireText(
    read('apps/core/src/composition/installation-lifecycle-coordinator.ts'),
    "await this.dependencies.externalEffects.applyPreparedPlan(effectApplyPlan, context, 'RESUME');",
    'INSTALL recovery uses the initial absent-state preflight',
  );
  requireText(
    read('apps/core/src/adapters/codex/codex-plugin-installer.ts'),
    'secureNativeFiles.removeWindowsDirectoryIfIdentity(directory.path, directory.dev, directory.ino, expectedParent.dev, expectedParent.ino);',
    'Windows Codex render cleanup bypasses nonrecursive directory identity removal',
  );
  for (const [source, detail] of [
    [portableArchiveExport, 'portable archive export'],
    [portableArchiveRecovery, 'portable archive recovery'],
    [portableArchiveRoutes, 'portable archive routes'],
    [portableArchiveWriter, 'portable archive writer'],
  ]) {
    if (/process\.platform|\bwin32\b/u.test(source)) fail(`${detail} retains a platform branch outside PortableArchivePlatformPolicy`);
  }
  requireText(portableArchivePlatformPolicy, 'readonly deferActiveScratchSweep: boolean;', 'portable active-scratch policy is not explicit');
  requireText(portableArchivePlatformPolicy, 'producer: producer(platform, arch)', 'portable producer metadata bypasses the platform owner');
  requireText(portableArchiveRecovery, 'this.dependencies.deferActiveScratchSweep === true', 'portable recovery bypasses its platform sweep policy');
  if (exists('apps/core/src/adapters/codex/codex-app-server-process-composition.ts')) {
    fail('Codex retains a second app-server platform selection owner');
  }
  requireText(codexPlatformPolicy, "minimumThreadCliVersion: '0.146.0'", 'Windows Codex app-server minimum drifted');
  requireText(codexPlatformPolicy, "minimumThreadCliVersion: '0.147.0'", 'baseline Codex app-server minimum drifted');
  requireText(
    codexPlatformPolicy,
    'processLifecycle: new WindowsCodexAppServerProcessLifecycle()',
    'Windows Codex process lifecycle bypasses its platform policy',
  );
  requireText(
    codexPlatformPolicy,
    'processLifecycle: new PosixCodexAppServerProcessLifecycle()',
    'baseline Codex process lifecycle bypasses its platform policy',
  );
  requireText(
    codexPlatformPolicy,
    'createInstallationProbe: (timeoutMs) => new WindowsCodexProbe(timeoutMs)',
    'Windows Codex installation probe bypasses its platform policy',
  );
  requireText(
    codexPlatformPolicy,
    'new PosixCodexProbe(timeoutMs, { platform: posixInstallationPlatform(platform) })',
    'baseline Codex installation probe bypasses its platform policy',
  );
  requireText(
    codexPlatformPolicy,
    'createProcessStartMarkerProbe: () => new WindowsProcessStartMarkerProbe()',
    'Windows Codex session marker probe bypasses its platform policy',
  );
  requireText(
    codexPlatformPolicy,
    'createProcessStartMarkerProbe: (timeoutMs) => new PosixProcessStartMarkerProbe(timeoutMs)',
    'baseline Codex session marker probe bypasses its platform policy',
  );
  requireText(
    codexPlatformPolicy,
    "commandWindows: '& ' + args.map((arg) => \"'\" + arg.replaceAll(\"'\", \"''\") + \"'\").join(' ')",
    'Windows Codex hook syntax bypasses its platform policy',
  );
  requireText(
    codexPlatformPolicy,
    'pluginHookCommand: (args) => ({ command: posixHookCommand(args) })',
    'baseline Codex hook syntax bypasses its platform policy',
  );
  if (/process\.platform|WindowsCodexProbe|PosixCodexProbe/u.test(agentAdapterStack)) {
    fail('Codex installation probe selection escaped into the shared Agent stack');
  }
  requireText(agentAdapterStack, 'const codexPlatformPolicy = createCodexPlatformPolicy();', 'Agent stack has no canonical Codex platform policy');
  requireText(
    agentAdapterStack,
    'deps.codexProbe ?? codexPlatformPolicy.createInstallationProbe(config.codexProbeTimeoutMs.value)',
    'Agent stack bypasses the Codex installation-probe capability',
  );
  requireText(agentAdapterStack, '          codexPlatformPolicy,\n        ),', 'Agent stack plugin probe does not share the selected Codex platform policy');
  requireText(
    codexHistoryIntegration,
    'processLifecycle: platformPolicy.processLifecycle',
    'Codex history integration bypasses its selected process lifecycle',
  );
  requireText(codexHistoryIntegration, 'platformPolicy.minimumThreadCliVersion,', 'Codex native history integration bypasses its selected CLI minimum');
  requireText(
    codexSessionEndObservation,
    'platformPolicy.createProcessStartMarkerProbe(config.codexHostProcessProbeTimeoutMs.value)',
    'Codex session observation bypasses its selected process-marker probe',
  );
  if (/process\.platform/u.test(`${codexPluginInstaller}\n${codexPluginProbe}`)) {
    fail('Codex plugin definition retains a platform selector outside CodexPlatformPolicy');
  }
  requireText(
    codexPluginInstaller,
    'const content = readCodexPluginTemplate(sourceRelative, this.layout, this.platformPolicy);',
    'Codex marketplace rendering bypasses its selected platform policy',
  );
  for (const template of ['plugin.json', 'mcp.json', 'hooks.json']) {
    requireText(
      codexPluginProbe,
      `readCodexPluginTemplate('${template}', layout, platformPolicy)`,
      'Windows Codex definition ownership bypasses the installation template',
    );
  }
  requireText(
    codexPluginProbe,
    'definitionStatus(join(cachePluginDir, cachedVersion), cachedVersion, this.expected, this.platformPolicy, allowMissing)',
    'Codex plugin definition probe bypasses its selected platform policy',
  );
  requireText(codexPosixProcessLifecycle, 'const POSIX_CHILD_FORCE_EXIT_MAX_MS = 1_000;', 'POSIX Codex force-settlement fence drifted');
  requireText(codexWindowsProcessLifecycle, 'const WINDOWS_CHILD_FORCE_EXIT_MAX_MS = 5_000;', 'Windows Codex force-settlement fence drifted');
  if (WINDOWS_CI_SUITE_COMMANDS.codex.flat().filter((argument) => argument === 'src/adapters/codex/codex-platform-policy.test.ts').length !== 1) {
    fail('Windows Codex suite does not freeze the platform-policy denominator exactly once');
  }
  if (read('apps/core/src/composition/stable-launcher-bundle.integration.test.ts').includes("platform: 'darwin'")) {
    fail('stable launcher fixture remains hard-coded to Darwin');
  }
  if (headers.includes('extractNodeSelection(')) fail('runtime distribution remains a second build-header owner');
  const publishOffset = bootstrap.indexOf('renameSync(staging, target)');
  const executeOffset = bootstrap.indexOf("checkedCommand(join(target, runtimeRelativePath), ['--version'])");
  if (publishOffset < 0 || executeOffset <= publishOffset) fail('Windows staging runtime is executed before atomic publication');
  requireText(nativeWindowsOwner, 'FILE_WRITE_DATA | READ_CONTROL', 'Windows published-directory parent cannot be flushed');
  requireText(nativeWindowsSecurity, 'ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS', 'Windows create collisions are not normalized to EEXIST');
  for (const [source, name] of [
    [developmentInstallArtifacts, 'development install artifacts'],
    [stableLauncherAttestation, 'stable launcher attestation'],
    [packageUpgrade, 'package upgrade'],
    [packageUpgradeActivation, 'package upgrade activation'],
    [installedArtifactAttestation, 'installed artifact attestation'],
    [retainedUninstall, 'retained uninstall'],
  ]) {
    requireText(source, 'developmentExecutablePaths()', `${name} loses explicit executable declarations on Windows`);
  }
  requireText(stableRuntimeContractOwner, 'stableRuntimeExecutablePaths', 'stable runtime executable declaration has no shared owner');
  requireText(developmentInstallArtifacts, 'stableRuntimeExecutablePaths(', 'stable runtime inventory loses its executable declaration on Windows');
  requireText(
    lifecycleArtifactCleanup,
    "inventoryFiles(expectedInventory, 'SAPILUME_EXECUTABLE_GENERATION_V1')",
    'lifecycle executable cleanup does not consume its persisted inventory',
  );
  requireText(
    lifecycleArtifactCleanup,
    'developmentExecutableContract({',
    'lifecycle executable cleanup does not validate its persisted inventory through the canonical contract',
  );
  requireText(
    lifecycleArtifactCleanup,
    "if (!Buffer.from(expectedInventory).equals(authorized)) throw invalid('executable deletion inventory is invalid');",
    'lifecycle executable cleanup accepts an unauthorized persisted inventory',
  );
  requireText(
    lifecycleArtifactCleanup,
    "inventoryFiles(expectedInventory, 'SAPILUME_RUNTIME_INVENTORY_V1')",
    'lifecycle stable runtime cleanup does not consume its persisted inventory',
  );
  requireText(
    lifecycleArtifactCleanup,
    'stableRuntimeContract({',
    'lifecycle stable runtime cleanup does not validate its persisted inventory through the canonical contract',
  );
  requireText(
    lifecycleArtifactCleanup,
    "if (!Buffer.from(expectedInventory).equals(authorized)) throw invalid('stable runtime deletion inventory is invalid');",
    'lifecycle stable runtime cleanup accepts an unauthorized persisted inventory',
  );
  requireCount(lifecycleArtifactCleanup, 'removeAuthorizedArtifactTree(', 3, 'lifecycle artifact cleanup bypasses authorized manifest-last deletion');
  if (lifecycleArtifactCleanup.includes('developmentExecutablePaths()') || lifecycleArtifactCleanup.includes('stableRuntimeExecutablePaths(')) {
    fail('lifecycle cleanup restores a cleanup-time path-walk inventory owner');
  }
  requireText(nodeToolchainTestHelper, "process.platform === 'win32' ? 'node.exe' : 'node'", 'foreign Node test helper is not executable on Windows');
  requireText(coreClient, "return posix.join(homeDir, 'Library'", 'Darwin default path depends on the host path grammar');
  checkP2WindowsPhase2Contract(root, fail);
  requireText(windowsCoreService, 'runtime.pid === taskEnginePid', 'Windows task attribution does not bind the engine process PID');

  for (const [path, name] of [
    ['apps/core/src/composition/external-asset-inventory.ts', 'external asset inventory'],
    ['apps/core/src/composition/external-asset-refresh.ts', 'external asset refresh'],
    ['apps/core/src/composition/stable-runtime-materializer.ts', 'stable runtime materializer'],
    ['apps/core/src/composition/development-install-artifacts.ts', 'development install artifacts'],
    ['apps/core/src/composition/legacy-managed-output-materializer.ts', 'legacy managed output materializer'],
    ['apps/core/src/composition/package-candidate.ts', 'package candidate'],
  ]) {
    requireText(
      read(path),
      'copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy,',
      `${name} bypasses the canonical artifact-copy security owner`,
    );
  }
  requireText(
    packageUpgrade,
    'snapshotSecurity: canonicalArtifactSecurityPlatformPolicy.rollbackSnapshot,',
    'package upgrade bypasses the canonical rollback-snapshot security owner',
  );

  const rootComposition = read('apps/core/src/composition/root.ts');
  const runningCoreLifecycle = read('apps/core/src/composition/running-core-lifecycle.ts');
  const windowsCoreRuntimeComposition = read('apps/core/src/composition/windows-core-runtime-composition.ts');
  const windowsCoreRuntimeRetirement = read('apps/core/src/composition/windows-core-runtime-retirement.ts');
  const databaseSwitchPolicy = read('apps/core/src/composition/database-switch-platform-policy.ts');
  const offlineRestore = read('apps/core/src/composition/offline-restore.ts');
  const stableLauncherPolicy = read('apps/core/src/composition/stable-launcher-platform-policy.ts');
  const stableLauncherMain = read('apps/core/src/composition/stable-launcher-main.ts');
  const stableLauncherStore = read('apps/core/src/composition/stable-launcher-store.ts');
  const lifecycleActivation = read('apps/core/src/composition/lifecycle-activation.ts');
  const coreMain = read('apps/core/src/main.ts');
  for (const snippet of [
    'const runtimePlatformPolicy = options.runtimePlatformPolicy ?? coreRuntimePlatformPolicyFor(platform.kind);',
    'runtimePlatformPolicy.databaseSwitch.recover(dbPath);',
    'const runtimeOwner = runtimePlatformPolicy.createComposition({',
    'await runtimeOwner.closeFailedIngress({ server: app, watcher: sessionEndWatcher });',
    'runtimeOwner.attachIngress({ server: app, watcher: sessionEndWatcher });',
    'return runtimeOwner.running({ url, port, dataDir });',
  ]) {
    requireText(rootComposition, snippet, `root runtime composition bypasses its platform owner: ${snippet}`);
  }
  checkCoreRuntimePublicationPolicy(context);
  requireText(
    windowsCoreRuntimeComposition,
    'for (let attempt = 0; attempt < 2 && receipt?.serializationSafe !== true; attempt += 1)',
    'unattached Windows startup retirement lost its bounded second attempt',
  );
  requireText(
    windowsCoreRuntimeComposition,
    'for (let attempt = 0; attempt < 2 && !this.retirement.state().terminalSafe; attempt += 1)',
    'attached Windows startup retirement lost its bounded second attempt',
  );
  requireText(windowsCoreRuntimeComposition, 'if (this.ingressCleanupBlocked) {', 'failed Windows ingress cleanup no longer blocks credential cleanup');
  requireText(
    windowsCoreRuntimeRetirement,
    'if (ownerTargetsSettled && this.retiredDatabaseArtifacts.size === 0 && !this.serializationReleased) {',
    'Windows runtime releases serialization before every retained artifact is cleaned',
  );
  requireText(
    databaseSwitchPolicy,
    "return platformKind === 'windows' || platformKind === 'win32' ? windowsDatabaseSwitchPlatformPolicy : baselineDatabaseSwitchPlatformPolicy;",
    'database switch host selector drifted',
  );
  for (const snippet of [
    'const databaseSwitch = databaseSwitchPlatformPolicyFor(input.platform.kind);',
    'databaseSwitch.recover(dbPath);',
    'adoption = await databaseSwitch.adopt(',
    'validateAdoptedDatabase,',
    '() => validator.database === null || !validator.database.isOpen,',
    'cleanupPending: adoption.cleanupPending !== null',
  ]) {
    requireText(offlineRestore, snippet, `offline restore bypasses its database-switch policy: ${snippet}`);
  }
  requireText(stableLauncherMain, 'policy.preparedTransition(control)', 'stable launcher prepared transition bypasses its platform policy');
  if (!/if \(policy\.releaseBatonAfterLaunch\(failed\)\)\s*baton\.release\(\);/u.test(stableLauncherMain)) {
    fail('stable launcher baton release bypasses its platform policy');
  }
  requireText(
    lifecycleActivation,
    'stableLauncherPlatformPolicyForService(input.service.serviceKind)',
    'lifecycle activation bypasses its stable-launcher platform policy',
  );
  requireText(
    stableLauncherPolicy,
    "control.operationControl?.kindToken === 'PORTABLE_RESTORE_ACTIVATION' ? 'ACTIVATE_PREPARED_TARGET_WINDOWS' : 'ADVANCE_PREPARED'",
    'Windows stable launcher prepared transition drifted',
  );
  requireText(stableLauncherPolicy, 'releaseBatonAfterLaunch: (failed: boolean) => !failed', 'Windows stable launcher can release a failed launch baton');
  requireText(stableLauncherPolicy, "nextPortableRestoreActivationPhase: () => 'RESTART_VERIFYING'", 'Windows portable restore activation phase drifted');
  requireText(coreMain, 'await coreRuntimePlatformPolicyFor(platform.kind).waitForShutdown(core);', 'Core main bypasses runtime shutdown policy');
  for (const [source, name] of [
    [rootComposition, 'root'],
    [runningCoreLifecycle, 'running Core lifecycle'],
    [offlineRestore, 'offline restore'],
    [lifecycleActivation, 'lifecycle activation'],
    [stableLauncherMain, 'stable launcher main'],
    [stableLauncherStore, 'stable launcher store'],
    [coreMain, 'Core main'],
  ]) {
    if (/process\.platform/u.test(source)) fail(`${name} retains a host branch outside its platform policy`);
  }
  for (const token of [
    'WindowsCoreRuntimeRetirement',
    'retireWindowsCoreStackDatabase',
    'createWindowsOnlineBackupRestore',
    'windowsRuntimeRetirement',
    'windowsIngressCleanupBlocked',
    'pendingRetirementTargets',
    'pendingRetiredDatabaseArtifacts',
    'currentGracefulExit',
    'failClosedExitPending',
    'createRunningCoreLifecycle',
  ]) {
    if (rootComposition.includes(token) || runningCoreLifecycle.includes(token)) fail(`shared runtime composition retains Windows owner state: ${token}`);
  }
  if (/\bclosed\s*:|\brequestShutdown\s*[:(]/u.test(runningCoreLifecycle)) {
    fail('generic RunningCore exposes a Windows shutdown capability');
  }
  const compositionProduction = listDirectory('apps/core/src/composition')
    .filter((name) => name.endsWith('.ts') && !name.includes('.test.'))
    .map((name) => read(`apps/core/src/composition/${name}`))
    .join('\n');
  for (const obsolete of ['liveStackRetirement', 'bindCoreStackToServerOptions']) {
    if (`${compositionProduction}\n${coreMain}`.includes(obsolete)) fail(`obsolete runtime owner remains: ${obsolete}`);
  }
  requireCount(
    `${stableLauncherPolicy}\n${stableLauncherStore}`,
    'ACTIVATE_PREPARED_TARGET_WINDOWS',
    4,
    'Windows prepared-transition token escaped or disappeared from its policy/store owners',
  );
}

function checkCoreRuntimePublicationPolicy({ read, requireText }) {
  const coreRuntimePolicy = read('apps/core/src/composition/core-runtime-platform-policy.ts');
  for (const snippet of [
    "if (platformKind === 'windows') return windowsCoreRuntimePlatformPolicy;",
    "if (platformKind === 'macos' || platformKind === 'darwin') return macOSCoreRuntimePlatformPolicy;",
    'return baselineCoreRuntimePlatformPolicy;',
    'createCoreStackLifecycle({ ...input, databasePublication: requireSqliteCheckpointPort(input.database) })',
    'startDatabasePublication: (database: SqliteDatabase) => requireSqliteCheckpointPort(database).enableAutomaticWriteAheadLogCheckpoints()',
    'new BaselineCoreRuntimeComposition(input, macOSDatabasePlatformPolicy.openDatabase)',
  ]) {
    requireText(coreRuntimePolicy, snippet, `Core runtime host selector or checkpoint owner drifted: ${snippet}`);
  }
  requireText(
    coreRuntimePolicy,
    'startDatabasePublication: (database: SqliteDatabase) => requireWindowsSqliteCheckpointPort(database).enableAutomaticWriteAheadLogCheckpoints()',
    'Windows runtime publication bypasses its SQLite port',
  );
}
