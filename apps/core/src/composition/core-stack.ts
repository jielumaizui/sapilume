import type { NativeCapabilityCommands } from '../application/native-capability-commands.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { CliProcessRunner } from '../adapters/agent-connector/cli-process-runner.js';
import { CognitionOrganizationStore } from '../adapters/sqlite/cognition-organization-store.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { buildCapabilityStack } from './core-capability-composition.js';
import type { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import type { SqliteActionExecutionStore } from '../adapters/sqlite/action-execution-store.js';
import { CognitionWorkshopStore } from '../adapters/sqlite/cognition-workshop-store.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import { SqliteInstallationRepository, SqliteSettingsRepository } from '../adapters/sqlite/installation-repository.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { ApplicationCommandRouter } from '../application/application-command-router.js';
import { detectExplicitCognitionIntent } from '../application/explicit-intent.js';
import { ModelCredentialCleanup } from '../application/model-credential-cleanup.js';
import { config } from '../config.js';
import { AgentProviderRegistry } from '../gateway/local-agent-gateway/agent-provider-registry.js';
import { InMemoryAgentSessionStore } from '../gateway/local-agent-gateway/agent-session-store.js';
import { LocalAgentGateway } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import { Cognition } from '../modules/cognition/cognition.js';
import {
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  COGNITION_EVIDENCE_WAIT_MAX_MS,
  type CognitionLexicalProjectionPort,
} from '../modules/cognition/cognition-contract.js';
import type { CognitionQuality } from '../modules/cognition/cognition-quality.js';
import type { CognitionVectorGeneration } from '../modules/context/cognition-vector-generation.js';
import type { Context } from '../modules/context/context.js';
import { ContextEvidencePackager } from '../modules/context/context-evidence-packager.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../modules/evolution/behavior-policy.js';
import { Evolution } from '../modules/evolution/evolution.js';
import { SourceConnectorCaptureWork } from '../modules/source-evidence/source-connector-capture-work.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { SourceExactQuoteIndexWork } from '../modules/source-evidence/source-exact-quote-index-work.js';
import type { ExternalEvidenceSearchWork } from '../modules/source-evidence/external-evidence-work.js';
import { SUPPORTED_AGENT_CATALOG } from '../modules/user-control/agent-catalog.js';
import { P5Settings } from '../modules/user-control/p5-settings.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { ActivityLog } from '../support/activity-log.js';
import { type ActivitySupportProjection, recordActivityWithAttention } from '../support/activity-log-support.js';
import { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { BoundedRetryPolicy } from '../support/durable-work/bounded-retry-policy.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { NeedsAttention } from '../support/needs-attention.js';
import type { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { buildAgentAdapterStack } from './agent-adapter-stack.js';
import { createCognitionForegroundPublisher } from './cognition-foreground-publisher-composition.js';
import { buildCognitionFailureReporting } from './cognition-failure-reporting.js';
import { createCognitionModelPreviewResolver, createCognitionModelResolver } from './cognition-model-resolver.js';
import { buildCognitionQuality } from './cognition-quality-composition.js';
import { buildCognitionVectorGeneration } from './cognition-vector-composition.js';
import { buildEvolutionStack } from './core-evolution-composition.js';
import { buildP5Stack } from './core-p5-composition.js';
import { buildAgentRuntime } from './core-agent-runtime-composition.js';
import { bindP5DeliveryObservers, buildP5RunFeedback } from './core-p5-delivery-observers.js';
import { createSourceDeletionCommands } from './source-deletion-command-composition.js';
import { buildContext } from './core-context-composition.js';
import { buildConfigurationStack } from './core-stack-configuration.js';
import type { CoreStack, CoreStackDeps } from './core-stack-contract.js';
import { createCoreStackLifecycle } from './core-stack-lifecycle.js';
import { buildOwnerWorkRunner } from './core-stack-owner-work.js';
import { buildEvidenceAnswer } from './evidence-answer-composition.js';
import { HumanReadableExportCoordinator } from './export-composer.js';
import { buildFailureProjection } from './failure-projection.js';
import { createOfficeParseWorkerPool } from './office-parse-worker-pool-composition.js';
import { NodePublicWebTransport } from '../adapters/external-search/public-web-transport.js';
import { createPortableArchive } from './portable-archive-stack.js';
import { buildReadModelStack } from './read-model-stack.js';
import { buildRetrievalStack } from './retrieval-stack.js';
import { buildRemoteModelAdapterFactories } from './remote-model-adapter-factories.js';
import { buildConversationHistoryStack } from './source-conversation-history-stack.js';
import { buildSourceDirectorySync } from './source-directory-sync-composition.js';
import { createSourceEvidencePersistenceComposition } from './source-evidence-persistence-composition.js';
import { createSourceExactQuoteOwner } from './source-exact-quote-index-composition.js';
import { buildSourceIngestion } from './source-ingestion-composition.js';
import { SupportBundleService } from './support-bundle.js';

export { recordActivityWithAttention } from '../support/activity-log-support.js';
export type { CoreStack } from './core-stack-contract.js';

function buildAgentGateway(input: {
  readonly database: SqliteDatabase;
  readonly agentCatalog: typeof SUPPORTED_AGENT_CATALOG;
  readonly adapters: ReturnType<typeof buildAgentAdapterStack>;
  readonly sessions: InMemoryAgentSessionStore;
  readonly userControl: UserControl;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly needsAttention: NeedsAttention;
  readonly agentRuntime: AgentRuntime;
  readonly cognition: Cognition;
  readonly nativeCapabilities: NativeCapabilityCommands;
}): LocalAgentGateway {
  const { codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter } = input.adapters;
  return new LocalAgentGateway({
    userControl: input.userControl,
    providers: new AgentProviderRegistry([codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter], input.agentCatalog),
    sessions: input.sessions,
    sourceEvidence: input.sourceEvidence,
    dataLifecycle: input.dataLifecycle,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    countOpenConnectorGaps: (objectKeys) => input.needsAttention.countOpen('CONNECTOR_GAP', objectKeys),
    agentRuntime: input.agentRuntime,
    database: input.database,
    conversationCommitHook: (event) => {
      input.nativeCapabilities.requests.wake();
      input.cognition.noteStreamEventCommitted(event);
      if (event.promptText === null) return;
      const intent = detectExplicitCognitionIntent(event.promptText);
      if (intent === null) return;
      input.cognition.submit({
        kind: intent.kind,
        channel: 'HOOK',
        commandText: event.promptText.slice(0, COGNITION_COMMAND_TEXT_MAX_CHARS),
        callerIdempotencyKey: `hook-intent ${event.eventIdentityKey}`,
        agentRegistrationId: event.agentRegistrationId,
        targetHint: null,
      });
    },
  });
}

function prepareOwnerWork(input: {
  readonly dataLifecycle: DataLifecycle;
  readonly actionStore: SqliteActionExecutionStore;
  readonly capabilityLearning: import('../modules/evolution/capability-learning.js').CapabilityLearning;
  readonly problems: SqliteCognitionProblemStore;
  readonly context: Context;
  readonly evolution: Evolution;
  readonly sourceEvidence: SourceEvidence;
  readonly retryPolicy: BoundedRetryPolicy;
  readonly supportProjection: ActivitySupportProjection;
  readonly failureProjection: ReturnType<typeof buildFailureProjection>;
  readonly sourceExactQuoteIndex: SourceExactQuoteIndexWork;
  readonly cognition: Cognition;
  readonly cognitionQuality: CognitionQuality;
  readonly lexicalIndex: CognitionLexicalIndex;
  readonly readModelMaintenance: ReadModelMaintenance;
  readonly modelCredentialCleanup: ModelCredentialCleanup;
  readonly cognitionVectorGeneration: CognitionVectorGeneration;
  readonly externalEvidenceSearchWork: ExternalEvidenceSearchWork;
}): void {
  input.dataLifecycle.attachSourceDeletion({
    participants: [input.evolution, input.capabilityLearning, input.context, input.actionStore, input.problems, input.sourceEvidence],
    retryPolicy: input.retryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        input.supportProjection,
        'SOURCE_DELETION_FAILED',
        'deletion-operation',
        failure.operationId,
        `${failure.participantName} exhausted bounded retries (${failure.errorCode})`,
      );
    },
    onFailureStateChange: input.failureProjection.deletion,
  });
  const nowMs = Date.now();
  input.sourceEvidence.connectorCapture.recoverExpired(nowMs);
  input.sourceEvidence.directorySync.recoverExpiredClaims(nowMs);
  input.sourceEvidence.conversationHistory.recoverExpiredClaims(nowMs);
  input.sourceExactQuoteIndex.recoverExpiredClaims(nowMs);
  input.dataLifecycle.recoverExpiredClaims(nowMs);
  input.evolution.recoverExpiredClaims(nowMs);
  input.cognition.recoverExpiredClaims(nowMs);
  input.cognitionQuality.recoverExpiredClaims(nowMs);
  input.lexicalIndex.recoverExpiredClaims(nowMs);
  input.readModelMaintenance.recoverExpiredClaims(nowMs);
  input.modelCredentialCleanup.recoverExpiredClaims(nowMs);
  input.cognitionVectorGeneration.recoverExpiredClaims(nowMs);
  input.externalEvidenceSearchWork.recoverExpiredClaims(nowMs);
  input.context.recoverExpiredClaims(nowMs);
  input.lexicalIndex.rebuildIfFailed(nowMs);
  input.sourceExactQuoteIndex.rebuildIfFailed(nowMs);
}

export class CoreStackStartupFailure extends Error {
  constructor(
    readonly coreStack: CoreStack,
    cause: unknown,
  ) {
    super('CORE_STACK_STARTUP_FAILED', { cause });
    this.name = 'CoreStackStartupFailure';
  }
}

function startRetrievalWorker(stack: CoreStack, worker: ReturnType<typeof buildRetrievalStack>['worker']): CoreStack {
  try {
    worker.start();
    return stack;
  } catch (error) {
    throw new CoreStackStartupFailure(stack, error);
  }
}

/**
 * The one rebuild function for every DB-bound owner. First boot and
 * the atomic restore switch build their owner graph here through the same
 * lifecycle and owner-work registries; there is no second, hardcoded owner
 * path. Building never activates the
 * stack: beginCoreEpoch, catalog sync and runner start stay with the live
 * caller. Construction repairs expired durable-owner leases and reclaims any
 * process-local read-model epoch that cannot survive a restart. The Context
 * worker pool is warmed only after the complete owned stack is constructed.
 */
function recordCorrectionForEvolution(
  evolution: Evolution | null,
  userControl: UserControl,
  dataLifecycle: DataLifecycle,
  sourceEvidence: SourceEvidence,
  commandId: string,
  text: string,
): boolean {
  const programmeId = evolution?.currentProgrammeForCorrection();
  if (programmeId === null || programmeId === undefined) return false;
  const userId = userControl.getState().userId;
  const sourceId = sourceEvidence.runFeedback.allocateSourceId();
  const captureGrant = dataLifecycle.grantUse({
    useKind: 'USER_COMMAND_CAPTURE',
    userId,
    scope: exactDataUseScope({ source: sourceId, operation: commandId }),
  });
  sourceEvidence.runFeedback.record({
    sourceId,
    userId,
    commandId,
    correctionId: commandId,
    text,
    permissionGeneration: captureGrant.generation,
  });
  dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, source: sourceId }),
  });
  return true;
}

function createSupportProjection(database: SqliteDatabase) {
  const activityLog = new ActivityLog(database);
  const needsAttention = new NeedsAttention(database);
  const supportProjection: ActivitySupportProjection = {
    transaction: <T>(operation: () => T): T => database.transaction(operation),
    activityLog,
    needsAttention,
  };
  return { activityLog, needsAttention, supportProjection };
}

function createModelCredentialCleanup(
  repository: SqliteModelProfileRepository,
  credentials: CoreStackDeps['credentials'],
  retryPolicy: BoundedRetryPolicy,
  needsAttention: NeedsAttention,
): ModelCredentialCleanup {
  return new ModelCredentialCleanup({
    repository,
    credentials,
    retryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      needsAttention.open(
        'BACKGROUND_WORK_FAILED',
        `model-credential-cleanup:${failure.cleanupId}`,
        `credential cleanup exhausted ${failure.attempts} attempts (${failure.errorCode})`,
      );
    },
  });
}

function createConnectorCaptureWork(
  sourceEvidence: SourceEvidence,
  agentGateway: LocalAgentGateway,
  durableRetryPolicy: BoundedRetryPolicy,
  supportProjection: ActivitySupportProjection,
  onFailure: () => void,
): SourceConnectorCaptureWork {
  return new SourceConnectorCaptureWork({
    capture: sourceEvidence.connectorCapture,
    drain: (input) => agentGateway.drainClaimedInboxEvent(input),
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    terminalReceiptRetentionMs: config.inboxTerminalReceiptRetentionMs.value,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        supportProjection,
        'CONNECTOR_EVENT_FAILED',
        'connector-inbox',
        failure.inboxId,
        `${failure.eventKind} exhausted ${failure.attempts} attempts (${failure.errorCode})`,
      );
      onFailure();
    },
    onTerminalPurge: onFailure,
  });
}

export function buildCoreStack(deps: CoreStackDeps): CoreStack {
  const { database, readModelPublication } = deps;
  const contextRepository = new SqliteContextRepository(database);
  contextRepository.recoverInterruptedModelCalls(Date.now());
  const installations = new SqliteInstallationRepository(database);
  const settings = new SqliteSettingsRepository(database);
  const sessions = new SqliteWebSessionRepository(database, config.webSessionTtlMs.value);
  const modelProfileRepository = new SqliteModelProfileRepository(database);
  const readModelStore = new ReadModelStore(database);
  const agentCatalog = SUPPORTED_AGENT_CATALOG;
  const userControl = new UserControl(new SqliteUserControlRepository(database), modelProfileRepository, agentCatalog);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, readModelStore));
  const configurationStore = new SqliteConfigurationRepository(database);
  const p5Settings = new P5Settings(configurationStore);
  const sourcePersistence = createSourceEvidencePersistenceComposition(database, readModelStore);
  const sourceEvidenceRepository = sourcePersistence.repository;
  // P2-01B: office/pdf/html parsing runs only in the bounded worker pool;
  // original bytes are staged as bounded temp files inside the data dir.
  const officeParsePool = createOfficeParseWorkerPool(deps.requestedDataDir);
  const sourceEvidence = new SourceEvidence(sourceEvidenceRepository, dataLifecycle, configurationStore, officeParsePool);
  const sourceIngestion = buildSourceIngestion({ database, sourceEvidence, dataLifecycle, cognition: () => cognition });
  const durableRetryPolicy = new BoundedRetryPolicy({
    maxAttempts: config.durableWorkMaxAttempts.value,
    baseDelayMs: config.durableWorkBaseDelayMs.value,
    jitterRatio: config.durableWorkJitterRatio.value,
  });
  const { activityLog, needsAttention, supportProjection } = createSupportProjection(database);
  const cognitionFailures = buildCognitionFailureReporting(needsAttention, supportProjection);
  const failureProjection = buildFailureProjection({
    dataLifecycle,
    sourceEvidence,
    sourceRepository: sourceEvidenceRepository,
    needsAttention,
  });
  const sourceExactQuoteIndex = createSourceExactQuoteOwner({
    composition: sourcePersistence.exactQuoteIndex,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    supportProjection,
    onTerminalFailure: failureProjection.exactQuote,
  });
  const { cognitionConfiguration, contextConfiguration, distillationConfiguration, evolutionConfiguration, configurationCatalog } = buildConfigurationStack(
    sourceEvidence,
    configurationStore,
    userControl,
    contextRepository,
  );
  const { capabilityBuildAdapterFactory, cognitionAdapterFactory, problemAnalysisAdapterFactory, embeddingAdapterFactory, rerankerAdapterFactory } =
    buildRemoteModelAdapterFactories(deps.modelTransport, configurationCatalog);
  const modelCredentialCleanup = createModelCredentialCleanup(modelProfileRepository, deps.credentials, durableRetryPolicy, needsAttention);
  // Rebuildable Support FTS; its late-bound projection source is Cognition.
  const lexicalStore = new SqliteCognitionLexicalStore(database);
  const lexicalIndex: CognitionLexicalIndex = new CognitionLexicalIndex({
    store: lexicalStore,
    projectionSource: (): CognitionLexicalProjectionPort => cognition,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: cognitionFailures.lexical,
  });
  let evolution: Evolution | null = null;
  const cognitionModelResolverDependencies = {
    profiles: () => userControl.listCognitionModelProfiles(),
    readCredential: (credentialRef: string) => deps.credentials.read(modelProfileCredentialService('LLM'), credentialRef),
    adapterFor: cognitionAdapterFactory,
    allowActive: (profileId: string, generation: number) => evolution?.eligibleActiveLlm(profileId, generation) ?? true,
  };
  const cognitionRepository = new SqliteCognitionRepository(database, readModelStore);
  const modelResolver = createCognitionModelResolver(cognitionModelResolverDependencies);
  const {
    judgmentStandards,
    judgmentSignals,
    judgmentReviews,
    judgmentReviewCommands,
    externalSearchProfile,
    externalSearchAuthorization,
    externalEvidenceRequest,
    externalEvidenceSearch,
    externalEvidenceSearchWork,
    externalEvidencePlans,
    decisionSupportEnvelope,
  } = buildP5Stack({
    database,
    cognitionRepository,
    sourceEvidence,
    dataLifecycle,
    userControl,
    lexicalReceipts: lexicalStore,
    p5Settings,
    configurationStore,
    credentials: deps.credentials,
    publicWebTransport: deps.publicWebTransport ?? new NodePublicWebTransport(),
    officeParser: officeParsePool,
    modelResolver: () => modelResolver(null),
    allowActiveLlm: (profileId, generation) => evolution?.eligibleActiveLlm(profileId, generation) ?? true,
  });
  const cognition: Cognition = new Cognition({
    repository: cognitionRepository,
    organizationRepository: new CognitionOrganizationStore(database, readModelStore),
    workshopRepository: new CognitionWorkshopStore(database, cognitionRepository),
    canonicalDirectSignalCount: (input) => judgmentSignals.canonicalDirectSignalCount(input),
    sourceEvidence,
    dataLifecycle,
    modelResolver,
    modelProfileCurrent: (profileId, generation) => {
      const active = userControl.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
      return active?.profileId === profileId && active.generation === generation && (evolution?.eligibleActiveLlm(profileId, generation) ?? true);
    },
    previewModelResolver: createCognitionModelPreviewResolver(cognitionModelResolverDependencies),
    policy: {
      snapshot: (nowMs) => evolution?.snapshotCognitionPolicyForOperation(nowMs) ?? null,
      frozen: (snapshot, nowMs) => evolution?.frozenCognitionPolicy(snapshot, nowMs) ?? null,
      prepared: (input) => evolution?.capturePreparedCognitionOperation(input),
    },
    evolutionProgrammeId: () => evolution?.currentProgrammeForCorrection() ?? null,
    onCorrectionCommitted: ({ commandId, text }) => recordCorrectionForEvolution(evolution, userControl, dataLifecycle, sourceEvidence, commandId, text),
    configuration: cognitionConfiguration,
    distillation: distillationConfiguration,
    relationCandidates: lexicalIndex,
    lexicalReceipts: lexicalStore,
    userId: () => userControl.getState().userId,
    judgmentStandardFormation: () => p5Settings.read(),
    evidenceWaitMaxMs: () => COGNITION_EVIDENCE_WAIT_MAX_MS,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: cognitionFailures.operation,
  });
  const cognitionQuality = buildCognitionQuality(database, readModelStore, config.ownerWorkClaimLeaseMs.value);
  const cognitionVectorGeneration = buildCognitionVectorGeneration({
    database,
    cognition,
    dataLifecycle,
    userControl,
    credentials: deps.credentials,
    adapterFactory: embeddingAdapterFactory,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    supportProjection,
  });
  const sourceDeletionCommands = createSourceDeletionCommands(
    database,
    { dataLifecycle, cognition, judgmentReviews, sourceEvidence, activitySupport: supportProjection },
    externalSearchAuthorization,
    externalEvidencePlans,
    externalEvidenceSearch,
  );
  dataLifecycle.attachWebSourceExpiry((nowMs) => {
    for (const target of sourceEvidence.web.expiredTargets(nowMs, 25))
      sourceDeletionCommands.request({
        sourceId: target.sourceId,
        expectedSourceGeneration: target.sourceGeneration,
      });
  });
  // Export freezes a DataLifecycle-owned cut before atomic publication.
  const humanReadableExport = new HumanReadableExportCoordinator({
    dataDir: deps.requestedDataDir,
    installationId: deps.installationId,
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle,
    cognition,
    sourceEvidence,
    activitySupport: supportProjection,
  });
  const sourceDirectorySync = buildSourceDirectorySync({ database, dataLifecycle, sourceEvidence, sourceDeletionCommands, retryPolicy: durableRetryPolicy });
  const cliProcesses = new CliProcessRunner();
  const history = buildConversationHistoryStack({
    readerCancellationSettlementMs: deps.readerCancellationSettlementMs,
    processes: cliProcesses,
    sourceEvidence,
    userControl,
    dataLifecycle,
    additionalReaders: deps.conversationHistoryReaders ?? [],
    codexHistorySource: deps.codexHistorySource,
    claudeCodeHistorySource: deps.claudeCodeHistorySource,
    openCodeHistorySource: deps.openCodeHistorySource,
    hermesHistorySource: deps.hermesHistorySource,
    clineHistorySource: deps.clineHistorySource,
    openClawHistorySource: deps.openClawHistorySource,
    drain: (input) => agentGateway.drainClaimedInboxEvent(input),
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    inboxLimits: {
      maxPendingEvents: config.inboxMaxPendingEvents.value,
      maxPendingPayloadBytes: config.inboxMaxPendingPayloadBytes.value,
    },
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        supportProjection,
        'BACKGROUND_WORK_FAILED',
        'source-conversation-history',
        failure.operationId,
        `history import exhausted ${failure.attempts} attempts (${failure.errorCode})`,
      );
      failureProjection.history();
    },
  });
  const retrieval = buildRetrievalStack({
    databasePath: deps.databasePath,
    vectors: cognitionVectorGeneration,
    cognition,
    dataLifecycle,
    profiles: () => userControl.listCognitionModelProfiles(),
    userId: () => userControl.getState().userId,
    credentials: deps.credentials,
    embeddingCredentialService: modelProfileCredentialService('EMBEDDING'),
    embeddingAdapterFactory,
    rerankerCredentialService: modelProfileCredentialService('RERANKER'),
    rerankerAdapterFactory,
  });
  const contextEvidencePackager = new ContextEvidencePackager({ cognition, sourceEvidence });
  const evolutionRepository = new SqliteEvolutionRepository(database, evolutionConfiguration, sourceEvidence);
  const baselineBehaviorDigest = behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE);
  const evidenceAnswer = buildEvidenceAnswer({
    database,
    contextRepository,
    modelCallRetentionDays: () => configurationCatalog.effectiveContextPackReceiptRetentionDays(),
    userControl,
    dataLifecycle,
    credentials: deps.credentials,
    modelTransport: deps.modelTransport,
    vectorGeneration: cognitionVectorGeneration,
    policyPayloadDigest: () => baselineBehaviorDigest,
    allowActiveLlm: (profileId, generation) => evolution?.eligibleActiveLlm(profileId, generation) ?? true,
  });
  const context = buildContext({
    database,
    repository: contextRepository,
    p5Settings,
    decisionSupportDeliveryPolicy: (nowMs) => {
      if (evolution === null) throw new Error('EVOLUTION_NOT_READY');
      return evolution.activeDecisionSupportDelivery(nowMs);
    },
    judgmentStandards,
    judgmentSignals,
    userControl,
    selector: retrieval.selector,
    evidencePackager: contextEvidencePackager,
    evidenceAnswer,
    retentionDays: () => configurationCatalog.effectiveContextPackReceiptRetentionDays(),
  });
  const agentRuntime = buildAgentRuntime(database, context, configurationCatalog, dataLifecycle, sourceEvidence, userControl, () => evolution);
  bindP5DeliveryObservers(database, externalEvidencePlans, context, agentRuntime);
  const evolutionStack = buildEvolutionStack({
    evolutionConfiguration,
    database,
    repository: evolutionRepository,
    sourceEvidence,
    agentRuntime,
    context,
    dataLifecycle,
    userControl,
    decisionSupportEnvelope,
    configurationCatalog,
    cognition,
    judgmentStandards,
    contextConfiguration,
    cognitionRepository,
    credentials: deps.credentials,
    modelTransport: deps.modelTransport,
    cognitionAdapterFactory,
    problemAnalysisAdapterFactory,
    capabilityBuildAdapterFactory,
    embeddingAdapterFactory,
    rerankerAdapterFactory,
  });
  evolution = evolutionStack.evolution;
  const modelProfiles = evolutionStack.modelProfiles;
  const runFeedback = buildP5RunFeedback(database, {
    dataLifecycle,
    sourceEvidence,
    agentRuntime,
    context,
    evolution,
    judgmentSignals,
    p5Settings,
    judgmentReviews,
  });
  const agentSessions = new InMemoryAgentSessionStore();
  const capabilities = buildCapabilityStack({
    database,
    readModelStore,
    dataLifecycle,
    sourceEvidence,
    sourceEvidenceRepository,
    context,
    userControl,
    evolution,
    credentials: deps.credentials,
    modelTransport: deps.modelTransport,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    agentRuntime,
    sessions: agentSessions,
    evolutionRepository,
    evolutionConfiguration,
  });
  const adapters = buildAgentAdapterStack({
    managedInstallLayout: deps.managedInstallLayout,
    database,
    requestedDataDir: deps.requestedDataDir,
    installationId: deps.installationId,
    credentials: deps.credentials,
    userControl,
    sessions: agentSessions,
    history,
    nativeCapabilities: capabilities.nativeCapabilities,
    sourceEvidence,
    agentRuntime,
    dataLifecycle,
    codexProbe: deps.codexProbe,
    codexPluginProbe: deps.codexPluginProbe,
    claudeCodeProbe: deps.claudeCodeProbe,
    claudeCodeHookProbe: deps.claudeCodeHookProbe,
    openCodeProbe: deps.openCodeProbe,
    openCodePluginProbe: deps.openCodePluginProbe,
    hermesProbe: deps.hermesProbe,
    hermesPluginProbe: deps.hermesPluginProbe,
    clineProbe: deps.clineProbe,
    clinePluginProbe: deps.clinePluginProbe,
    openClawProbe: deps.openClawProbe,
    openClawPluginProbe: deps.openClawPluginProbe,
  });
  const agentGateway = buildAgentGateway({
    database,
    agentCatalog,
    adapters,
    sessions: agentSessions,
    userControl,
    sourceEvidence,
    dataLifecycle,
    needsAttention,
    agentRuntime,
    cognition,
    nativeCapabilities: capabilities.nativeCapabilities,
  });
  const { codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter } = adapters;
  const readModels = buildReadModelStack({
    database,
    store: readModelStore,
    publication: readModelPublication,
    selector: retrieval.selector,
    evidencePackager: contextEvidencePackager,
    evidenceAnswer,
    userId: () => userControl.getState().userId,
    ownerGenerations: () => dataLifecycle.ownerGenerations(),
    needsAttention,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
  });
  prepareOwnerWork({
    dataLifecycle,
    actionStore: capabilities.actionStore,
    capabilityLearning: capabilities.capabilityLearning,
    problems: capabilities.problems,
    context,
    evolution,
    sourceEvidence,
    retryPolicy: durableRetryPolicy,
    supportProjection,
    failureProjection,
    sourceExactQuoteIndex,
    cognition,
    cognitionQuality,
    lexicalIndex,
    readModelMaintenance: readModels.maintenance,
    modelCredentialCleanup,
    externalEvidenceSearchWork,
    cognitionVectorGeneration,
  });
  const captureWork = createConnectorCaptureWork(sourceEvidence, agentGateway, durableRetryPolicy, supportProjection, failureProjection.connector);
  const { ownerWorkRegistry, durableWorkRunner } = buildOwnerWorkRunner({
    nativeCapabilityRequests: capabilities.nativeCapabilities.requests,
    captureWork,
    sourceEvidence,
    sourceExactQuoteIndex,
    cognition,
    judgmentReviews,
    cognitionQuality,
    cognitionVectorGeneration,
    context,
    action: capabilities.action,
    capabilityLearning: capabilities.capabilityLearning,
    capabilityEvaluationWork: capabilities.capabilityEvaluationWork,
    evolution,
    dataLifecycle,
    lexicalIndex,
    readModelMaintenance: readModels.maintenance,
    modelCredentialCleanup,
    externalEvidenceSearchWork,
    admissionGate: deps.admissionGate,
    configurationCatalog,
    needsAttention,
    supportProjection,
    installationId: deps.installationId,
  });
  const commandRouter = new ApplicationCommandRouter({
    cognition,
    foregroundPublisher: createCognitionForegroundPublisher(cognition, database),
    foregroundWork: durableWorkRunner,
    interactiveBudgetMs: config.cognitionCommandInteractiveBudgetMs.value,
  });
  const portableArchive = createPortableArchive({
    database,
    dataLifecycle,
    admissionGate: deps.admissionGate,
    durableWorkRunner,
    platformPolicy: deps.portableArchivePlatformPolicy,
    dataDir: deps.requestedDataDir,
    sqliteBusyTimeoutMs: config.sqliteBusyTimeoutMs.value,
  });
  const diagnosticsReadModel = new DiagnosticsReadModel(database, activityLog, readModels.status, deps.diagnosticsLifecycle, {
    databasePath: deps.databasePath,
    dataDir: deps.requestedDataDir,
    configuration: configurationCatalog,
  });
  const supportBundle = new SupportBundleService(diagnosticsReadModel, deps.requestedDataDir);
  const lifecycle = (deps.createLifecycle ?? createCoreStackLifecycle)({
    cliProcesses,
    database,
    durableWorkRunner,
    portableArchive,
    humanReadableExport,
    context,
    officeParsePool,
    capabilityRuntime: capabilities.capabilityRuntime,
  });
  const stack: CoreStack = {
    db: database,
    installations,
    settings,
    sessions,
    userControl,
    p5Settings,
    decisionSupportEnvelope,
    dataLifecycle,
    sourceEvidence,
    sourceIngestion,
    sourceDeletionCommands,
    sourceDirectorySync,
    humanReadableExport,
    portableArchive,
    configurationCatalog,
    modelProfiles,
    agentGateway,
    codexAdapter,
    claudeCodeAdapter,
    openCodeAdapter,
    hermesAdapter,
    clineAdapter,
    openClawAdapter,
    conversationHistoryDiscovery: history.discovery,
    agentRuntime,
    evolution,
    runFeedback,
    capabilityCommands: capabilities.capabilityCommands,
    capabilityLearning: capabilities.capabilityLearning,
    capabilityTrialExecution: capabilities.capabilityTrialExecution,
    capabilityEvaluationWork: capabilities.capabilityEvaluationWork,
    action: capabilities.action,
    cognition,
    judgmentStandards,
    judgmentReviews,
    judgmentReviewCommands,
    externalSearchProfile,
    externalSearchAuthorization,
    externalEvidenceRequest,
    externalEvidenceSearch,
    cognitionQuality,
    context,
    contextConfiguration,
    cognitionConfiguration,
    cognitionLexicalIndex: lexicalIndex,
    cognitionVectorGeneration,
    sourceLibraryReadModel: readModels.sources,
    cognitionWorkshopReadModel: readModels.workshop,
    cognitionHiveReadModel: readModels.hive,
    cognitionMocReadModel: readModels.moc,
    globalDiscoveryReadModel: readModels.discovery,
    readModelStore,
    readModelStatus: readModels.status,
    readModelMaintenance: readModels.maintenance,
    commandRouter,
    ownerWorkRegistry,
    durableWorkRunner,
    activityLog,
    needsAttention,
    diagnosticsReadModel,
    supportBundle,
    synchronizeFailureProjection: failureProjection.synchronize,
    ...lifecycle,
  };
  return startRetrievalWorker(stack, retrieval.worker);
}
