import { QuickJsCapabilityRuntime } from '../adapters/capability-runtime/quickjs-runtime.js';
import { SqliteActionExecutionStore } from '../adapters/sqlite/action-execution-store.js';
import { SqliteCapabilityLearningStore } from '../adapters/sqlite/capability-learning-store.js';
import { SqliteCapabilityOutputStore } from '../adapters/sqlite/capability-output-store.js';
import { SqliteCognitionProblemHistoryStore } from '../adapters/sqlite/cognition-problem-history-store.js';
import { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import { CapabilityCommands } from '../application/capability-commands.js';
import { HistoricalProblemEpisodes } from '../application/historical-problem-episodes.js';
import { NativeCapabilityCommands } from '../application/native-capability-commands.js';
import type { AgentSessionStore } from '../gateway/local-agent-gateway/gateway-ports.js';
import { Action } from '../modules/action/action.js';
import type { ActionMethodPort } from '../modules/action/action-method-port.js';
import { ActionTaskMethods } from '../modules/action/action-task-methods.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { JudgmentReviews } from '../modules/cognition/judgment-reviews.js';
import type { Context } from '../modules/context/context.js';
import { hasCapabilityExecution } from '../modules/context/worker/context-capability-eligibility.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { CapabilityEvaluation } from '../modules/evolution/capability-evaluation.js';
import { CapabilityEvaluationWork } from '../modules/evolution/capability-evaluation-work.js';
import { CapabilityLearning } from '../modules/evolution/capability-learning.js';
import { CapabilityTrialExecution } from '../modules/evolution/capability-trial-execution.js';
import type { Evolution } from '../modules/evolution/evolution.js';
import type { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { LearningMethodEvaluation } from '../modules/evolution/learning-method-evaluation.js';
import { SourceCapabilityOutput } from '../modules/source-evidence/source-capability-output.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { SourceEvidenceRepository } from '../modules/source-evidence/source-evidence-persistence-contract.js';
import { autonomySourceSelected } from '../modules/user-control/autonomy-envelope.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { ReadModelStore } from '../support/read-models/read-model-store.js';
import { buildActionModelResolver } from './action-model-resolver.js';
import { buildCapabilityModelResolver } from './capability-build-model-resolver.js';
import type { CoreStackDeps } from './core-stack-contract.js';
import { bindReviewTasks } from './review-task-composition.js';

export function buildCapabilityStack(input: {
  readonly runtimeOwnerDirectory: string;
  readonly database: SqliteDatabase;
  readonly cognition: Cognition;
  readonly judgmentReviews: JudgmentReviews;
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
  readonly agentRuntime: AgentRuntime;
  readonly sessions: AgentSessionStore;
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
  const wakeCapabilityScan = (nowMs: number) => input.evolutionRepository.requestCapabilityScan(userControl.getState().userId, nowMs);
  const problems = new SqliteCognitionProblemStore(database, readModelStore, (problemId, nowMs) => {
    input.evolutionRepository.invalidateCapabilityEpisodes(problemId, nowMs);
    wakeCapabilityScan(nowMs);
  });
  const actionStore = new SqliteActionExecutionStore(
    database,
    readModelStore,
    () => input.evolutionConfiguration.read().canLearn,
    wakeCapabilityScan,
    () => input.evolutionConfiguration.autonomy.readEffective().envelope?.dailyComputeMs,
    (executionId) => input.evolutionRepository.learningComputationRemaining(executionId),
  );
  const sourceAllowed = (sourceId: string) => {
    const envelope = input.evolutionConfiguration.autonomy.readEffective().envelope;
    return (
      sourceEvidence.inspectSource(sourceId, { limit: 1 })?.source.lifecycleState === 'ACTIVE' &&
      (envelope === null || autonomySourceSelected(envelope, sourceId))
    );
  };
  const actionModels = buildActionModelResolver({
    userControl,
    dataLifecycle,
    credentials: credentials,
    modelTransport: modelTransport,
    allowActive: (profileId, generation) => evolution.eligibleActiveLlm(profileId, generation),
    sourceAllowed,
  });
  const capabilityRuntime = new QuickJsCapabilityRuntime(input.runtimeOwnerDirectory);
  const capabilityModels = buildCapabilityModelResolver({
    userControl,
    dataLifecycle,
    credentials,
    modelTransport,
    allowActive: (profileId, generation) => evolution.eligibleActiveLlm(profileId, generation),
    sourceAllowed,
  });
  const runtimeDigest = capabilityRuntime.fingerprint();
  const modelTokenLimit = (snapshot: import('../modules/evolution/capability-build-model.js').CapabilityBuildSnapshot) => {
    const profile = userControl
      .listCognitionModelProfiles()
      .find((item) => item.profileId === snapshot.profileId && item.generation === snapshot.profileGeneration);
    if (profile?.limits.kind !== 'LLM') throw new Error('CAPABILITY_BUILD_PROFILE_CHANGED');
    return profile.limits.inputBudgetTokens + profile.limits.outputBudgetTokens;
  };
  const capabilityEvaluation = new CapabilityEvaluation({
    repository: input.evolutionRepository,
    dailyModelCalls: () => input.evolutionConfiguration.read().remoteAttemptBudget,
    modelTokenLimit,
    runtimeDigest,
    initialLibrary: () => input.evolutionRepository.activeCapabilityLibrary(userControl.getState().userId),
  });
  const learningStore = new SqliteCapabilityLearningStore(database, input.evolutionRepository, actionStore);
  const learningMethods: LearningMethodEvaluation = new LearningMethodEvaluation({
    repository: input.evolutionRepository,
    learning: learningStore,
    currentMethod: () => evolution.currentLearningMethodRef(),
    runtimeDigest,
    modelSnapshot: capabilityModels.snapshot,
    dailyModelCalls: () => input.evolutionConfiguration.read().remoteAttemptBudget,
    modelTokenLimit,
    inputCurrent: (id) => capabilityLearning.inputCurrent(id),
    startLeaf: (protocol, phase, ordinal, candidateId) => capabilityLearning.acceptComparison(protocol, phase, ordinal, candidateId),
    remainingRetries: (id, code) => capabilityLearning.comparisonRetries(id, code),
    retryLeaf: (id, code) => capabilityLearning.revise(id, code),
    onQualified: (id) => evolution.activateQualifiedLearningMethod(id),
    activationView: (id) => evolution.learningMethodActivationView(id),
    stopChildren: (id, code) => {
      for (const executionId of learningStore.invalidateComparison(id, code)) capabilityRuntime.cancel(executionId);
    },
  });
  const capabilityLearning: CapabilityLearning = new CapabilityLearning({
    learningMethods,
    currentMethod: () => evolution.currentLearningMethodRef(),
    evaluation: capabilityEvaluation,
    repository: learningStore,
    sourceEvidence,
    dataLifecycle,
    userId: () => userControl.getState().userId,
    learningEnabled: () => input.evolutionConfiguration.read().canLearn && evolution.summary().canLearn,
    autonomy: input.evolutionConfiguration.autonomy,
    cancelExecution: (executionId) => capabilityRuntime.cancel(executionId),
    findProblem: (id, userId) => problems.find(id, userId),
    problemRefs: (id) => problems.sourceRefs(id),
    modelSnapshot: capabilityModels.snapshot,
    resolveModel: capabilityModels.resolve,
    modelSourcesAllowed: capabilityModels.canUseSources,
  });
  evolution.attachCapabilityLearning(() => capabilityLearning.startAutomatic(input.evolutionRepository.automaticCapabilityGap(userControl.getState().userId)));
  const capabilityTrialExecution = new CapabilityTrialExecution({
    repository: input.evolutionRepository,
    sourceEvidence,
    learningStore,
    learning: capabilityLearning,
    actions: actionStore,
    dataLifecycle,
    modelSnapshot: capabilityModels.snapshot,
    runtimeDigest,
    resolveBuildModel: capabilityModels.resolve,
  });
  const capabilityEvaluationWork = new CapabilityEvaluationWork(
    input.evolutionRepository,
    capabilityTrialExecution,
    capabilityLearning,
    (evaluationId) => {
      evolution.activateQualifiedCapability(evaluationId);
    },
    learningMethods,
  );
  const taskMethods = new ActionTaskMethods({
    current: (execution, accepted) => evolution.pinnedTaskCapability(execution, accepted),
    sourceEvidence,
    store: actionStore,
  });
  const methodPort = (execution: import('../modules/action/action-persistence-port.js').FrozenActionExecution) =>
    execution.purpose === 'TASK'
      ? taskMethods
      : execution.purpose === 'TRAIN' && execution.trainingPermitId !== null
        ? capabilityLearning.training
        : capabilityTrialExecution.methods;
  const methods: ActionMethodPort = {
    learner: capabilityLearning.learner,
    current: (execution, accepted) => methodPort(execution).current(execution, accepted),
    input: (execution) => methodPort(execution).input(execution),
    inputReference: (execution) => methodPort(execution).inputReference(execution),
    referenceTime: (execution) => methodPort(execution).referenceTime(execution),
    evidenceCount: (execution) => methodPort(execution).evidenceCount(execution),
    output: (execution, nodeId) => methodPort(execution).output(execution, nodeId),
    record: (record) => methodPort(record.execution).record(record),
    finish: (execution, artifactRef) => methodPort(execution).finish(execution, artifactRef),
    fail: (execution, code) => methodPort(execution).fail(execution, code),
  };
  const executionInputsCurrent = (execution: import('../modules/action/action-persistence-port.js').FrozenActionExecution, acceptedStep = false): boolean => {
    if (
      execution.nativeRequest !== undefined &&
      !nativeCapabilities.requests.executionCurrent(execution.nativeRequest.callerKey, execution.nativeRequest.requestId, acceptedStep, execution.executionId)
    )
      return false;
    if (execution.purpose === 'TRAIN') return methods.current(execution, acceptedStep) !== null;
    if (execution.purpose === 'EVALUATE') return capabilityTrialExecution.methods.isCurrent(execution, acceptedStep);
    if (execution.modelSnapshot !== null && JSON.stringify(execution.modelSnapshot) !== JSON.stringify(actionModels.snapshot())) return false;
    return hasCapabilityExecution(database, { ...execution, allowWaiting: execution.state === 'WAITING_OBSERVATION', acceptedStep });
  };
  // Action.current owns TASK method binding; command readers still need the complete check.
  const executionCurrent = (execution: import('../modules/action/action-persistence-port.js').FrozenActionExecution, acceptedStep = false): boolean =>
    executionInputsCurrent(execution, acceptedStep) &&
    (execution.purpose !== 'TASK' || execution.methodKind !== 'LEARNED' || taskMethods.current(execution, acceptedStep) !== null);
  const action = new Action({
    store: actionStore,
    problems,
    sourceEvidence,
    context,
    outputs: new SourceCapabilityOutput(sourceEvidenceRepository, new SqliteCapabilityOutputStore(database)),
    transact: <T>(operation: () => T): T => database.transaction(operation),
    executionInputsCurrent,
    methods,
    capabilityDependency: (execution, ref, accepted) =>
      execution.purpose === 'TASK'
        ? evolution.taskCapabilityDependency(execution, ref, accepted)
        : execution.purpose === 'TRAIN' && execution.trainingPermitId !== null
          ? capabilityLearning.trainingDependency(execution, ref, accepted)
          : capabilityTrialExecution.dependency(execution, ref, accepted),
    capabilitySourceRefs: (revisionId) => evolution.taskCapabilitySourceRefs(revisionId),
    experiments: capabilityTrialExecution.methods,
    computation: capabilityRuntime,
    guardRuntimeFingerprint: runtimeDigest,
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
    selectTaskCapabilityCandidate: (frame, capabilityId, problemClass) => evolution.selectTaskCapabilityCandidate(frame, capabilityId, problemClass),
    storedCapabilityRevision: (id) => learningStore.storedRevision(id),
    historicalCapabilityRevision: (id) => learningStore.historicalRevision(id),
    executionCurrent,
    deliveryCurrent: (execution) => hasCapabilityExecution(database, { ...execution, allowWaiting: true, allowCompleted: true }),
  });
  const nativeCapabilities = new NativeCapabilityCommands({
    db: database,
    commands: capabilityCommands,
    sourceEvidence,
    userControl,
    agentRuntime: input.agentRuntime,
    dataLifecycle,
    sessions: input.sessions,
  });
  input.cognition.attachProblemHistoryConsumer(
    new HistoricalProblemEpisodes({
      store: new SqliteCognitionProblemHistoryStore(database),
      problems,
      commands: capabilityCommands,
      sources: sourceEvidence,
      userId: () => userControl.getState().userId,
      sourceAllowed,
    }),
  );
  bindReviewTasks({
    reviews: input.judgmentReviews,
    database,
    problems,
    actions: actionStore,
    sources: sourceEvidence,
    userId: () => userControl.getState().userId,
  });
  actionStore.recoverExpired(Number.MAX_SAFE_INTEGER);
  capabilityLearning.recoverExpiredClaims(Number.MAX_SAFE_INTEGER);
  return {
    problems,
    actionStore,
    action,
    capabilityCommands,
    nativeCapabilities,
    capabilityLearning,
    capabilityTrialExecution,
    capabilityEvaluationWork,
    capabilityRuntime,
  };
}
