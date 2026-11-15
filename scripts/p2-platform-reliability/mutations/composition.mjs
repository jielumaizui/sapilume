export const COMPOSITION_PLATFORM_MUTATIONS = Object.freeze([
  {
    order: 9,
    mutation: [
      'stable launcher atomic replacement regains remove then create',
      'apps/core/src/composition/package-upgrade-activation.ts',
      '  replaceOwnerOnlyUtf8RegularFileNoFollow(stored.path, target.content);\n',
      '  removeUtf8RegularFileIfExact(stored.path, current.content);\n  createUtf8RegularFileIfMissingOrExact(stored.path, target.content);\n',
    ],
  },
  {
    order: 13,
    mutation: [
      'Windows stale lock regains process.kill liveness fallback',
      'apps/core/src/composition/process-directory-lock.ts',
      [
        "  if (process.platform === 'win32') {",
        '    const identity = systemProcessIdentity(owner.pid, durability);',
        '    return identity !== null && identity === owner.processIdentity;',
        '  }',
        '',
      ].join('\n'),
      '',
    ],
  },
  {
    order: 16,
    mutation: [
      'real Core connector test regains ambient Agent probes',
      'apps/opencode-connector/src/plugin-core.integration.test.ts',
      '        platform,\n        ...ISOLATED_AGENT_PROBES,\n        openCodeProbe: OPENCODE_DETECTED,',
      '        platform,\n        openCodeProbe: OPENCODE_DETECTED,',
    ],
  },
  {
    order: 18,
    mutation: [
      'root Agent adapter test regains ambient probes',
      'apps/core/src/composition/root-agent-adapter-composition.test.ts',
      '      ...ISOLATED_AGENT_PROBES,\n      clineProbe: CLINE_DETECTED_PROBE,',
      '      clineProbe: CLINE_DETECTED_PROBE,',
    ],
  },
  {
    order: 37,
    mutation: [
      'POSIX PATH on Windows',
      'scripts/p2-gate-runtime.mjs',
      "prependExecutableDirectory(dirname(nodeExecutable), process.env.PATH ?? '')",
      "`${dirname(nodeExecutable)}:${process.env.PATH ?? ''}`",
    ],
  },
  {
    order: 74,
    mutation: [
      'development install loses executable declarations',
      'apps/core/src/composition/development-install-artifacts.ts',
      'sourceFiles(input.executableSourceRoot, developmentExecutablePaths())',
      'sourceFiles(input.executableSourceRoot, new Set())',
    ],
  },
  {
    order: 75,
    mutation: [
      'retained reinstall accepts a foreign stable launcher',
      'apps/core/src/composition/development-install-artifacts.ts',
      'currentDigest !== input.existing.digest',
      'false',
    ],
  },
  {
    order: 76,
    mutation: [
      'retained reinstall bypasses exact stable launcher removal',
      'apps/core/src/composition/development-install-artifacts.ts',
      'removeUtf8RegularFileIfExact(input.path, current.content, input.expectedParent)',
      'createUtf8RegularFileIfMissingOrExact(input.path, current.content)',
    ],
  },
  {
    order: 77,
    mutation: [
      'retained reinstall loses the previous stable launcher descriptor',
      'apps/core/src/composition/installation-lifecycle-install-preparation.ts',
      [
        '            return this.dependencies.materializer.prepareRetained({',
        '              pairId: identities.pairId,',
        '              executableGenerationId: identities.executableGenerationId,',
        '              existingStableLauncher: current.launcherControl.stableLauncher,',
      ].join('\n'),
      [
        '            return this.dependencies.materializer.prepareRetained({',
        '              pairId: identities.pairId,',
        '              executableGenerationId: identities.executableGenerationId,',
      ].join('\n'),
    ],
  },
  {
    order: 78,
    mutation: [
      'stable launcher loses executable declarations',
      'apps/core/src/composition/stable-launcher-attestation.ts',
      'executablePaths: developmentExecutablePaths()',
      'executablePaths: new Set()',
    ],
  },
  {
    order: 79,
    mutation: [
      'package upgrade loses executable declarations',
      'apps/core/src/composition/package-upgrade.ts',
      'executablePaths: developmentExecutablePaths()',
      'executablePaths: new Set()',
    ],
  },
  {
    order: 80,
    mutation: [
      'package activation loses executable declarations',
      'apps/core/src/composition/package-upgrade-activation.ts',
      'walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() })',
      'walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: new Set() })',
    ],
  },
  {
    order: 81,
    mutation: [
      'installed attestation loses executable declarations',
      'apps/core/src/composition/installed-artifact-attestation.ts',
      'executablePaths: developmentExecutablePaths()',
      'executablePaths: new Set()',
    ],
  },
  {
    order: 82,
    mutation: [
      'retained uninstall loses executable declarations',
      'apps/core/src/composition/installation-lifecycle-retained-uninstall.ts',
      'executablePaths: developmentExecutablePaths()',
      'executablePaths: new Set()',
    ],
  },
  {
    order: 83,
    mutation: [
      'lifecycle cleanup accepts an unauthorized executable inventory',
      'apps/core/src/composition/lifecycle-owned-artifact-cleanup.ts',
      "  if (!Buffer.from(expectedInventory).equals(authorized)) throw invalid('executable deletion inventory is invalid');\n",
      '',
    ],
  },
  {
    order: 91,
    mutation: ['Windows RSS owner omitted', 'apps/core/performance/process-memory.ts', 'Get-Process -Id $env:SAPILUME_RSS_PID', 'Get-Process -Id 1'],
  },
  {
    order: 102,
    mutation: [
      'Task Scheduler engine PID compared with parent process',
      'packages/agent-connector-bridge/src/windows-core-service.ts',
      'runtime.pid === taskEnginePid',
      'runtime.parentPid === taskEnginePid',
    ],
  },
  {
    order: 105,
    mutation: [
      'Darwin connector path uses host grammar',
      'packages/agent-connector-bridge/src/core-client.ts',
      "  return posix.join(homeDir, 'Library', 'Application Support', 'Sapilume', 'control', 'runtime');",
      "  return win32.join(homeDir, 'Library', 'Application Support', 'Sapilume', 'control', 'runtime');",
    ],
  },
  {
    order: 116,
    mutation: [
      'Windows formal gate bypasses its Job Object owner',
      'scripts/p2-gate-runtime.mjs',
      '      ? windowsOwned(executable, argumentsList, options)\n',
      '      ? spawnSync(executable, argumentsList, commonOptions(options))\n',
    ],
  },
  {
    order: 117,
    mutation: [
      'process lock identity returns to PowerShell',
      'apps/core/src/composition/process-directory-lock.ts',
      'durability.windowsProcessIdentity(pid)',
      "spawnSync('powershell.exe', ['-Command', 'Get-CimInstance Win32_Process'])",
    ],
  },
  {
    order: 118,
    mutation: [
      'Codex host process record returns to PowerShell',
      'apps/codex-connector/src/codex-host-process.ts',
      'secureNativeFiles.windowsProcessRecord(pid)',
      "spawnSync('powershell.exe', ['-Command', 'Get-CimInstance Win32_Process'])",
    ],
  },
  {
    order: 119,
    mutation: [
      'Codex session marker probe returns to PowerShell',
      'apps/core/src/adapters/codex/platform/windows-process-identity.ts',
      'secureNativeFiles.windowsProcessIdentity(pid)',
      "spawnSync('powershell.exe', ['-Command', 'Get-CimInstance Win32_Process'])",
    ],
  },
  {
    order: 124,
    mutation: [
      'Windows Codex app-server minimum drifts to the baseline release',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      "minimumThreadCliVersion: '0.146.0'",
      "minimumThreadCliVersion: '0.147.0'",
    ],
  },
  {
    order: 125,
    mutation: [
      'baseline Codex app-server minimum drifts to the Windows release',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      "minimumThreadCliVersion: '0.147.0'",
      "minimumThreadCliVersion: '0.146.0'",
    ],
  },
  {
    order: 126,
    mutation: [
      'Windows Codex process lifecycle selects the POSIX owner',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      'processLifecycle: new WindowsCodexAppServerProcessLifecycle()',
      'processLifecycle: new PosixCodexAppServerProcessLifecycle()',
    ],
  },
  {
    order: 127,
    mutation: [
      'baseline Codex process lifecycle selects the Windows owner',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      'processLifecycle: new PosixCodexAppServerProcessLifecycle()',
      'processLifecycle: new WindowsCodexAppServerProcessLifecycle()',
    ],
  },
  {
    order: 128,
    mutation: [
      'Windows Codex installation probe selects the POSIX owner',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      'createInstallationProbe: (timeoutMs) => new WindowsCodexProbe(timeoutMs)',
      'createInstallationProbe: (timeoutMs) => new PosixCodexProbe(timeoutMs)',
    ],
  },
  {
    order: 129,
    mutation: [
      'baseline Codex installation probe selects the Windows owner',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      'createInstallationProbe: (timeoutMs) => new PosixCodexProbe(timeoutMs, { platform: posixInstallationPlatform(platform) })',
      'createInstallationProbe: (timeoutMs) => new WindowsCodexProbe(timeoutMs)',
    ],
  },
  {
    order: 130,
    mutation: [
      'Windows Codex session marker selects the POSIX owner',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      'createProcessStartMarkerProbe: () => new WindowsProcessStartMarkerProbe()',
      'createProcessStartMarkerProbe: () => new PosixProcessStartMarkerProbe(1)',
    ],
  },
  {
    order: 131,
    mutation: [
      'baseline Codex session marker selects the Windows owner',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      'createProcessStartMarkerProbe: (timeoutMs) => new PosixProcessStartMarkerProbe(timeoutMs)',
      'createProcessStartMarkerProbe: () => new WindowsProcessStartMarkerProbe()',
    ],
  },
  {
    order: 132,
    mutation: [
      'Windows Codex hook loses literal PowerShell arguments',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      "commandWindows: '& ' + args.map((arg) => \"'\" + arg.replaceAll(\"'\", \"''\") + \"'\").join(' ')",
      "commandWindows: args.join(' ')",
    ],
  },
  {
    order: 133,
    mutation: [
      'baseline Codex hook loses literal POSIX arguments',
      'apps/core/src/adapters/codex/codex-platform-policy.ts',
      'pluginHookCommand: (args) => ({ command: posixHookCommand(args) })',
      "pluginHookCommand: (args) => ({ command: args.join(' ') })",
    ],
  },
  {
    order: 134,
    mutation: [
      'Codex Agent stack bypasses installation probe capability',
      'apps/core/src/composition/agent-adapter-stack.ts',
      'deps.codexProbe ?? codexPlatformPolicy.createInstallationProbe(config.codexProbeTimeoutMs.value)',
      "deps.codexProbe ?? createCodexPlatformPolicy('darwin').createInstallationProbe(config.codexProbeTimeoutMs.value)",
    ],
  },
  {
    order: 135,
    mutation: [
      'Codex Agent stack plugin probe drops the selected platform policy',
      'apps/core/src/composition/agent-adapter-stack.ts',
      '          codexPlatformPolicy,\n',
      "          createCodexPlatformPolicy('darwin'),\n",
    ],
  },
  {
    order: 136,
    mutation: [
      'Codex session observation drops the selected marker policy',
      'apps/core/src/adapters/codex/codex-session-end-observation.ts',
      'platformPolicy.createProcessStartMarkerProbe(config.codexHostProcessProbeTimeoutMs.value)',
      "createCodexPlatformPolicy('darwin').createProcessStartMarkerProbe(config.codexHostProcessProbeTimeoutMs.value)",
    ],
  },
  {
    order: 137,
    mutation: [
      'Codex marketplace rendering drops the selected platform policy',
      'apps/core/src/adapters/codex/codex-plugin-installer.ts',
      'const content = readCodexPluginTemplate(sourceRelative, this.layout, this.platformPolicy);',
      "const content = readCodexPluginTemplate(sourceRelative, this.layout, createCodexPlatformPolicy('darwin'));",
    ],
  },
  {
    order: 138,
    mutation: [
      'Codex plugin definition probe drops the selected platform policy',
      'apps/core/src/adapters/codex/codex-plugin-probe.ts',
      'definitionStatus(join(cachePluginDir, cachedVersion), cachedVersion, this.expected, this.platformPolicy, allowMissing)',
      "definitionStatus(join(cachePluginDir, cachedVersion), cachedVersion, this.expected, createCodexPlatformPolicy('darwin'), allowMissing)",
    ],
  },
  {
    order: 139,
    mutation: [
      'Codex history integration drops its selected process lifecycle',
      'apps/core/src/adapters/codex/codex-history-integration.ts',
      'processLifecycle: platformPolicy.processLifecycle',
      'processLifecycle: undefined',
    ],
  },
  {
    order: 140,
    mutation: [
      'Codex history integration drops its selected CLI minimum',
      'apps/core/src/adapters/codex/codex-history-integration.ts',
      'platformPolicy.minimumThreadCliVersion,',
      "'0.147.0',",
    ],
  },
  {
    order: 141,
    mutation: [
      'POSIX Codex force-settlement fence expands to the Windows limit',
      'apps/core/src/adapters/codex/codex-app-server-process-lifecycle.ts',
      'const POSIX_CHILD_FORCE_EXIT_MAX_MS = 1_000;',
      'const POSIX_CHILD_FORCE_EXIT_MAX_MS = 5_000;',
    ],
  },
  {
    order: 142,
    mutation: [
      'Windows Codex force-settlement fence contracts to the POSIX limit',
      'apps/core/src/adapters/codex/platform/windows-codex-app-server-process-lifecycle.ts',
      'const WINDOWS_CHILD_FORCE_EXIT_MAX_MS = 5_000;',
      'const WINDOWS_CHILD_FORCE_EXIT_MAX_MS = 1_000;',
    ],
  },
  {
    order: 168,
    mutation: [
      'Windows formal gate accepts a nonempty cleanup receipt',
      'scripts/p2-gate-runtime.mjs',
      '        receipt.activeAfterCleanup === 0 &&\n',
      '        receipt.activeAfterCleanup >= 0 &&\n',
    ],
  },
  {
    order: 215,
    mutation: [
      'OpenClaw lifecycle mistakes incomplete registration configuration for absence',
      'apps/core/src/composition/production-lifecycle-external-effects.ts',
      'query: () => adapter.queryRegistrationCleanupState(),',
      'query: () => adapter.queryRegistration(),',
    ],
  },
  {
    order: 223,
    mutation: [
      'macOS runtime selector bypasses its checkpoint owner',
      'apps/core/src/composition/core-runtime-platform-policy.ts',
      "if (platformKind === 'macos' || platformKind === 'darwin') return macOSCoreRuntimePlatformPolicy;",
      "if (platformKind === 'macos' || platformKind === 'darwin') return baselineCoreRuntimePlatformPolicy;",
    ],
  },
  {
    order: 224,
    mutation: [
      'macOS lifecycle drops the checkpoint drain port',
      'apps/core/src/composition/core-runtime-platform-policy.ts',
      'createCoreStackLifecycle({ ...input, databasePublication: requireSqliteCheckpointPort(input.database) })',
      'createCoreStackLifecycle(input)',
    ],
  },
  {
    order: 225,
    mutation: [
      'macOS startup omits automatic checkpoint publication',
      'apps/core/src/composition/core-runtime-platform-policy.ts',
      'startDatabasePublication: (database: SqliteDatabase) => requireSqliteCheckpointPort(database).enableAutomaticWriteAheadLogCheckpoints()',
      'startDatabasePublication: (_database: SqliteDatabase) => undefined',
    ],
  },
  {
    order: 226,
    mutation: [
      'macOS restored stack reverts to synchronous checkpoint database',
      'apps/core/src/composition/core-runtime-platform-policy.ts',
      'new BaselineCoreRuntimeComposition(input, macOSDatabasePlatformPolicy.openDatabase)',
      'new BaselineCoreRuntimeComposition(input)',
    ],
  },
]);
