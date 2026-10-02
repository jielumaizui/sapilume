import { runP2SourceAdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

runP2SourceAdverseMutationGate([
  {
    name: 'P6_M09_READINESS_REOPENS_TERMINAL_OPERATION',
    target: 'apps/core/src/adapters/sqlite/cognition-readiness-store.ts',
    search: 'const current = this.readReadinessRecovery();',
    replacement: `const current = this.readReadinessRecovery();
      if (scan !== null) this.db.run(
        "UPDATE cg_operations SET state = 'received', terminal_at_ms = NULL WHERE state IN ('blocked_model_setup','blocked_permission')"
      );`,
    compiled: true,
    suite: 'src/adapters/sqlite/global-cognition-episode-owner.test.ts',
    testNamePattern: 'recovers unprocessed FILE coverage after new MODEL readiness in ALL scope without reopening the old terminal operation',
    failurePattern: /Tests\s+1 failed/u,
  },
]);
