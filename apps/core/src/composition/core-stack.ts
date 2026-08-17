import { modelProfileCredentialAccount, modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { join } from 'node:path';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteInstallationRepository, SqliteSettingsRepository } from '../adapters/sqlite/installation-repository.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteCognitionQualityStore } from '../adapters/sqlite/cognition-quality-store.js';
import { CognitionOrganizationStore } from '../adapters/sqlite/cognition-organization-store.js';
import { CognitionWorkshopStore } from '../adapters/sqlite/cognition-workshop-store.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteCognitionVectorStore } from '../adapters/sqlite/cognition-vector-store.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import { SqliteEvidenceQaQualificationRepository } from '../adapters/sqlite/evidence-qa-qualification-repository.js';
import { OfficeParseWorkerPool } from '../modules/source-evidence/office-worker-pool.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { config } from '../config.js';
import { LocalAgentGateway } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { InMemoryAgentSessionStore } from '../gateway/local-agent-gateway/agent-session-store.js';
import type { CodexInstallationProbe, CodexPluginProbe } from '../adapters/codex/codex-observation.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import { SourceConnectorCaptureWork } from '../modules/source-evidence/source-connector-capture-work.js';
import { readDirectoryFileAtCut } from '../modules/source-evidence/source-directory-scan-fs.js';
import { SourceExactQuoteIndexWork } from '../modules/source-evidence/source-exact-quote-index-work.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import { Context } from '../modules/context/context.js';
import { ContextEvidencePackager } from '../modules/context/context-evidence-packager.js';
import { EvidenceAnswerStage } from '../modules/context/evidence-answer-stage.js';
import { ContextConfiguration } from '../modules/context/context-configuration.js';
import { CognitionVectorGeneration, VectorGenerationStale, VectorGenerationUnavailable } from '../modules/context/cognition-vector-generation.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { Cognition } from '../modules/cognition/cognition.js';
import { CognitionQuality } from '../modules/cognition/cognition-quality.js';
import { CognitionConfiguration } from '../modules/cognition/cognition-configuration.js';
import {
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  COGNITION_EVIDENCE_WAIT_MAX_MS,
  type CognitionLexicalProjectionPort,
} from '../modules/cognition/cognition-contract.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import { detectExplicitCognitionIntent } from '../application/explicit-intent.js';
import {
  OpenAiCompatibleCognitionModelAdapter,
  type ModelTransport,
} from '../adapters/cognition-model/openai-compatible-adapter.js';
import { OpenAiCompatibleEmbeddingAdapter } from '../adapters/remote-model/openai-compatible-embedding-adapter.js';
import { OpenAiCompatibleRerankerAdapter } from '../adapters/remote-model/openai-compatible-reranker-adapter.js';
import { OpenAiCompatibleEvidenceAnswerAdapter } from '../adapters/remote-model/openai-compatible-evidence-answer-adapter.js';
import { type ModelDestinationPolicy } from '../modules/user-control/user-control-contract.js';
import { createCognitionModelResolver } from './cognition-model-resolver.js';
import { ApplicationCommandRouter } from '../application/application-command-router.js';
import { SourceIngestion } from '../application/source-ingestion.js';
import { SourceDeletionCommandCoordinator } from '../application/source-deletion-command.js';
import { SourceDirectorySyncService } from '../application/source-directory-sync.js';
import { HumanReadableExportCoordinator } from './export-composer.js';
import { ConfigurationCatalog } from '../application/configuration-catalog.js';
import { ModelProfileService } from '../application/model-profiles.js';
import { ModelCredentialCleanup } from '../application/model-credential-cleanup.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { SUPPORTED_AGENT_CATALOG } from '../modules/user-control/agent-catalog.js';
import { AgentProviderRegistry } from '../gateway/local-agent-gateway/agent-provider-registry.js';
import type { CodexAgentAdapter } from '../adapters/codex/codex-agent-adapter.js';
import type { ClaudeCodeAgentAdapter } from '../adapters/claude-code/claude-code-agent-adapter.js';
import type { OpenCodeAgentAdapter } from '../adapters/opencode/opencode-agent-adapter.js';
import type { HermesAgentAdapter } from '../adapters/hermes/hermes-agent-adapter.js';
import type { ClineAgentAdapter } from '../adapters/cline/cline-agent-adapter.js';
import type { OpenClawAgentAdapter } from '../adapters/openclaw/openclaw-agent-adapter.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import type { HermesInstallationProbe, HermesPluginProbe } from '../adapters/hermes/hermes-observation.js';
import type { ClineInstallationProbe, ClinePluginProbe } from '../adapters/cline/cline-observation.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from '../adapters/openclaw/openclaw-observation.js';
import { ActivityLog } from '../support/activity-log.js';
import { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { BoundedRetryPolicy } from '../support/durable-work/bounded-retry-policy.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { recordActivityWithAttention, type ActivitySupportProjection } from '../support/activity-log-support.js';
import { supportErrorCode } from '../support/error-code.js';
import type { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import type { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import type { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import type { CognitionMocReadModel } from '../support/read-models/cognition-moc-read-model.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import type { ReadModelStatusReader } from '../support/read-models/read-model-status.js';
import type { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import type { GlobalDiscoveryReadModel } from '../support/read-models/global-discovery-read-model.js';
import { buildRetrievalStack } from './retrieval-stack.js';
import { buildReadModelStack } from './read-model-stack.js';
import { buildFailureProjection } from './failure-projection.js';
import { buildConversationHistoryStack, type ConversationHistoryDiscovery } from './source-conversation-history-stack.js';
import { buildAgentAdapterStack } from './agent-adapter-stack.js';

/** Every database-bound object, rebuilt atomically when a restore swaps the file. */
export interface CoreStack {
  db: SqliteDatabase;
  installations: SqliteInstallationRepository;
  settings: SqliteSettingsRepository;
  sessions: SqliteWebSessionRepository;
  userControl: UserControl;
  dataLifecycle: DataLifecycle;
  sourceEvidence: SourceEvidence;
  sourceIngestion: SourceIngestion;
  sourceDeletionCommands: SourceDeletionCommandCoordinator;
  sourceDirectorySync: SourceDirectorySyncService;
  humanReadableExport: HumanReadableExportCoordinator;
  configurationCatalog: ConfigurationCatalog;
  modelProfiles: ModelProfileService;
  cognition: Cognition;
  cognitionQuality: CognitionQuality;
  context: Context;
  contextConfiguration: ContextConfiguration;
  cognitionConfiguration: CognitionConfiguration;
  /** Support lexical projection adapter (rebuildable FTS). */
  cognitionLexicalIndex: CognitionLexicalIndex;
  cognitionVectorGeneration: CognitionVectorGeneration;
  sourceLibraryReadModel: SourceLibraryReadModel;
  cognitionWorkshopReadModel: CognitionWorkshopReadModel;
  cognitionHiveReadModel: CognitionHiveReadModel;
  cognitionMocReadModel: CognitionMocReadModel;
  globalDiscoveryReadModel: GlobalDiscoveryReadModel;
  readModelStore: ReadModelStore;
  readModelStatus: ReadModelStatusReader;
  readModelMaintenance: ReadModelMaintenance;
  commandRouter: ApplicationCommandRouter;
  agentGateway: LocalAgentGateway;
  codexAdapter: CodexAgentAdapter;
  claudeCodeAdapter: ClaudeCodeAgentAdapter;
  openCodeAdapter: OpenCodeAgentAdapter;
  hermesAdapter: HermesAgentAdapter;
  clineAdapter: ClineAgentAdapter;
  openClawAdapter: OpenClawAgentAdapter;
  conversationHistoryDiscovery: ConversationHistoryDiscovery;
  agentRuntime: AgentRuntime;
  ownerWorkRegistry: OwnerWorkRegistry;
  durableWorkRunner: DurableWorkRunner;
  activityLog: ActivityLog;
  needsAttention: NeedsAttention;
  diagnosticsReadModel: DiagnosticsReadModel;
  /** Rebuilds Needs Attention from authoritative owner failures at boot/rebind. */
  synchronizeFailureProjection(): void;
  /** Stops readonly Context children before the owning SQLite file closes or swaps. */
  closeDatabaseReaders(): Promise<void>;
}

export interface CoreStackDeps {
  database: SqliteDatabase;
  installationId: string;
  requestedDataDir: string;
  databasePath: string;
  credentials: SecureCredentialStore;
  codexProbe?: CodexInstallationProbe | undefined;
  codexPluginProbe?: CodexPluginProbe | undefined;
  claudeCodeProbe?: ClaudeCodeInstallationProbe | undefined;
  claudeCodeHookProbe?: ClaudeCodeHookProbe | undefined;
  openCodeProbe?: OpenCodeInstallationProbe | undefined;
  openCodePluginProbe?: OpenCodePluginProbe | undefined;
  hermesProbe?: HermesInstallationProbe | undefined;
  hermesPluginProbe?: HermesPluginProbe | undefined;
  clineProbe?: ClineInstallationProbe | undefined;
  clinePluginProbe?: ClinePluginProbe | undefined;
  openClawProbe?: OpenClawInstallationProbe | undefined;
  openClawPluginProbe?: OpenClawPluginProbe | undefined;
  /** Additional isolated readers used by test compositions. */
  conversationHistoryReaders?: readonly ConversationHistoryReader[] | undefined;
  /** Isolated native-history source used only by test compositions. */
  codexHistorySource?: CodexHistorySource | undefined;
  claudeCodeHistorySource?: import('../adapters/claude-code/claude-code-conversation-history-reader.js').ClaudeCodeHistorySource | undefined;
  openCodeHistorySource?: import('../adapters/opencode/opencode-conversation-history-reader.js').OpenCodeHistorySource | undefined;
  hermesHistorySource?: import('../adapters/hermes/hermes-conversation-history-reader.js').HermesHistorySource | undefined;
  clineHistorySource?: import('../adapters/cline/cline-conversation-history-reader.js').ClineHistorySource | undefined;
  openClawHistorySource?: import('../adapters/openclaw/openclaw-conversation-history-reader.js').OpenClawHistorySource | undefined;
  /**
   * P2-02A test seam: an injected model transport (loopback HTTPS harness).
   * Production never sets this; the adapter then uses global fetch.
   */
  modelTransport?: ModelTransport | undefined;
}

export { recordActivityWithAttention } from '../support/activity-log-support.js';

/**
 * The one rebuild function for every DB-bound owner. First boot and
 * the atomic restore switch build their owner graph here through the same
 * lifecycle and owner-work registries; there is no second, hardcoded owner
 * path. Building never activates the
 * stack: beginCoreEpoch, catalog sync and runner start stay with the live
 * caller. Construction only repairs expired owner-work leases (restart
 * recovery recycles expired leases, nothing else). The Context worker pool is
 * warmed only after the complete owned stack has been constructed.
 */
export function buildCoreStack(deps: CoreStackDeps): CoreStack {
  const database = deps.database;
  const installations = new SqliteInstallationRepository(database);
  const settings = new SqliteSettingsRepository(database);
  const sessions = new SqliteWebSessionRepository(database, config.webSessionTtlMs.value);
  const modelProfileRepository = new SqliteModelProfileRepository(database);
  const readModelStore = new ReadModelStore(database);
  const agentCatalog = SUPPORTED_AGENT_CATALOG;
  const userControl = new UserControl(
    new SqliteUserControlRepository(database),
    modelProfileRepository,
    agentCatalog,
  );
  const dataLifecycle = new DataLifecycle(
    new SqliteDataLifecycleRepository(database, readModelStore),
  );
  const configurationStore = new SqliteConfigurationRepository(database);
  const sourceEvidenceRepository = new SqliteSourceEvidenceRepository(database, readModelStore);
  // P2-01B: office/pdf/html parsing runs only in the bounded worker pool;
  // original bytes are staged as bounded temp files inside the data dir.
  const officeParsePool = new OfficeParseWorkerPool({
    tempDir: join(deps.requestedDataDir, 'office-parse-staging'),
  });
  const sourceEvidence = new SourceEvidence(
    sourceEvidenceRepository,
    dataLifecycle,
    configurationStore,
    officeParsePool,
  );
  const sourceIngestion = new SourceIngestion(sourceEvidence, {
    transact: <T>(operation: () => T): T => database.transaction(operation),
    grantFileImportUse: ({ userId, operationId }) => dataLifecycle.grantUse({
      useKind: 'NEW_FILE_IMPORT',
      userId,
      scope: exactDataUseScope({ operation: operationId }),
    }),
    // Late-bound: Cognition is constructed below; the enqueue only ever runs
    // after the whole stack is built.
    enqueueDistillation: (input) => cognition.enqueueFileDistillation(input),
    readDistillationTerminalResult: (operationId) =>
      cognition.distillationTerminalResult(operationId),
  });
  const durableRetryPolicy = new BoundedRetryPolicy({
    maxAttempts: config.durableWorkMaxAttempts.value,
    baseDelayMs: config.durableWorkBaseDelayMs.value,
    jitterRatio: config.durableWorkJitterRatio.value,
  });
  const activityLog = new ActivityLog(database);
  const needsAttention = new NeedsAttention(database);
  const supportProjection: ActivitySupportProjection = {
    transact: <T>(operation: () => T): T => database.transaction(operation),
    activityLog,
    needsAttention,
  };

  const failureProjection = buildFailureProjection({
    dataLifecycle,
    sourceEvidence,
    sourceRepository: sourceEvidenceRepository,
    needsAttention,
  });
  const sourceExactQuoteIndex = new SourceExactQuoteIndexWork({
    repository: sourceEvidenceRepository.exactQuoteIndex,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        supportProjection,
        'BACKGROUND_WORK_FAILED',
        'source-exact-quote-index',
        failure.receiptId,
        `Exact quote indexing exhausted ${failure.attempts} attempts (${failure.errorCode})`,
      );
      failureProjection.exactQuote();
    },
  });
  const cognitionConfiguration = new CognitionConfiguration(configurationStore);
  const contextConfiguration = new ContextConfiguration(configurationStore);
  const distillationConfiguration = new DistillationConfiguration({
    configurationStore,
    activeModelBudgets: () => {
      const active = userControl
        .listCognitionModelProfiles()
        .find((profile) => profile.role === 'LLM' && profile.state === 'active');
      return active === undefined || active.limits.kind !== 'LLM'
        ? null
        : {
            inputBudgetTokens: active.limits.inputBudgetTokens,
            outputBudgetTokens: active.limits.outputBudgetTokens,
          };
    },
  });
  const configurationCatalog = new ConfigurationCatalog(
    sourceEvidence,
    cognitionConfiguration,
    distillationConfiguration,
    contextConfiguration,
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
  }): OpenAiCompatibleEmbeddingAdapter => new OpenAiCompatibleEmbeddingAdapter({
    ...input,
    ...(deps.modelTransport === undefined ? {} : { transport: deps.modelTransport }),
  });
  const rerankerAdapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: ModelDestinationPolicy;
  }): OpenAiCompatibleRerankerAdapter => new OpenAiCompatibleRerankerAdapter({
    ...input,
    ...(deps.modelTransport === undefined ? {} : { transport: deps.modelTransport }),
  });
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
      readCredential: (credentialRef) =>
        deps.credentials.read(modelProfileCredentialService('LLM'), credentialRef),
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
  // Directory scans require an exact binding grant; MISSING drains via deletion.
  const sourceDirectorySync = new SourceDirectorySyncService({
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle,
    sourceEvidence,
  });
  sourceEvidence.directorySync.attach({
    eligibility: {
      check: (input) => {
        const eligibility = dataLifecycle.checkEligibility({
          useKind: 'DIRECTORY_SYNC',
          userId: input.userId,
          scope: exactDataUseScope({ binding: input.bindingId }),
        });
        return { eligible: eligibility.eligible, generation: eligibility.generation };
      },
    },
    deletion: {
      deleteMissingSource: (input) => {
        sourceDeletionCommands.request(input);
      },
    },
    fileRead: { read: (input) => readDirectoryFileAtCut(input) },
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
  });
  const history = buildConversationHistoryStack({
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
  const commandRouter = new ApplicationCommandRouter({
    cognition,
    interactiveBudgetMs: config.cognitionCommandInteractiveBudgetMs.value,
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
  const evidenceAnswer = new EvidenceAnswerStage({
    repository: new SqliteEvidenceQaQualificationRepository(database),
    profiles: () => userControl.listCognitionModelProfiles(),
    userId: () => userControl.getState().userId,
    dataLifecycle,
    credentials: deps.credentials,
    credentialService: modelProfileCredentialService('LLM'),
    adapterFactory: (input) => new OpenAiCompatibleEvidenceAnswerAdapter({
      ...input,
      ...(deps.modelTransport === undefined ? {} : { transport: deps.modelTransport }),
    }),
    vectorBinding: () => {
      try {
        const admission = cognitionVectorGeneration.queryAdmission();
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
    nowMs: () => Date.now(),
    deadlineNowMs: () => performance.now(),
  });
  const context = new Context({
    repository: new SqliteContextRepository(database),
    selector: retrieval.selector,
    evidencePackager: contextEvidencePackager,
    evidenceAnswer,
    outputBudgetChars: () => configurationCatalog.effectiveContextOutputBudgetChars(),
    maxItems: () => configurationCatalog.effectiveContextMaxItems(),
    retentionDays: () => configurationCatalog.effectiveContextPackReceiptRetentionDays(),
    nowMs: () => Date.now(),
    deadlineNowMs: () => performance.now(),
  });
  // Context maintenance never writes from the delivery prepare path.
  context.purgeExpired();
  const agentRuntime = new AgentRuntime(
    new SqliteAgentRuntimeRepository(database),
    context,
    () => configurationCatalog.effectiveContextHardTimeoutMs(),
  );
  const agentSessions = new InMemoryAgentSessionStore();
  const { codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter } = buildAgentAdapterStack({
    database,
    requestedDataDir: deps.requestedDataDir,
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
  const agentGateway = new LocalAgentGateway({
    userControl,
    providers: new AgentProviderRegistry([codexAdapter, claudeCodeAdapter, openCodeAdapter, hermesAdapter, clineAdapter, openClawAdapter], agentCatalog),
    sessions: agentSessions,
    sourceEvidence,
    dataLifecycle,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    countOpenConnectorGaps: (objectKeys) =>
      needsAttention.countOpen('CONNECTOR_GAP', objectKeys),
    agentRuntime,
    database,
    // Stop/prompt commits wake automatic coverage work, and an explicit
    // cognition imperative in a captured user prompt enters the one
    // Cognition.submit (HOOK channel) — idempotent per captured event.
    conversationCommitHook: (input) => {
      cognition.noteStreamEventCommitted(input);
      if (input.promptText !== null) {
        const intent = detectExplicitCognitionIntent(input.promptText);
        if (intent !== null) {
          cognition.submit({
            kind: intent.kind,
            channel: 'HOOK',
            commandText: input.promptText.slice(0, COGNITION_COMMAND_TEXT_MAX_CHARS),
            callerIdempotencyKey: `hook-intent ${input.eventIdentityKey}`,
            agentRegistrationId: input.agentRegistrationId,
            targetHint: null,
          });
        }
      }
    },
  });
  // Spaces read projections; detail routes re-read canonical owners.
  const readModels = buildReadModelStack({
    database,
    store: readModelStore,
    selector: retrieval.selector,
    evidencePackager: contextEvidencePackager,
    evidenceAnswer,
    userId: () => userControl.getState().userId,
    ownerGenerations: () => dataLifecycle.ownerGenerations(),
    needsAttention,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
  });

  // Default deletion has one business cleanup owner: SourceEvidence removes
  // content while preserving Source/Revision/Span identity. Cognition is not
  // a participant; provenance health is calculated from Source readability.
  dataLifecycle.attachSourceDeletion({
    participants: [context, sourceEvidence],
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        supportProjection,
        'SOURCE_DELETION_FAILED',
        'deletion-operation',
        failure.operationId,
        `${failure.participantName} exhausted bounded retries (${failure.errorCode})`,
      );
    },
    onFailureStateChange: failureProjection.deletion,
  });

  // Restart recovery recycles only expired owner-work leases.
  sourceEvidence.connectorCapture.recoverExpired(Date.now());
  sourceEvidence.directorySync.recoverExpiredClaims(Date.now());
  sourceEvidence.conversationHistory.recoverExpiredClaims(Date.now());
  sourceExactQuoteIndex.recoverExpiredClaims(Date.now());
  dataLifecycle.recoverExpiredClaims(Date.now());
  cognition.recoverExpiredClaims(Date.now());
  cognitionQuality.recoverExpiredClaims(Date.now());
  lexicalIndex.recoverExpiredClaims(Date.now());
  readModels.maintenance.recoverExpiredClaims(Date.now());
  modelCredentialCleanup.recoverExpiredClaims(Date.now());
  cognitionVectorGeneration.recoverExpiredClaims(Date.now());
  // Failed projections rebuild from owner truth before candidate reads reopen.
  lexicalIndex.rebuildIfFailed(Date.now());
  sourceExactQuoteIndex.rebuildIfFailed(Date.now());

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
  const ownerWorkRegistry = new OwnerWorkRegistry();
  ownerWorkRegistry.register(captureWork);
  ownerWorkRegistry.register(sourceEvidence.directorySync);
  ownerWorkRegistry.register(sourceEvidence.conversationHistory);
  ownerWorkRegistry.register(sourceExactQuoteIndex);
  ownerWorkRegistry.register(cognition);
  ownerWorkRegistry.register(cognitionQuality);
  ownerWorkRegistry.register(cognitionVectorGeneration);
  ownerWorkRegistry.register(dataLifecycle);
  ownerWorkRegistry.register(lexicalIndex);
  ownerWorkRegistry.register(readModels.maintenance);
  ownerWorkRegistry.register(modelCredentialCleanup);
  const durableWorkRunner = new DurableWorkRunner({
    registry: ownerWorkRegistry,
    lanes: {
      CAPTURE: { claimLimit: 100, concurrency: 1 },
      // Cognition model concurrency is a real configured value; the runner
      // independently enforces the supported bound.
      MODEL: { claimLimit: 1, concurrency: configurationCatalog.effectiveModelConcurrency() },
      MAINTENANCE: { claimLimit: 16, concurrency: 1 },
    },
    onUnexpectedFailure: (lane, errorCode) => {
      const objectKey = `owner-work-${lane.toLowerCase()}`;
      try {
        needsAttention.open(
          'BACKGROUND_WORK_FAILED',
          objectKey,
          `${lane} owner-work lane failed with ${errorCode}`,
        );
      } catch (error) {
        process.stderr.write(
          `[sapilume] background failure attention write failed (${supportErrorCode(error)})\n`,
        );
      }
      recordActivityWithAttention(
        supportProjection,
        'BACKGROUND_WORK_FAILED',
        objectKey,
        deps.installationId,
        `${lane} owner-work lane failed with ${errorCode}`,
      );
    },
  });
  const diagnosticsReadModel = new DiagnosticsReadModel(database, activityLog, readModels.status);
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
    synchronizeFailureProjection: failureProjection.synchronize,
    closeDatabaseReaders: () => Promise.all([context.close(), officeParsePool.close()]).then(() => undefined),
  };
  try {
    retrieval.worker.start();
    return stack;
  } catch (error) {
    retrieval.worker.shutdown();
    officeParsePool.shutdown();
    throw error;
  }
}
