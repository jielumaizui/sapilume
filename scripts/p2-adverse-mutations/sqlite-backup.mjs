const backupProcessSuite = 'src/adapters/sqlite/database-backup-process.test.ts';
const childEntrySuite = 'src/adapters/sqlite/database-child-process-entry-lifecycle.test.ts';
const childSupervisorSuite = 'src/adapters/sqlite/database-child-process-supervisor.test.ts';
const backupTargetSuite = 'src/adapters/sqlite/windows-sqlite-backup-target.test.ts';
const backupSuite = 'src/adapters/sqlite/database-backup.test.ts';
const physicalFilesSuite = 'src/adapters/sqlite/windows-sqlite-physical-files.test.ts';

export const mutations =
  process.platform === 'win32'
    ? [
        {
          name: 'Windows backup requires a terminal complete message and peak RSS',
          target: 'apps/core/src/adapters/sqlite/database-backup-process.ts',
          search: "if (!completeSeen || peakResidentBytes === undefined) throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INCOMPLETE');",
          replacement: "if (false) throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INCOMPLETE');",
          suite: backupProcessSuite,
          testNamePattern: 'rejects exit zero when the child omits its complete message',
        },
        {
          name: 'Windows backup rejects every message after its terminal receipt',
          target: 'apps/core/src/adapters/sqlite/database-backup-process.ts',
          search: "if (completeSeen) throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');",
          replacement: "if (false) throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');",
          suite: backupProcessSuite,
          testNamePattern: 'kills and reaps a child that duplicates its terminal complete message',
        },
        {
          name: 'Windows backup requires child exit zero',
          target: 'apps/core/src/adapters/sqlite/database-backup-process.ts',
          search: "if (code !== 0) throw new Error(`SQLITE_BACKUP_PROCESS_FAILED: ${code ?? 'unknown'}`);",
          replacement: "if (false) throw new Error(`SQLITE_BACKUP_PROCESS_FAILED: ${code ?? 'unknown'}`);",
          suite: backupProcessSuite,
          testNamePattern: 'rejects a complete message when the reaped child exits nonzero',
        },
        {
          name: 'Windows backup uses the bounded backup child failure owner',
          target: 'apps/core/src/adapters/sqlite/database-backup-process.ts',
          search: "    child,\n    owner: 'BACKUP',",
          replacement: "    child,\n    owner: 'CHECKPOINT',",
          suite: backupProcessSuite,
          testNamePattern: 'returns a bounded backup failure with an exact late-reap fence',
        },
        {
          name: 'Windows backup progress protocol rejects extra keys',
          target: 'apps/core/src/adapters/sqlite/database-backup-process.ts',
          search: "!exactKeys(value, ['type', 'totalPages', 'remainingPages']) ||",
          replacement: 'false ||',
          suite: backupProcessSuite,
          testNamePattern: 'rejects non-positive peak RSS and every invalid progress bound',
        },
        {
          name: 'Windows backup terminal protocol requires positive peak RSS',
          target: 'apps/core/src/adapters/sqlite/database-backup-process.ts',
          search: "(value['peakResidentBytes'] as number) <= 0",
          replacement: "(value['peakResidentBytes'] as number) < 0",
          suite: backupProcessSuite,
          testNamePattern: 'rejects non-positive peak RSS and every invalid progress bound',
        },
        {
          name: 'Windows backup progress cannot exceed its current total',
          target: 'apps/core/src/adapters/sqlite/database-backup-process.ts',
          search: "(value['remainingPages'] as number) > (value['totalPages'] as number)",
          replacement: 'false',
          suite: backupProcessSuite,
          testNamePattern: 'rejects non-positive peak RSS and every invalid progress bound',
        },
        {
          name: 'Windows backup protocol failure requests child termination',
          target: 'apps/core/src/adapters/sqlite/database-child-process-supervisor.ts',
          search: "        input.child.kill('SIGKILL');",
          replacement: '        void input.child;',
          suite: backupProcessSuite,
          testNamePattern: 'kills and reaps a child that duplicates its terminal complete message',
        },
        {
          name: 'Windows backup child settlement cannot resolve at kill acceptance',
          target: 'apps/core/src/adapters/sqlite/database-child-process-supervisor.ts',
          search: "        input.child.kill('SIGKILL');",
          replacement: "        input.child.kill('SIGKILL');\n        settleChild();",
          suite: backupProcessSuite,
          testNamePattern: 'returns a bounded backup failure with an exact late-reap fence',
        },
        {
          name: 'Windows database child environment excludes NODE_OPTIONS and PATH',
          target: 'apps/core/src/adapters/sqlite/database-child-process-supervisor.ts',
          search: "const CHILD_ENV_ALLOWLIST = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'] as const;",
          replacement: "const CHILD_ENV_ALLOWLIST = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'NODE_OPTIONS'] as const;",
          suite: childSupervisorSuite,
          testNamePattern: 'builds the database child environment from the exact allowlist without NODE_OPTIONS',
        },
        {
          name: 'Windows database child never detaches descendants',
          target: 'apps/core/src/adapters/sqlite/database-child-process-supervisor.ts',
          search: '        detached: false,',
          replacement: '        detached: true,',
          suite: childSupervisorSuite,
          testNamePattern: 'spawns one non-detached child with exact source identity and sanitized options',
        },
        {
          name: 'Windows database child source identity includes the inode',
          target: 'apps/core/src/adapters/sqlite/database-child-process-supervisor.ts',
          search: 'identity.dev !== BigInt(input.expectedDev) || identity.ino !== BigInt(input.expectedIno)',
          replacement: 'identity.dev !== BigInt(input.expectedDev)',
          suite: childSupervisorSuite,
          testNamePattern: 'rejects a same-path source replacement against the captured child identity',
        },
        {
          name: 'Windows backup child verifies its exact reserved target before writing source bytes',
          target: 'apps/core/src/adapters/sqlite/database-backup-entry.ts',
          search:
            '  assertWindowsSqliteReservedBackupTarget(target);\n' +
            '  const database = new Database(toNamespacedPath(source.path), { readonly: true, fileMustExist: true, timeout: busyTimeoutMs });\n' +
            '  let peakResidentBytes = process.memoryUsage().rss;\n' +
            '  try {\n' +
            '    assertDatabaseSourceIdentityUnchanged(source);\n' +
            '    assertWindowsSqliteBackupTargetIdentityUnchanged(target);',
          replacement:
            '  const database = new Database(toNamespacedPath(source.path), { readonly: true, fileMustExist: true, timeout: busyTimeoutMs });\n' +
            '  let peakResidentBytes = process.memoryUsage().rss;\n' +
            '  try {\n' +
            '    assertDatabaseSourceIdentityUnchanged(source);',
          suite: backupSuite,
          testNamePattern: 'rejects a replaced reserved target before the backup child writes any source bytes',
        },
        {
          name: 'Windows backup progress coalesces to the latest pending update',
          target: 'apps/core/src/adapters/sqlite/database-child-process-entry-lifecycle.ts',
          search: '      pendingProgress = message;',
          replacement: '      pendingProgress ??= message;',
          suite: childEntrySuite,
          testNamePattern: 'keeps one progress send in flight, coalesces to the latest update, then sends one terminal receipt',
        },
        {
          name: 'Windows backup terminal waits for the bounded progress channel to drain',
          target: 'apps/core/src/adapters/sqlite/database-child-process-entry-lifecycle.ts',
          search: '    await waitForProgressDrain();',
          replacement: '    void waitForProgressDrain();',
          suite: childEntrySuite,
          testNamePattern: 'keeps one progress send in flight, coalesces to the latest update, then sends one terminal receipt',
        },
        {
          name: 'Windows backup parent disconnect forces a bounded child exit',
          target: 'apps/core/src/adapters/sqlite/database-child-process-entry-lifecycle.ts',
          search: 'disconnectDeadline ??= setTimeout(() => channel.exit(70), DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS);',
          replacement: 'disconnectDeadline ??= setTimeout(() => void channel, DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS);',
          suite: childEntrySuite,
          testNamePattern: 'sets the disconnect failure immediately and forces a bounded exit only at the deadline',
        },
        {
          name: 'Windows backup terminal removes its parent-disconnect listener',
          target: 'apps/core/src/adapters/sqlite/database-child-process-entry-lifecycle.ts',
          search:
            "          terminal = 'COMPLETED';\n          channel.removeListener('message', onStart);\n          channel.removeListener('disconnect', parentDisconnected);",
          replacement: "          terminal = 'COMPLETED';\n          channel.removeListener('message', onStart);",
          suite: childEntrySuite,
          testNamePattern: 'keeps one progress send in flight, coalesces to the latest update, then sends one terminal receipt',
        },
        {
          name: 'Windows backup destination requires an exact protected parent',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts',
          search: 'const parent = secureNativeFiles.describeDirectory(dirname(input.destinationPath), true);',
          replacement: 'const parent = secureNativeFiles.describeDirectory(dirname(input.destinationPath), false);',
          suite: backupTargetSuite,
          testNamePattern: 'rejects an unprotected destination parent and a forged reserved identity',
        },
        {
          name: 'Windows backup destination cannot overlap any source physical path',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts',
          search: 'if (destinationPaths.some((path) => sourceNames.has(foldedPath(path)))) {',
          replacement: 'if (false) {',
          suite: backupTargetSuite,
          testNamePattern: 'rejects a source main destination without touching the source',
        },
        {
          name: 'Windows backup reserves only an absent four-member destination set',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts',
          search: "if (destinationPaths.some((path) => !pathIsAbsent(path))) throw invalid('destination physical file set already exists');",
          replacement: "if (false) throw invalid('destination physical file set already exists');",
          suite: backupTargetSuite,
          testNamePattern: 'rejects every pre-existing destination member and a hard-link alias',
        },
        {
          name: 'Windows backup accepts only the full reserved target identity',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts',
          search: '    current.changeNs === expected.changeNs',
          replacement: '    true',
          suite: backupTargetSuite,
          testNamePattern: 'rejects an unprotected destination parent and a forged reserved identity',
        },
        {
          name: 'Windows backup completion rejects every retained sidecar',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts',
          search: 'if (physicalFiles.length !== 1 || foldedPath(physicalFiles[0]!.path) !== foldedPath(mainIdentity.path)) {',
          replacement: 'if (physicalFiles.length < 1 || foldedPath(physicalFiles[0]!.path) !== foldedPath(mainIdentity.path)) {',
          suite: backupTargetSuite,
          testNamePattern: 'rejects and cleans a nominal completion that retained any SQLite sidecar',
        },
        {
          name: 'Windows backup cleanup preserves a replaced reserved main',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts',
          search:
            '  if (foldedPath(path) === foldedPath(mainIdentity.path) && (opened.dev !== BigInt(mainIdentity.dev) || opened.ino !== BigInt(mainIdentity.ino))) {',
          replacement: '  if (false) {',
          suite: backupTargetSuite,
          testNamePattern: 'keeps a replacement main while still removing every independently-owned sidecar',
        },
        {
          name: 'Windows SQLite physical file sets include rollback journals',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-physical-files.ts',
          search: "export const WINDOWS_SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;",
          replacement: "export const WINDOWS_SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;",
          suite: physicalFilesSuite,
          testNamePattern: 'removes the complete Windows SQLite physical file set',
        },
        {
          name: 'Windows SQLite scratch parser requires the exact full lowercase UUID leaf',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-physical-files.ts',
          search: '/^(\\.sapilume-(?:snapshot|restore)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.db)(?:-(?:wal|shm|journal))?$/u;',
          replacement:
            '/(\\.sapilume-(?:snapshot|restore)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.db)(?:-(?:wal|shm|journal))?/u;',
          suite: physicalFilesSuite,
          testNamePattern: 'rejects every malformed, aliased or UUID-adjacent scratch leaf',
        },
        {
          name: 'Windows backup consumes a rejected child settlement fail closed',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-database.ts',
          search: "        cleanup.settlement = 'FAILED';",
          replacement: "        cleanup.settlement = 'REAPED';",
          suite: backupSuite,
          testNamePattern: 'consumes a rejected backup settlement and keeps close fail-closed with retained residue',
        },
        {
          name: 'Windows backup target cleanup attempts every independent physical member',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts',
          search: '        destinationPaths.map((path) => () => {',
          replacement: '        destinationPaths.slice(0, 1).map((path) => () => {',
          suite: backupSuite,
          testNamePattern: 'preserves the backup primary first while attempting the complete physical cleanup set',
        },
        {
          name: 'Windows backup cleanup preserves the operation primary as AggregateError item zero',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-database.ts',
          search: "      cleanupAndRethrow(error, 'Windows SQLite backup and destination cleanup both failed', [() => target.cleanup()]);",
          replacement: '      target.cleanup();\n      throw error;',
          suite: backupSuite,
          testNamePattern: 'preserves the backup primary first while attempting the complete physical cleanup set',
        },
        {
          name: 'Windows backup caller consumes the exact main-only completion receipt',
          target: 'apps/core/src/adapters/sqlite/windows-sqlite-database.ts',
          search: '      target.complete();',
          replacement: '      void target;',
          suite: backupSuite,
          testNamePattern: 'rejects and cleans a successful child result that retained a physical sidecar',
        },
      ]
    : [];
