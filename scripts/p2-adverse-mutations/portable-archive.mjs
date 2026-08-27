export const mutations = [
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
    testNamePattern: 'cancels a live encryption operation and releases its exact cut without publishing',
  },
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows portable snapshot suspends durable work claims',
          target: 'apps/core/src/composition/portable-archive-platform-policy.ts',
          search:
            '    durableWorkRunner.withClaimsSuspended(async () => {\n' +
            '      await requireWindowsSqliteCheckpointPort(database).waitForWriteAheadLogCheckpoint();\n' +
            '      await requireWindowsSqliteBackupPort(database).backupOwnedTarget(snapshotTarget);\n' +
            '    }),',
          replacement:
            '    (async () => {\n' +
            '      await requireWindowsSqliteCheckpointPort(database).waitForWriteAheadLogCheckpoint();\n' +
            '      await requireWindowsSqliteBackupPort(database).backupOwnedTarget(snapshotTarget);\n' +
            '    })(),',
          suite: 'src/composition/portable-archive-export.test.ts',
          testNamePattern: 'keeps the snapshot platform boundary and suspends claims before cut mutation exclusivity',
        },
        {
          name: 'Windows portable snapshot observes pending WAL publication',
          target: 'apps/core/src/composition/portable-archive-platform-policy.ts',
          search: '      await requireWindowsSqliteCheckpointPort(database).waitForWriteAheadLogCheckpoint();',
          replacement: '      void database;',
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
