export const mutations = [
  {
    name: 'portable frame loop yields to application cancellation',
    target: 'apps/core/src/composition/portable-archive-format.ts',
    search: '  await new Promise<void>((resolve) => setImmediate(resolve));',
    replacement: '  await Promise.resolve();',
    suite: 'src/composition/portable-archive-format.test.ts',
  },
  {
    name: 'portable owner records remain the direct lazy codec path',
    target: 'apps/core/src/composition/portable-owner-records.ts',
    search:
      '    records(sources: PortableOwnerExportSources, origins: PortableExportOrigins): Iterable<PortableOwnerRecord> {\n      return ordered(ownerId, input.definitions(sources, origins));\n    },',
    replacement: '    records(): Iterable<PortableOwnerRecord> {\n      return [];\n    },',
    suite: 'src/composition/portable-owner-records.test.ts',
  },
  {
    name: 'portable shutdown aborts and drains detached exports',
    target: 'apps/core/src/composition/portable-archive-export.ts',
    search: '    for (const controller of this.activeOperations.values()) controller?.abort();',
    replacement: '    void this.activeOperations;',
    suite: 'src/composition/portable-archive-export.test.ts',
  },
  {
    name: 'SAPBK02 settles live portable resources before database replacement',
    target: 'apps/core/src/composition/online-backup-restore.ts',
    search: '      await input.live.stack.portableArchive.prepareForDatabaseReplacement(Date.now());',
    replacement: '      void input.live.stack.portableArchive;',
    suite: 'src/composition/root-backup-restore.test.ts',
  },
  {
    name: 'SAPBK02 discards restored portable rows without their external scratch',
    target: 'apps/core/src/adapters/sqlite/backup-restore-support.ts',
    search: '  discardRestoredPortableArchiveOperations(db);',
    replacement: '  void db;',
    suite: 'src/composition/backup-restore.test.ts',
  },
  {
    name: 'portable operation transition time remains monotonic',
    target: 'apps/core/src/adapters/sqlite/portable-archive-operation-repository.ts',
    search: '       SET state = ?${columns}, updated_at_ms = max(updated_at_ms, ?)',
    replacement: '       SET state = ?${columns}, updated_at_ms = ?',
    suite: 'src/adapters/sqlite/portable-archive-operation-repository.test.ts',
  },
];
