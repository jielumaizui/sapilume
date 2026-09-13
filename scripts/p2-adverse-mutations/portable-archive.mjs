export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'portable unknown start reconciles the durable operation',
          target: 'apps/control-center/src/features/portable-archive/PortableArchivePanel.tsx',
          search: 'error instanceof ApiCommandOutcomeUnknown ||',
          replacement: 'false ||',
          package: '@sapilume/control-center',
          suite: 'src/features/portable-archive/PortableArchivePanel.test.tsx',
          testNamePattern: 'reconciles an uncertain start against the same durable operation',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? ['snapshot', 'archive'].map((phase) => ({
        name: `portable ${phase} normalization retains its owner failure cause`,
        target: 'apps/core/src/composition/portable-archive-export.ts',
        search: `const primary = error instanceof PortableArchiveExportError ? error : invalid('${phase}');\n      if (this.platformPolicy.strictCleanupReceipts && primary !== error) Object.defineProperty(primary, 'cause', { value: error });`,
        replacement: `const primary = error instanceof PortableArchiveExportError ? error : invalid('${phase}');`,
        suite: 'src/composition/portable-archive-export.test.ts',
        testNamePattern: `retains the Windows ${phase === 'archive' ? 'inventory' : phase} failure cause through coordinator cleanup`,
      }))
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'portable inventory discard settles every writer after one fails',
          target: 'apps/core/src/composition/portable-archive-files.ts',
          search: '...(this.identities === null ? this.writers.map((writer) => () => writer.discard()) : []),',
          replacement: '() => { if (this.identities === null) for (const writer of this.writers) writer.discard(); },',
          suite: 'src/composition/portable-archive-files.test.ts',
          testNamePattern: 'discards all five actual writers',
        },
        {
          name: 'portable inventory construction preserves discard failure',
          target: 'apps/core/src/composition/portable-archive-files.ts',
          search:
            'cleanupAndRethrow(\n' +
            '        error,\n' +
            "        'portable inventory creation and cleanup failed',\n" +
            '        writers.reverse().map((writer) => () => writer.discard()),\n' +
            '      );',
          replacement: 'for (const writer of writers.reverse()) { try { writer.discard(); } catch {} } throw error;',
          suite: 'src/composition/portable-archive-files.test.ts',
          testNamePattern: 'preserves creation and discard failures',
        },
        {
          name: 'portable inventory sort cleanup retains the iteration failure',
          target: 'apps/core/src/composition/portable-archive-files.ts',
          search: "throw new AggregateError([...failures, error], 'portable inventory iteration cleanup failed');",
          replacement: "throw new AggregateError([error], 'portable inventory iteration cleanup failed');",
          suite: 'src/composition/portable-archive-files.test.ts',
          testNamePattern: 'settles every sort run and preserves failures on read-failure',
        },
        {
          name: 'portable inventory sort cleanup attempts every run',
          target: 'apps/core/src/composition/portable-archive-files.ts',
          search:
            'runAllCleanups(\n' +
            "      'portable inventory sort cleanup failed',\n" +
            '      this.sortRuns\n' +
            '        .splice(0)\n' +
            '        .reverse()\n' +
            '        .map((run) => () => unlinkRegularFileNoFollow(run.path, run, this.invalid)),\n' +
            '    );',
          replacement: 'for (const run of this.sortRuns.splice(0).reverse()) unlinkRegularFileNoFollow(run.path, run, this.invalid);',
          suite: 'src/composition/portable-archive-files.test.ts',
          testNamePattern: 'settles every sort run and preserves failures',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'portable numeric membership keys use canonical tuple ordering',
          target: 'apps/core/src/adapters/sqlite/cognition-portable-export-repository.ts',
          search: 'FROM cg_topic_memberships ORDER BY json_array(membership_seq) COLLATE BINARY',
          replacement: 'FROM cg_topic_memberships ORDER BY membership_seq',
          suite: 'src/composition/portable-staging-restore.test.ts',
          testNamePattern: 'restores canonical owners transactionally',
        },
        {
          name: 'portable numeric collection keys include tuple delimiters',
          target: 'apps/core/src/adapters/sqlite/cognition-portable-export-repository.ts',
          search: 'FROM cg_collection_items ORDER BY json_array(item_seq) COLLATE BINARY',
          replacement: 'FROM cg_collection_items ORDER BY CAST(item_seq AS TEXT) COLLATE BINARY',
          suite: 'src/adapters/sqlite/cognition-portable-export-repository.test.ts',
          testNamePattern: 'complete canonical JSON tuple',
        },
      ]
    : []),
  {
    name: 'portable frame loop yields to application cancellation',
    target: 'apps/core/src/composition/portable-archive-format.ts',
    search: '  await new Promise<void>((resolve) => setImmediate(resolve));',
    replacement: '  await Promise.resolve();',
    suite: 'src/composition/portable-archive-format.test.ts',
    testNamePattern: 'yields between frames so an application cancellation can interrupt the stream',
  },
  {
    name: 'portable owner records remain the direct lazy codec path',
    target: 'apps/core/src/composition/portable-owner-records.ts',
    search:
      '    records(sources: PortableOwnerExportSources, origins: PortableExportOrigins): Iterable<PortableOwnerRecord> {\n      return ordered(ownerId, input.definitions(sources, origins));\n    },',
    replacement: '    records(): Iterable<PortableOwnerRecord> {\n      return [];\n    },',
    suite: 'src/composition/portable-owner-records.test.ts',
    testNamePattern: 'has one deterministic four-owner registry and materializes exact owner envelopes',
  },
  {
    name: 'portable shutdown aborts and drains detached exports',
    target: 'apps/core/src/composition/portable-archive-operation-activity.ts',
    search: '    for (const operation of this.operations.values()) operation.controller?.abort();',
    replacement: '    void this.operations;',
    suite: 'src/composition/portable-archive-export.test.ts',
    testNamePattern: 'aborts and drains a detached export before its database can close',
  },
  {
    name: 'Windows portable cancellation waits for its active executor cleanup',
    target: 'apps/core/src/composition/portable-archive-platform-policy.ts',
    search: '    await input.waitForIdle();',
    replacement: '    void input.waitForIdle;',
    suite: 'src/composition/portable-archive-export.test.ts',
    testNamePattern: 'waits for its active executor cleanup before Windows cancellation releases resources',
  },
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows portable snapshot suspends durable work claims',
          target: 'apps/core/src/composition/portable-archive-platform-policy.ts',
          search: '    durableWorkRunner.withClaimsSuspended(() => requireWindowsSqliteBackupPort(database).backupOwnedTarget(snapshotTarget)),',
          replacement: '    requireWindowsSqliteBackupPort(database).backupOwnedTarget(snapshotTarget),',
          suite: 'src/composition/portable-archive-export.test.ts',
          testNamePattern: 'keeps the snapshot platform boundary and suspends claims before cut mutation exclusivity',
        },
        {
          name: 'Windows portable snapshot uses its identity-bound backup target',
          target: 'apps/core/src/composition/portable-archive-platform-policy.ts',
          search: '    durableWorkRunner.withClaimsSuspended(() => requireWindowsSqliteBackupPort(database).backupOwnedTarget(snapshotTarget)),',
          replacement: '    durableWorkRunner.withClaimsSuspended(() => database.backup(snapshotTarget.path)),',
          suite: 'src/composition/portable-archive-export.test.ts',
          testNamePattern: 'keeps the snapshot platform boundary and suspends claims before cut mutation exclusivity',
        },
      ]
    : []),
  {
    name: 'portable cut suspends durable claims before mutation exclusivity',
    target: 'apps/core/src/composition/portable-archive-export.ts',
    search:
      '          await this.dependencies.durableWorkRunner.withClaimsSuspended(() =>\n' +
      '            runPortableCutMutationExclusive({\n' +
      '              admissionGate: this.dependencies.admissionGate,\n' +
      '              operationId,\n' +
      '              inherited: input.runMutationExclusive,\n' +
      '              operation: markCutReady,\n' +
      '            }),\n' +
      '          );',
    replacement:
      '          await runPortableCutMutationExclusive({\n' +
      '            admissionGate: this.dependencies.admissionGate,\n' +
      '            operationId,\n' +
      '            inherited: input.runMutationExclusive,\n' +
      '            operation: () => this.dependencies.durableWorkRunner.withClaimsSuspended(markCutReady),\n' +
      '          });',
    suite: 'src/composition/portable-archive-export.test.ts',
    testNamePattern: 'keeps the snapshot platform boundary and suspends claims before cut mutation exclusivity',
  },
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows portable scratch sweep never competes with an active executor',
          target: 'apps/core/src/composition/portable-archive-platform-policy.ts',
          search: '  deferActiveScratchSweep: true,',
          replacement: '  deferActiveScratchSweep: false,',
          suite: 'src/composition/portable-archive-recovery.test.ts',
          testNamePattern: 'leaves an active operation to its executor instead of reporting scratch repair',
        },
      ]
    : []),
  {
    name: 'SAPBK02 settles live portable resources before database replacement',
    target: 'apps/core/src/composition/windows-online-backup-restore.ts',
    search: '        await stoppedStack.portableArchive.prepareForDatabaseReplacement(Date.now());',
    replacement: '        void stoppedStack.portableArchive;',
    suite: 'src/composition/online-backup-restore.test.ts',
    testNamePattern: 'resumes the old stack after a pre-retirement portable writer drain failure',
  },
  {
    name: 'SAPBK02 discards restored portable rows without their external scratch',
    target: 'apps/core/src/adapters/sqlite/backup-restore-support.ts',
    search: '  discardRestoredPortableArchiveOperations(db);',
    replacement: '  void db;',
    suite: 'src/composition/backup-restore.test.ts',
    testNamePattern: 'keeps current authorization, unions tombstones, discards archive work, and switches atomically',
  },
  {
    name: 'portable operation transition time remains monotonic',
    target: 'apps/core/src/adapters/sqlite/portable-archive-operation-repository.ts',
    search: '       SET state = ?${columns}, updated_at_ms = max(updated_at_ms, ?)',
    replacement: '       SET state = ?${columns}, updated_at_ms = ?',
    suite: 'src/adapters/sqlite/portable-archive-operation-repository.test.ts',
    testNamePattern: 'keeps transition timestamps monotonic when the wall clock moves backwards',
  },
];
