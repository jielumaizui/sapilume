export const mutations = [
  {
    name: 'office capability launcher',
    target: 'apps/core/src/modules/source-evidence/windows-office-worker-sandbox.ts',
    search: '    execPath: input.launcherPath,',
    replacement: '    execPath: process.execPath,',
    suite: 'src/modules/source-evidence/office-worker-pool.test.ts',
    testNamePattern: 'binds the Windows capability policy to the exact native launcher',
  },
  {
    name: 'generic Office pool regains a second Windows owner',
    target: 'apps/core/src/modules/source-evidence/office-worker-pool.ts',
    search: '    const launch = officeWorkerLaunch(this.entryPath, stagingDir, OFFICE_WORKER_MEMORY_MB);',
    replacement:
      "    const launch = process.platform === 'win32'\n" +
      '      ? officeWorkerLaunch(this.entryPath, stagingDir, OFFICE_WORKER_MEMORY_MB)\n' +
      '      : officeWorkerLaunch(this.entryPath, stagingDir, OFFICE_WORKER_MEMORY_MB);',
    suite: 'src/architecture/office-worker-owner-boundaries.test.ts',
    testNamePattern: 'keeps the baseline pool and sandbox free of Windows production state',
  },
  {
    name: 'Office composition orphans the Windows worker owner',
    target: 'apps/core/src/composition/office-parse-worker-pool-composition.ts',
    search: '  return new WindowsOfficeParseWorkerPool({',
    replacement: '  return new OfficeParseWorkerPool({',
    suite: 'src/architecture/office-worker-owner-boundaries.test.ts',
    testNamePattern: 'contains Windows behavior in one composition strategy and one explicit owner',
  },
  {
    name: 'office canonical output read exceeds its owner cap',
    target: 'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts',
    search: 'readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES)',
    replacement: 'readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES + 1)',
    suite: 'src/modules/source-evidence/office-worker-pool.test.ts',
    testNamePattern: 'keeps the exact Windows staged output and locator read caps',
  },
  {
    name: 'office locator output read exceeds its owner cap',
    target: 'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts',
    search: 'readUtf8RegularFileNoFollow(paths.locatorPath, OFFICE_LOCATOR_MAX_BYTES)',
    replacement: 'readUtf8RegularFileNoFollow(paths.locatorPath, OFFICE_LOCATOR_MAX_BYTES + 1)',
    suite: 'src/modules/source-evidence/office-worker-pool.test.ts',
    testNamePattern: 'keeps the exact Windows staged output and locator read caps',
  },
  {
    name: 'office staged-output corruption leaves the faulty child alive',
    target: 'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts',
    search: '      pending.reject(failure);\n      this.fail(slot, failure);',
    replacement: '      pending.reject(failure);',
    suite: 'src/modules/source-evidence/office-worker-pool.test.ts',
    testNamePattern: 'retires the exact Windows child after staged output corruption',
  },
  ...(process.platform === 'win32'
    ? [
        {
          name: 'office exact artifact retry repeats profile deletion',
          target: 'apps/core/src/modules/source-evidence/windows-office-worker-artifacts.ts',
          search: "          record.state = 'LEDGER_ONLY';",
          replacement: "          record.state = 'PROFILE_AND_WORKSPACE';",
          suite: 'src/modules/source-evidence/office-worker-pool.test.ts',
          testNamePattern: 'retries exact ledger removal after the native profile was already deleted',
        },
      ]
    : []),
  {
    name: 'office profile cleanup retries an untyped failure',
    target: 'packages/agent-connector-bridge/src/secure-native-files.ts',
    search: '!isWindowsOfficeSandboxCleanupFailure(error) || attempt === WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS',
    replacement: 'attempt === WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS',
    package: '@sapilume/agent-connector-bridge',
    suite: 'src/secure-native-files.test.ts',
    testNamePattern: 'does not retry an untyped cleanup failure',
  },
  {
    name: 'office profile cleanup loses its Windows scheduling budget',
    target: 'packages/agent-connector-bridge/src/secure-native-files.ts',
    search: 'WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS = 200',
    replacement: 'WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS = 40',
    package: '@sapilume/agent-connector-bridge',
    suite: 'src/secure-native-files.test.ts',
    testNamePattern: 'retries only the typed cleanup failure within the existing Windows release budget',
  },
  {
    name: 'office staged cleanup loses its Windows scheduling budget',
    target: 'apps/core/src/modules/source-evidence/windows-office-worker-artifacts.ts',
    search: 'maxRetries: 5, retryDelay: 100',
    replacement: 'maxRetries: 0, retryDelay: 100',
    suite: 'src/architecture/office-worker-owner-boundaries.test.ts',
    testNamePattern: 'gives every Windows Office owned-path removal a bounded scheduler-release budget',
  },
];
