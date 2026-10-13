import { runP2SourceAdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

runP2SourceAdverseMutationGate([
  {
    name: 'P6_M05_EXPERIMENT_PUBLISHES_PRODUCTION_RESULT',
    target: 'apps/core/src/modules/action/action.ts',
    search: "if (execution.purpose === 'TASK') {\n          const sourceRefs = this.dependencies.capabilitySourceRefs;",
    replacement:
      "if (execution.purpose === 'TASK' || execution.purpose === 'EVALUATE') {\n          const sourceRefs = this.dependencies.capabilitySourceRefs;",
    compiled: true,
    suite: 'src/modules/evolution/capability-trial-execution.test.ts',
    testNamePattern: 'durably consumes the hidden group before dispatch',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M05_OPAQUE_PERMIT_CROSSES_EXECUTION_SCOPE',
    target: 'apps/core/src/adapters/sqlite/evolution-repository-capability.ts',
    search: 'WHERE trial.permit_id = ? AND trial.execution_id = ? AND execution.experiment_permit_id = trial.permit_id',
    replacement: 'WHERE trial.permit_id = ? AND ? IS NOT NULL AND execution.experiment_permit_id = trial.permit_id',
    compiled: true,
    suite: 'src/modules/evolution/capability-trial-execution.test.ts',
    testNamePattern: 'durably consumes the hidden group before dispatch',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M06_ACTIVE_READ_USES_BEHAVIOR_SLOT',
    target: 'apps/core/src/adapters/sqlite/evolution-repository-capability.ts',
    search: "WHERE programme.user_id = ? AND slot.slot_kind = 'TASK_CAPABILITY' AND slot.state = 'ACTIVE'",
    replacement: "WHERE programme.user_id = ? AND slot.slot_kind = 'BEHAVIOR_POLICY' AND slot.state = 'ACTIVE'",
    compiled: true,
    suite: 'src/modules/evolution/capability-activation.test.ts',
    testNamePattern: 'publishes a bounded descriptor and preserves the active capability',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M09_PAUSE_DISCARDS_VALIDATED_USE_CHOICE',
    target: 'apps/core/src/modules/user-control/autonomy-policy.ts',
    search: "mode === 'LEARNING_PAUSED' ? current.canUseValidated : mode === 'BOUNDED_AUTO'",
    replacement: "mode === 'LEARNING_PAUSED' ? current.canUseValidated && false : mode === 'BOUNDED_AUTO'",
    compiled: true,
    suite: 'src/modules/evolution/capability-activation.test.ts',
    testNamePattern: 'publishes a bounded descriptor and preserves the active capability',
    failurePattern: /Tests\s+1 failed/u,
  },
]);
