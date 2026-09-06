export const mutations = [
  {
    name: 'operation creation omits the Sources projection receipt',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search:
      '      this.recordSourceOperationChange(record.operationId, record.createdAtMs);\n' +
      '      this.recordOperationProjectionChange(record.operationId, record.createdAtMs);',
    replacement: '      this.recordOperationProjectionChange(record.operationId, record.createdAtMs);',
    suite: 'src/support/read-models/global-read-models.test.ts',
    testNamePattern: 'reprojects Sources after a real operation is created and completed without duplicate terminal deltas',
  },
  {
    name: 'operation transition omits the Sources projection receipt',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: '        this.recordSourceOperationChange(operationId, changedAtMs);\n' + '        this.recordOperationProjectionChange(operationId, changedAtMs);',
    replacement: '        this.recordOperationProjectionChange(operationId, changedAtMs);',
    suite: 'src/support/read-models/global-read-models.test.ts',
    testNamePattern: 'reprojects Sources after a real operation is created and completed without duplicate terminal deltas',
  },
  {
    name: 'operation transition points the Sources receipt at the operation identity',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: '      ownerObjectId: source.source_id,',
    replacement: '      ownerObjectId: operationId,',
    suite: 'src/support/read-models/global-read-models.test.ts',
    testNamePattern: 'reprojects Sources after a real operation fails',
  },
  {
    name: 'Sources read model accepts operation identities as a second receipt owner',
    target: 'apps/core/src/support/read-models/read-model-maintenance.ts',
    search: "if (receipt.space === 'sources' && receipt.ownerKind === 'SOURCE') sourceIds.push(receipt.ownerObjectId);",
    replacement: "if (receipt.space === 'sources' && ['SOURCE', 'OPERATION'].includes(receipt.ownerKind)) sourceIds.push(receipt.ownerObjectId);",
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'invalidates Sources from the atomic Cognition operation state owner',
  },
  {
    name: 'operation creation commits before a failed Sources projection receipt',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: '    this.db.transaction(() => {\n      this.requireOne(\n        this.db.run(\n          `INSERT INTO cg_operations',
    replacement: '    ((operation: () => void) => operation())(() => {\n      this.requireOne(\n        this.db.run(\n          `INSERT INTO cg_operations',
    suite: 'src/support/read-models/global-read-models.test.ts',
    testNamePattern: 'rolls back operation creation when its Sources projection receipt cannot commit',
  },
];
