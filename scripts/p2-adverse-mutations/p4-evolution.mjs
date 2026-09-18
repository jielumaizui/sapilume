export const mutations = [
  {
    name: 'P4 final policy read checks its exact grant generation',
    target: 'apps/core/src/modules/evolution/evolution-comparison.ts',
    search: "if (grant?.state !== 'granted' || String(grant.generation) !== dependency.refGeneration) return false;",
    replacement: "if (grant?.state !== 'granted') return false;",
    compiled: true,
    suite: 'src/composition/evolution-context-remote.integration.test.ts',
    testNamePattern: 'replays exact and controlled native Source input and accounts for shared remote embedding attempts',
  },
  {
    name: 'P4 Context evaluation binds a delivered frame to its frozen Run',
    target: 'apps/core/src/modules/evolution/evolution-comparison.ts',
    search: 'if (frame === null || !unit.runIds.includes(frame.runId)) {',
    replacement: 'if (frame === null) {',
    suite: 'src/modules/evolution/evolution-comparison.test.ts',
    testNamePattern: 'requires the exact delivered frame Run before using a frozen Context pack',
  },
  {
    name: 'P4 proposal producer cannot read held-out units',
    target: 'apps/core/src/adapters/sqlite/evolution-repository-evaluation.ts',
    search: "WHERE evaluation_id = ? AND split = 'TRAINING'\n         AND json_extract(refs_json, '$.consumer') IS NULL ORDER BY ordinal LIMIT 100",
    replacement:
      "WHERE evaluation_id = ? AND split IN ('TRAINING', 'VERIFICATION')\n         AND json_extract(refs_json, '$.consumer') IS NULL ORDER BY ordinal LIMIT 100",
    suite: 'src/adapters/sqlite/evolution-repository-cleanup.test.ts',
    testNamePattern: 'scrubs 10,000 historical unit refs in exact 100-item deletion quanta',
  },
  {
    name: 'P4 preview uses the experiment selector purpose',
    target: 'apps/core/src/modules/context/context-evaluation-preview.ts',
    search: "purpose: 'EVOLUTION_EVALUATION',",
    replacement: "purpose: 'CONTEXT_DELIVERY' as 'EVOLUTION_EVALUATION',",
    compiled: true,
    suite: 'src/composition/evolution-context-remote.integration.test.ts',
    testNamePattern: 'replays exact and controlled native Source input and accounts for shared remote embedding attempts',
  },
  {
    name: 'P4 source invalidation reaches all historical evaluation tokens',
    target: 'apps/core/src/adapters/sqlite/evolution-repository.ts',
    search:
      'const affected = `SELECT evaluation_id FROM ev_dependencies\n      WHERE owner = ? AND ref_kind = ? AND ref_id = ?`;\n    return this.invalidateByQuery(affected, [input.owner, input.refKind, input.refId], input.reasonCode, input.nowMs);',
    replacement:
      'const affected = `SELECT evaluation_id FROM ev_dependencies\n      WHERE owner = ? AND ref_kind = ? AND ref_id = ?\n        AND evaluation_id IN (SELECT active_evaluation_id FROM ev_policy_state)`;\n    return this.invalidateByQuery(affected, [input.owner, input.refKind, input.refId], input.reasonCode, input.nowMs);',
    suite: 'src/adapters/sqlite/evolution-repository-cleanup.test.ts',
    testNamePattern: 'scrubs 10,000 historical unit refs in exact 100-item deletion quanta',
  },
  {
    name: 'P4 model route busy check does not write through an unfinished old profile',
    target: 'apps/core/src/modules/evolution/evolution-route-lifecycle.ts',
    search: 'const busy = this.repository.modelRouteBusy(baseline!.profileId);\n    if (busy.length > 0) throw new ModelRouteBusy(busy);',
    replacement: 'const busy = this.repository.modelRouteBusy(baseline!.profileId);\n    if (false) throw new ModelRouteBusy(busy);',
    compiled: true,
    suite: 'src/composition/evolution-model-route-remote.integration.test.ts',
    testNamePattern: 'compares A/B interpretation and real QA queries per purpose',
  },
  {
    name: 'P4 QA qualification keeps elapsed execution time across claims',
    target: 'apps/core/src/modules/evolution/evolution-model-work.ts',
    search: 'Math.max(0, Math.floor(progress.remainingExecutionBudgetMs - (performance.now() - startedAt)))',
    replacement: 'progress.remainingExecutionBudgetMs',
    suite: 'src/adapters/sqlite/evolution-repository-attempts.test.ts',
    testNamePattern: 'preserves QA benchmark execution time across claims without charging time spent queued',
  },
  {
    name: 'P4 unknown sent attempt cannot automatically requeue',
    target: 'apps/core/src/adapters/sqlite/evolution-repository-attempts.ts',
    search:
      "UPDATE ev_work SET state = 'FAILED', claim_token = NULL, lease_until_ms = NULL,\n         attempts = attempts + 1 WHERE work_id = ? AND state = 'CLAIMED'",
    replacement:
      "UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,\n         attempts = attempts + 1 WHERE work_id = ? AND state = 'CLAIMED'",
    suite: 'src/adapters/sqlite/evolution-repository-attempts.test.ts',
    testNamePattern: 'closes an expired sent claim as unknown without putting it back on the due queue',
  },
];
