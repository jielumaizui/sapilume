export const INVARIANT_COMMAND = [
  'node --test scripts/check-p1-global-invariants.test.mjs',
  'node scripts/check-p2-adverse-behavior.mjs',
  'node scripts/check-p2-adverse-mutations.mjs',
  'node scripts/p6-problem-action-adverse.mjs',
  'node scripts/p6-capability-runtime-adverse.mjs',
  'node scripts/p6-capability-validation-adverse.mjs',
  'node scripts/p6-native-capability-adverse.mjs',
  'node scripts/p6-adaptive-cognition-adverse.mjs',
  'node scripts/p6-autonomy-adverse.mjs',
  'node scripts/p6-learning-method-adverse.mjs',
  'node scripts/check-p1-global-invariants.mjs',
].join(' && ');

export const BASELINE_PROJECT_CEILINGS = Object.freeze({
  AgentRuntime: { files: 2, occurrences: 17 },
  Cognition: { files: 13, occurrences: 135 },
  CompositionPlatform: { files: 6, occurrences: 13 },
  ConnectorBridge: { files: 3, occurrences: 11 },
  ConnectorGateway: { files: 9, occurrences: 83 },
  Context: { files: 2, occurrences: 21 },
  ControlCenter: { files: 27, occurrences: 361 },
  DataLifecycle: { files: 2, occurrences: 43 },
  LoopbackHttp: { files: 15, occurrences: 190 },
  OtherProduction: { files: 4, occurrences: 29 },
  SharedContracts: { files: 2, occurrences: 23 },
  SourceEvidence: { files: 4, occurrences: 134 },
  SqliteAdapters: { files: 11, occurrences: 264 },
  SupportProjection: { files: 9, occurrences: 242 },
  UserControl: { files: 3, occurrences: 123 },
});

export const BASELINE_SCCS = Object.freeze([]);

export const BASELINE_COGNITION_INHERITANCE = Object.freeze([]);

export const BASELINE_GET_WRITE_CALLS = Object.freeze([
  'apps/core/src/adapters/loopback-http/hive-routes.ts:synchronizeForRead',
  'apps/core/src/adapters/loopback-http/sources-routes.ts:synchronizeForRead',
  'apps/core/src/adapters/loopback-http/workshop-routes.ts:synchronizeForRead',
  'apps/core/src/support/read-models/cognition-hive-read-model.ts:ensureProject',
  'apps/core/src/support/read-models/cognition-hive-read-model.ts:rebuildProject',
  'apps/core/src/support/read-models/read-model-maintenance.ts:synchronizeForRead',
]);

export const BASELINE_LIVE_LEGACY_PATHS = Object.freeze([
  'apps/core/src/adapters/sqlite/backup-restore-support.ts',
  'apps/core/src/adapters/sqlite/data-lifecycle-repository.ts',
  'apps/core/src/adapters/sqlite/source-evidence-repository.ts',
  'apps/core/src/modules/agent-runtime/agent-runtime.ts',
  'apps/core/src/modules/data-lifecycle/data-lifecycle.ts',
  'apps/core/src/modules/source-evidence/source-evidence-contract.ts',
  'apps/core/src/modules/source-evidence/source-evidence-persistence-contract.ts',
  'apps/core/src/modules/source-evidence/source-evidence.ts',
]);

export const BASELINE_LARGE_FILE_CEILINGS = Object.freeze({
  'apps/core/src/modules/source-evidence/source-evidence.ts': 1_378,
  'apps/core/src/adapters/sqlite/data-lifecycle-repository.ts': 1_335,
  'apps/core/src/modules/data-lifecycle/data-lifecycle.ts': 1_124,
  'apps/core/src/adapters/sqlite/backup-restore-support.ts': 1_104,
  'apps/core/src/adapters/sqlite/source-evidence-repository.ts': 1_009,
  'apps/core/src/modules/cognition/cognition.ts': 957,
  'apps/core/src/composition/root.ts': 889,
  'apps/core/src/adapters/sqlite/cognition-operation-store.ts': 880,
  'apps/core/src/modules/user-control/user-control.ts': 827,
});

export const BASELINE_FOCUSED_RUNTIME_DEPENDENCIES = Object.freeze([]);
