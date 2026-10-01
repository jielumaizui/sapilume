import { SqliteCapabilityLearningStore } from '../adapters/sqlite/capability-learning-store.js';
import { QuickJsCapabilityRuntime } from '../adapters/capability-runtime/quickjs-runtime.js';
import { CapabilityLearning } from '../modules/evolution/capability-learning.js';
import type { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import type { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { buildCapabilityModelResolver } from './capability-build-model-resolver.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import { SqliteActionExecutionStore } from '../adapters/sqlite/action-execution-store.js';
import { SqliteCapabilityOutputStore } from '../adapters/sqlite/capability-output-store.js';
import { CapabilityCommands } from '../application/capability-commands.js';
import { Action } from '../modules/action/action.js';
import { SourceCapabilityOutput } from '../modules/source-evidence/source-capability-output.js';
import { hasCapabilityExecution } from '../modules/context/worker/context-capability-eligibility.js';
import { dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { SourceEvidenceRepository } from '../modules/source-evidence/source-evidence-persistence-contract.js';
import type { Context } from '../modules/context/context.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { Evolution } from '../modules/evolution/evolution.js';
import type { ReadModelStore } from '../support/read-models/read-model-store.js';
import { buildActionModelResolver } from './action-model-resolver.js';
import type { CoreStackDeps } from './core-stack-contract.js';

export function buildCapabilityStack(input: {
  readonly database: SqliteDatabase;
  readonly readModelStore: ReadModelStore;
  readonly dataLifecycle: DataLifecycle;
  readonly sourceEvidence: SourceEvidence;
  readonly sourceEvidenceRepository: SourceEvidenceRepository;
  readonly context: Context;
  readonly userControl: UserControl;
  readonly evolution: Evolution;
  readonly evolutionRepository: SqliteEvolutionRepository;
  readonly evolutionConfiguration: EvolutionConfiguration;
  readonly credentials: CoreStackDeps['credentials'];
  readonly modelTransport: CoreStackDeps['modelTransport'];
  readonly claimLeaseMs: number;
}) {
  const {
    database,
    readModelStore,
    dataLifecycle,
    sourceEvidence,
    sourceEvidenceRepository,
    context,
    userControl,
    evolution,
    credentials,
    modelTransport,
    claimLeaseMs,
  } = input;
  const problems = new SqliteCognitionProblemStore(database, readModelStore);
  const actionStore = new SqliteActionExecutionStore(database, readModelStore);
  const actionModels = buildActionModelResolver({
    userControl,
    dataLifecycle,
    credentials: credentials,
    modelTransport: modelTransport,
    allowActive: (profileId, generation) => evolution.eligibleActiveLlm(profileId, generation),
  });
  const capabilityRuntime = new QuickJsCapabilityRuntime();
  const capabilityModels = buildCapabilityModelResolver({
    userControl,
    dataLifecycle,
    credentials,
    modelTransport,
    allowActive: (profileId, generation) => evolution.eligibleActiveLlm(profileId, generation),
  });
  const capabilityLearning = new CapabilityLearning({
    repository: new SqliteCapabilityLearningStore(database, input.evolutionRepository, actionStore),
    sourceEvidence,
    dataLifecycle,
    userId: () => userControl.getState().userId,
    learningEnabled: () => input.evolutionConfiguration.read().enabled && evolution.summary().enabled,
    cancelExecution: (executionId) => capabilityRuntime.cancel(executionId),
    findProblem: (id, userId) => problems.find(id, userId),
    problemRefs: (id) => problems.sourceRefs(id),
    modelSnapshot: capabilityModels.snapshot,
    resolveModel: capabilityModels.resolve,
  });
  const executionCurrent = (execution: import('../modules/action/action-persistence-port.js').FrozenActionExecution, acceptedStep = false): boolean => {
    if (execution.purpose === 'TRAIN') return capabilityLearning.training.current(execution, acceptedStep) !== null;
    if (execution.modelSnapshot !== null && JSON.stringify(execution.modelSnapshot) !== JSON.stringify(actionModels.snapshot())) return false;
    if (!hasCapabilityExecution(database, { ...execution, allowWaiting: execution.state === 'WAITING_OBSERVATION' })) return false;
    const continuation = actionStore.continuation(execution.executionId);
    if (continuation === null) return true;
    const grant = dataLifecycle.dataUseGrant(continuation.permission_id);
    const scope = exactDataUseScope({ operation: execution.executionId, source: continuation.cut_digest });
    return (
      grant?.state === 'granted' &&
      grant.userId === execution.userId &&
      grant.generation === continuation.permission_generation &&
      dataUseGrantCovers('CAPABILITY_EXECUTION', grant.scope, scope)
    );
  };
  const action = new Action({
    store: actionStore,
    problems,
    sourceEvidence,
    context,
    outputs: new SourceCapabilityOutput(sourceEvidenceRepository, new SqliteCapabilityOutputStore(database)),
    transact: <T>(operation: () => T): T => database.transaction(operation),
    executionCurrent,
    training: capabilityLearning.training,
    computation: capabilityRuntime,
    resolveModel: actionModels.resolve,
    claimLeaseMs: Math.max(claimLeaseMs, 120_000),
  });
  const capabilityCommands = new CapabilityCommands({
    db: database,
    problems,
    actions: actionStore,
    sourceEvidence,
    dataLifecycle,
    userId: () => userControl.getState().userId,
    modelSnapshot: actionModels.snapshot,
    executionCurrent,
  });
  actionStore.recoverExpired(Number.MAX_SAFE_INTEGER);
  capabilityLearning.recoverExpiredClaims(Number.MAX_SAFE_INTEGER);
  return { problems, actionStore, action, capabilityCommands, capabilityLearning, capabilityRuntime };
}
