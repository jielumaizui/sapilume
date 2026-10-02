import { runP2SourceAdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

runP2SourceAdverseMutationGate([
  {
    name: 'P6_M10_PRIOR_COMPARISON_ASSET_LEAKS_INTO_NEXT_INITIAL_LIBRARY',
    target: 'apps/core/src/adapters/sqlite/evolution-repository-learning-method.ts',
    search: 'return protocol.initialLibrary;',
    replacement: `return this.db.all<LearningMethodProtocol['initialLibrary'][number]>(
    \`SELECT body.capability_id AS capabilityId,body.revision_id AS revisionId,body.manifest_digest AS digest
     FROM ev_policy_state AS policy JOIN ev_capability_bodies AS body ON body.candidate_id = policy.active_candidate_id
     WHERE policy.slot_kind = 'TASK_CAPABILITY' AND policy.state = 'ACTIVE' AND body.content_state = 'AVAILABLE'
       AND policy.programme_id = (SELECT programme_id FROM ev_evaluations WHERE evaluation_id = ?) LIMIT 12\`,outerEvaluationId);`,
    compiled: true,
    suite: 'src/modules/evolution/learning-method-comparison.test.ts',
    testNamePattern: 'M10: excludes an actual earlier comparison asset',
    failurePattern: /to deeply equal \[\]/u,
  },
]);
