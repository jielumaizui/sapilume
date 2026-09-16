import { modelProfileCredentialAccount, modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { OpenAiCompatibleCognitionModelAdapter } from '../adapters/cognition-model/openai-compatible-adapter.js';
import { OpenAiCompatibleEmbeddingAdapter } from '../adapters/remote-model/openai-compatible-embedding-adapter.js';
import { OpenAiCompatibleEvidenceAnswerAdapter } from '../adapters/remote-model/openai-compatible-evidence-answer-adapter.js';
import { OpenAiCompatibleRerankerAdapter } from '../adapters/remote-model/openai-compatible-reranker-adapter.js';
import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import { CognitionOrganizationStore } from '../adapters/sqlite/cognition-organization-store.js';
import { SqliteCognitionQualityStore } from '../adapters/sqlite/cognition-quality-store.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteCognitionVectorStore } from '../adapters/sqlite/cognition-vector-store.js';
import { CognitionWorkshopStore } from '../adapters/sqlite/cognition-workshop-store.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import { SqliteBehaviorApprovalRepository } from '../adapters/sqlite/behavior-approval-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteEvidenceQaQualificationRepository } from '../adapters/sqlite/evidence-qa-qualification-repository.js';
import { SqliteInstallationRepository, SqliteSettingsRepository } from '../adapters/sqlite/installation-repository.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { ApplicationCommandRouter } from '../application/application-command-router.js';
import { ConfigurationCatalog } from '../application/configuration-catalog.js';
import { detectExplicitCognitionIntent } from '../application/explicit-intent.js';
import { ModelCredentialCleanup } from '../application/model-credential-cleanup.js';
import { ModelProfileService } from '../application/model-profiles.js';
import { SourceDeletionCommandCoordinator } from '../application/source-deletion-command.js';
import { RunFeedbackCommand } from '../application/run-feedback-command.js';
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
import { CognitionQuality } from '../modules/cognition/cognition-quality.js';
import { CognitionVectorGeneration, VectorGenerationStale, VectorGenerationUnavailable } from '../modules/context/cognition-vector-generation.js';
import { Context } from '../modules/context/context.js';
import { ContextEvidencePackager } from '../modules/context/context-evidence-packager.js';
import { EvidenceAnswerStage } from '../modules/context/evidence-answer-stage.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { Evolution } from '../modules/evolution/evolution.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../modules/evolution/behavior-policy.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceConnectorCaptureWork } from '../modules/source-evidence/source-connector-capture-work.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { SourceExactQuoteIndexWork } from '../modules/source-evidence/source-exact-quote-index-work.js';
import { SUPPORTED_AGENT_CATALOG } from '../modules/user-control/agent-catalog.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { BehaviorApproval } from '../modules/user-control/behavior-approval.js';
import type { ModelDestinationPolicy } from '../modules/user-control/user-control-contract.js';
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
import { createCognitionModelResolver } from './cognition-model-resolver.js';
import type { CoreStack, CoreStackDeps } from './core-stack-contract.js';
import { buildConfigurationStack } from './core-stack-configuration.js';
import { createCoreStackLifecycle } from './core-stack-lifecycle.js';
import { buildOwnerWorkRunner } from './core-stack-owner-work.js';
import { HumanReadableExportCoordinator } from './export-composer.js';
import { buildFailureProjection } from './failure-projection.js';
import { createOfficeParseWorkerPool } from './office-parse-worker-pool-composition.js';
import { createPortableArchive } from './portable-archive-stack.js';
import { buildReadModelStack } from './read-model-stack.js';
import { buildRetrievalStack } from './retrieval-stack.js';
import { buildConversationHistoryStack } from './source-conversation-history-stack.js';
import { CliProcessRunner } from '../adapters/agent-connector/cli-process-runner.js';
import { createSourceEvidencePersistenceComposition } from './source-evidence-persistence-composition.js';
import { createSourceExactQuoteOwner } from './source-exact-quote-index-composition.js';
import { buildSourceDirectorySync } from './source-directory-sync-composition.js';
import { buildSourceIngestion } from './source-ingestion-composition.js';
import { SupportBundleService } from './support-bundle.js';

export type { CoreStack } from './core-stack-contract.js';
export { recordActivityWithAttention } from '../support/activity-log-support.js';

function buildEvidenceAnswer(input: {
  readonly database: SqliteDatabase;
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly credentials: CoreStackDeps['credentials'];
  readonly modelTransport: CoreStackDeps['modelTransport'];
  readonly vectorGeneration: CognitionVectorGeneration;
  readonly policyPayloadDigest: () => string;
}): EvidenceAnswerStage {
  return new EvidenceAnswerStage({
    repository: new SqliteEvidenceQaQualificationRepository(input.database),
    profiles: () => input.userControl.listCognitionModelProfiles(),
    userId: () => input.userControl.getState().userId,
    dataLifecycle: input.dataLifecycle,
    credentials: input.credentials,
    credentialService: modelProfileCredentialService('LLM'),
    adapterFactory: (adapterInput) =>
      new OpenAiCompatibleEvidenceAnswerAdapter({
        ...adapterInput,
        ...(input.modelTransport === undefined ? {} : { transport: input.modelTransport }),
      }),
    vectorBinding: () => {
      try {
        const admission = input.vectorGeneration.queryAdmission();
        return {
          generationId: admission.generationId,
          profileId: admission.profileId,
          profileGeneration: admission.profileGeneration,
          modelId: admission.modelId,
          dimension: admission.dimension,
          destinationFingerprint: admission.destinationFingerprint,
          capabilityFingerprint: admission.capabilityFingerprint,
        };
      } catch (error) {
        if (error instanceof VectorGenerationUnavailable || error instanceof VectorGenerationStale) return null;
        throw error;
      }
    },
    policyPayloadDigest: input.policyPayloadDigest,
    nowMs: () => Date.now(),
    deadlineNowMs: () => performance.now(),
  });
}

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
}): void {
  input.dataLifecycle.attachSourceDeletion({
    participants: [input.evolution, input.context, input.sourceEvidence],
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

function buildAgentRuntime(
  database: SqliteDatabase,
  context: Context,
  configuration: ConfigurationCatalog,
  dataLifecycle: DataLifecycle,
  sourceEvidence: SourceEvidence,
  userControl: UserControl,
  evolutionRepository: SqliteEvolutionRepository,
): AgentRuntime {
  const runtime = new AgentRuntime(
    new SqliteAgentRuntimeRepository(database),
    context,
    () => configuration.effectiveContextRunBudget(),
    (input) => {
      const userId = userControl.getState().userId;
      const sourceId = sourceEvidence.connectorCapture.findConversationSourceId({
        userId,
        agentRegistrationId: input.agentRegistrationId,
        connectorInstallationId: input.connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
      });
      const contextEligibility = dataLifecycle.checkEligibility({
        useKind: 'CONTEXT_DELIVERY',
        userId,
        scope: exactDataUseScope({ agent: input.agentRegistrationId, ...(sourceId === null ? {} : { source: sourceId }) }),
      });
      return {
        eligible: contextEligibility.eligible,
        contextPermissionGeneration: contextEligibility.generation,
        deletionGenerationObserved: sourceId === null ? 0 : (dataLifecycle.deletionBarrierFor('source', sourceId)?.generation ?? 0),
      };
    },
    (runKey) => dataLifecycle.agentRunDeletionBarrier(runKey) !== null,
    {
      snapshot: (nowMs) => (context.listOnlyByUserChoice() ? evolutionRepository.activeContextPolicy(userControl.getState().userId, nowMs) : null),
      resolve: (record, nowMs) =>
        context.listOnlyByUserChoice()
          ? evolutionRepository.frozenContextPolicy(
              userControl.getState().userId,
              record.policyCandidateId!,
              record.policyEvaluationId!,
              record.policyValidityGeneration!,
              record.policyPayloadDigest!,
              nowMs,
            )
          : null,
    },
  );
  return runtime;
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
export function buildCoreStack(deps: CoreStackDeps): CoreStack {
  const database = deps.database;
  const contextRepository = new SqliteContextRepository(database);
  const installations = new SqliteInstallationRepository(database);
  const settings = new SqliteSettingsRepository(database);
  const sessions = new SqliteWebSessionRepository(database, config.webSessionTtlMs.value);
  const modelProfileRepository = new SqliteModelProfileRepository(database);
  const readModelPublication = deps.readModelPublication;
  const readModelStore = new ReadModelStore(database);
  const agentCatalog = SUPPORTED_AGENT_CATALOG;
  const userControl = new UserControl(new SqliteUserControlRepository(database), modelProfileRepository, agentCatalog);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, readModelStore));
  const configurationStore = new SqliteConfigurationRepository(database);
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
  const activityLog = new ActivityLog(database);
  const needsAttention = new NeedsAttention(database);
  const supportProjection: ActivitySupportProjection = {
    transaction: <T>(operation: () => T): T => database.transaction(operation),
    activityLog,
    needsAttention,
  };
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
  const cognitionAdapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: ModelDestinationPolicy;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
  }): OpenAiCompatibleCognitionModelAdapter =>
    new OpenAiCompatibleCognitionModelAdapter({
      ...input,
      ...(deps.modelTransport === undefined ? {} : { transport: deps.modelTransport }),
      totalAttempts: configurationCatalog.effectiveModelTotalAttempts(),
      maxStructuredRepairs: configurationCatalog.effectiveModelStructuredRepairs(),
    });
  const embeddingAdapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: ModelDestinationPolicy;
    dimension: number;
  }): OpenAiCompatibleEmbeddingAdapter =>
    new OpenAiCompatibleEmbeddingAdapter({
      ...input,
      ...(deps.modelTransport === undefined ? {} : { transport: deps.modelTransport }),
    });
  const rerankerAdapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: ModelDestinationPolicy;
  }): OpenAiCompatibleRerankerAdapter =>
    new OpenAiCompatibleRerankerAdapter({
      ...input,
      ...(deps.modelTransport === undefined ? {} : { transport: deps.modelTransport }),
    });
  const modelCredentialCleanup = new ModelCredentialCleanup({
    repository: modelProfileRepository,
    credentials: deps.credentials,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      needsAttention.open(
        'BACKGROUND_WORK_FAILED',
        `model-credential-cleanup:${failure.cleanupId}`,
        `credential cleanup exhausted ${failure.attempts} attempts (${failure.errorCode})`,
      );
    },
  });
  // Rebuildable Support FTS; its late-bound projection source is Cognition.
  const lexicalStore = new SqliteCognitionLexicalStore(database);
  const lexicalIndex: CognitionLexicalIndex = new CognitionLexicalIndex({
    store: lexicalStore,
    projectionSource: (): CognitionLexicalProjectionPort => cognition,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      needsAttention.open(
        'LEXICAL_PROJECTION_STALE',
        'cognition-lexical-index',
        `lexical projection work exhausted bounded retries (${failure.errorCode}); the index rebuilds in the background`,
      );
      recordActivityWithAttention(
        supportProjection,
        'LEXICAL_PROJECTION_FAILED',
        'cognition-lexical-index',
        failure.receiptId,
        `lexical projection receipt exhausted bounded retries (${failure.errorCode})`,
      );
    },
  });
  // MODEL work owns cg_operations and resolves the active profile per round.
  const cognitionRepository = new SqliteCognitionRepository(database, readModelStore);
  const cognition: Cognition = new Cognition({
    repository: cognitionRepository,
    organizationRepository: new CognitionOrganizationStore(database, readModelStore),
    workshopRepository: new CognitionWorkshopStore(database, cognitionRepository),
    sourceEvidence,
    dataLifecycle,
    modelResolver: createCognitionModelResolver({
      profiles: () => userControl.listCognitionModelProfiles(),
      readCredential: (credentialRef) => deps.credentials.read(modelProfileCredentialService('LLM'), credentialRef),
      adapterFor: cognitionAdapterFactory,
    }),
    configuration: cognitionConfiguration,
    distillation: distillationConfiguration,
    relationCandidates: lexicalIndex,
    lexicalReceipts: lexicalStore,
    userId: () => userControl.getState().userId,
    evidenceWaitMaxMs: () => COGNITION_EVIDENCE_WAIT_MAX_MS,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        supportProjection,
        'COGNITION_MODEL_WORK_FAILED',
        'cognition-operation',
        failure.operationId,
        `cognition operation exhausted bounded retries (${failure.errorCode})`,
      );
    },
  });
  const cognitionQuality = new CognitionQuality({
    repository: new SqliteCognitionQualityStore(database, readModelStore),
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
  });
  const cognitionVectorGeneration = new CognitionVectorGeneration({
    store: new SqliteCognitionVectorStore(database),
    source: cognition,
    dataLifecycle,
    profiles: () => userControl.listCognitionModelProfiles(),
    userId: () => userControl.getState().userId,
    credentials: deps.credentials,
    credentialService: modelProfileCredentialService('EMBEDDING'),
    adapterFactory: embeddingAdapterFactory,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        supportProjection,
        'BACKGROUND_WORK_FAILED',
        'cognition-vector-generation',
        failure.generationId,
        `vector generation failed for ${failure.revisionId} (${failure.errorCode})`,
      );
    },
  });
  const sourceDeletionCommands = new SourceDeletionCommandCoordinator({
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle,
    cognition,
    sourceEvidence,
    activitySupport: supportProjection,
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
  const evolutionRepository = new SqliteEvolutionRepository(database, evolutionConfiguration);
  const baselineBehaviorDigest = behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE);
  const evidenceAnswer = buildEvidenceAnswer({
    database,
    userControl,
    dataLifecycle,
    credentials: deps.credentials,
    modelTransport: deps.modelTransport,
    vectorGeneration: cognitionVectorGeneration,
    policyPayloadDigest: () => evolutionRepository.activeContextPolicy(userControl.getState().userId, Date.now())?.payloadDigest ?? baselineBehaviorDigest,
  });
  const context = new Context({
    repository: contextRepository,
    selector: retrieval.selector,
    evidencePackager: contextEvidencePackager,
    evidenceAnswer,
    retentionDays: () => configurationCatalog.effectiveContextPackReceiptRetentionDays(),
    nowMs: () => Date.now(),
    deadlineNowMs: () => performance.now(),
  });
  // Context maintenance never writes from the delivery prepare path.
  context.purgeExpired();
  const agentRuntime = buildAgentRuntime(database, context, configurationCatalog, dataLifecycle, sourceEvidence, userControl, evolutionRepository);
  const evolution = new Evolution(
    evolutionRepository,
    sourceEvidence,
    agentRuntime,
    context,
    dataLifecycle,
    userControl.getState().userId,
    new BehaviorApproval(new SqliteBehaviorApprovalRepository(database)),
    configurationCatalog,
  );
  contextConfiguration.attachPackRetentionInvalidation(() => evolution.invalidatePackRetention());
  contextConfiguration.attachSelectionConfigurationInvalidation(() => evolution.invalidateForContextConfiguration());
  cognitionRepository.attachWithdrawalInvalidation((cognitionId) => evolution.invalidateCognitionWithdrawal(cognitionId));
  agentRuntime.attachContextShadowObserver((input) => evolution.captureContextShadowFrame(input));
  const modelProfiles = new ModelProfileService({
    userControl,
    dataLifecycle,
    credentials: deps.credentials,
    credentialServiceFor: modelProfileCredentialService,
    credentialAccountFor: modelProfileCredentialAccount,
    distillationReserves: () => configurationCatalog.effectiveDistillationReserves(),
    cognitionAdapterFactory,
    embeddingAdapterFactory,
    rerankerAdapterFactory,
    transact: <T>(operation: () => T): T => database.transaction(operation),
    onEvidenceAnswerAvailabilityChanged: () => evolution.invalidateForQaAvailability(),
  });
  dataLifecycle.attachEvolutionInvalidation({
    source: (sourceId) => evolution.invalidateSource(sourceId),
    run: (runId) => evolution.invalidateRun(runId),
    grant: (permissionId) => evolution.invalidateGrant(permissionId),
    useGranted: (grant) => evolution.invalidateForNewGrant(grant),
  });
  dataLifecycle.attachAgentRunDeletion([evolution, context, agentRuntime]);
  const runFeedback = new RunFeedbackCommand({
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle,
    sourceEvidence,
    agentRuntime,
    context,
    invalidateEvolutionCut: (sourceId, runIds) => evolution.invalidateForFeedbackChange(sourceId, runIds),
    observeEvolutionFeedback: (input) => evolution.observeFeedback(input),
  });
  const agentSessions = new InMemoryAgentSessionStore();
  const adapters = buildAgentAdapterStack({
    managedInstallLayout: deps.managedInstallLayout,
    database,
    requestedDataDir: deps.requestedDataDir,
    installationId: deps.installationId,
    credentials: deps.credentials,
    userControl,
    sessions: agentSessions,
    history,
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
  });
  const { codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter } = adapters;
  // Spaces read projections; detail routes re-read canonical owners.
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
    cognitionVectorGeneration,
  });
  const captureWork = new SourceConnectorCaptureWork({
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
      failureProjection.connector();
    },
    onTerminalPurge: failureProjection.connector,
  });
  const { ownerWorkRegistry, durableWorkRunner } = buildOwnerWorkRunner({
    captureWork,
    sourceEvidence,
    sourceExactQuoteIndex,
    cognition,
    cognitionQuality,
    cognitionVectorGeneration,
    context,
    evolution,
    dataLifecycle,
    lexicalIndex,
    readModelMaintenance: readModels.maintenance,
    modelCredentialCleanup,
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
  const diagnosticsReadModel = new DiagnosticsReadModel(database, activityLog, readModels.status, deps.diagnosticsLifecycle);
  const supportBundle = new SupportBundleService(diagnosticsReadModel, deps.requestedDataDir);
  const lifecycle = (deps.createLifecycle ?? createCoreStackLifecycle)({
    cliProcesses,
    database,
    durableWorkRunner,
    portableArchive,
    humanReadableExport,
    context,
    officeParsePool,
  });
  const stack: CoreStack = {
    db: database,
    installations,
    settings,
    sessions,
    userControl,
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
    cognition,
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
