export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'lost terminal claim rolls back preceding cognition writes',
          target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
          search: '    if (!transitioned) throw new CognitionClaimLost();',
          replacement: '    void transitioned;',
          suite: 'src/adapters/sqlite/global-cognition-owner.test.ts',
          testNamePattern: 'rolls back prior transaction writes',
        },
        {
          name: 'stale automatic failure cannot finalize the new claimant',
          target: 'apps/core/src/modules/cognition/cognition-admission-policy.ts',
          search: '      if (current?.claimToken !== claimToken) return false;',
          replacement: '      if (current === null) return false;\n      claimToken = current.claimToken ?? claimToken;',
          suite: 'src/adapters/sqlite/global-cognition-episode-owner.test.ts',
          testNamePattern: 'old automatic claimant.*permanent',
        },
      ]
    : []),
  {
    name: 'consolidation transition omits the Quality invalidation owner',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search:
      '        this.recordOperationProjectionChange(operationId, changedAtMs);\n' +
      '        this.invalidateQualityForConsolidationTransition(operationId, changedAtMs);',
    replacement: '        this.recordOperationProjectionChange(operationId, changedAtMs);',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    testNamePattern: 'opens and resolves a consolidation failure after only real operation transitions change',
  },
  {
    name: 'idle Quality state keeps its accepted watermark after a consolidation transition',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: '       SET due_at_ms=MIN(due_at_ms, ?), last_cognition_watermark=NULL,',
    replacement: '       SET due_at_ms=MIN(due_at_ms, ?), last_cognition_watermark=last_cognition_watermark,',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    testNamePattern: 'opens and resolves a consolidation failure after only real operation transitions change',
  },
  {
    name: 'in-progress Quality sweep keeps its cursor after a consolidation transition',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search:
      "           sweep_token=NULL, sweep_stage='IDLE', scan_after_key=NULL,\n" + '           sweep_cognition_watermark=NULL, sweep_source_watermark=NULL',
    replacement:
      '           sweep_token=sweep_token, sweep_stage=sweep_stage, scan_after_key=scan_after_key,\n' +
      '           sweep_cognition_watermark=sweep_cognition_watermark, sweep_source_watermark=sweep_source_watermark',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    testNamePattern: 'restarts a multi-claim sweep when a consolidation transition invalidates its input',
  },
  {
    name: 'ordinary interpretation transition invalidates Quality',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: "         WHERE operation_id=? AND operation_kind='CONSOLIDATION'",
    replacement: '         WHERE operation_id=?',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    testNamePattern: 'does not invalidate Quality for an ordinary interpretation transition',
  },
  {
    name: 'operation transition commits before a failed Quality invalidation',
    target: 'apps/core/src/adapters/sqlite/cognition-operation-store.ts',
    search: '    return this.db.transaction(() => {\n      const changed =',
    replacement: '    return ((operation: () => boolean) => operation())(() => {\n      const changed =',
    suite: 'src/adapters/sqlite/global-cognition-quality.test.ts',
    testNamePattern: 'rolls back a consolidation transition when its Quality invalidation cannot commit',
  },
];
