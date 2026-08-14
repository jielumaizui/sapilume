import {
  agentBindingCredentialAccount,
  LLM_PROFILE_CREDENTIAL_SERVICE,
  llmProfileCredentialAccount,
} from '@sapilume/contracts/credential-account';
import { join } from 'node:path';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import {
  SqliteInstallationRepository,
  SqliteSettingsRepository,
} from '../adapters/sqlite/installation-repository.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { CognitionOrganizationStore } from '../adapters/sqlite/cognition-organization-store.js';
import { CognitionWorkshopStore } from '../adapters/sqlite/cognition-workshop-store.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import { ContextWorkerPool } from '../modules/context/context-worker-pool.js';
import { OfficeParseWorkerPool } from '../modules/source-evidence/office-worker-pool.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { config } from '../config.js';
import {
  LocalAgentGateway,
  type CodexInstallationProbe,
  type CodexPluginProbe,
} from '../gateway/local-agent-gateway/local-agent-gateway.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import { SourceConnectorCaptureWork } from '../modules/source-evidence/source-connector-capture-work.js';
import { SourceExactQuoteIndexWork } from '../modules/source-evidence/source-exact-quote-index-work.js';
import { InMemoryAgentSessionStore } from '../gateway/local-agent-gateway/agent-session-store.js';
import { MacosCodexPluginProbe } from '../platform/macos-codex-plugin-probe.js';
import { MacosCodexProbe } from '../platform/macos-codex-probe.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import { Context } from '../modules/context/context.js';
import { ContextConfiguration } from '../modules/context/context-configuration.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { CognitionModelConfiguration } from '../modules/cognition/cognition-model-port.js';
import { Cognition } from '../modules/cognition/cognition.js';
import { CognitionConfiguration } from '../modules/cognition/cognition-configuration.js';
import type { CognitionModelResolution } from '../modules/cognition/cognition-persistence-contract.js';
import {
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  COGNITION_EVIDENCE_WAIT_MAX_MS,
  type CognitionLexicalProjectionPort,
} from '../modules/cognition/cognition-contract.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import { detectExplicitCognitionIntent } from '../application/explicit-intent.js';
import { OpenAiCompatibleCognitionModelAdapter } from '../adapters/cognition-model/openai-compatible-adapter.js';
import { ApplicationCommandRouter } from '../application/application-command-router.js';
import { SourceIngestion } from '../application/source-ingestion.js';
import { SourceDeletionCommandCoordinator } from '../application/source-deletion-command.js';
import { SourceDirectorySyncService } from '../application/source-directory-sync.js';
import { HumanReadableExportCoordinator } from './export-composer.js';
import { ConfigurationCatalog } from '../application/configuration-catalog.js';
import { ModelProfileService } from '../application/model-profiles.js';
import { ModelCredentialCleanup } from '../application/model-credential-cleanup.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { ActivityLog } from '../support/activity-log.js';
import { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { BoundedRetryPolicy } from '../support/durable-work/bounded-retry-policy.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { NeedsAttention } from '../support/needs-attention.js';
import {
  recordActivityWithAttention,
  type ActivitySupportProjection,
} from '../support/activity-log-support.js';
import { supportErrorCode } from '../support/error-code.js';
import { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { ReadModelStatusReader } from '../support/read-models/read-model-status.js';
import { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import { GlobalDiscoveryReadModel } from '../support/read-models/global-discovery-read-model.js';
import { GardenSummaryReadModel } from '../support/read-models/garden-summary-read-model.js';
import { defaultCodexBridgeMainPath } from './paths.js';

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
  context: Context;
  contextConfiguration: ContextConfiguration;
  cognitionConfiguration: CognitionConfiguration;
  /** F1-06: the Support lexical projection adapter (rebuildable FTS). */
  cognitionLexicalIndex: CognitionLexicalIndex;
  sourceLibraryReadModel: SourceLibraryReadModel;
  cognitionWorkshopReadModel: CognitionWorkshopReadModel;
  cognitionHiveReadModel: CognitionHiveReadModel;
  globalDiscoveryReadModel: GlobalDiscoveryReadModel;
  readModelStore: ReadModelStore;
  readModelStatus: ReadModelStatusReader;
  readModelMaintenance: ReadModelMaintenance;
  commandRouter: ApplicationCommandRouter;
  agentGateway: LocalAgentGateway;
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
  /** Null only for staging reconciliation, where failure projection never runs. */
  installationId: string | null;
  requestedDataDir: string;
  databasePath: string;
  credentials: SecureCredentialStore;
  codexProbe?: CodexInstallationProbe | undefined;
  codexPluginProbe?: CodexPluginProbe | undefined;
  /**
   * ConversationHistoryReader instances the composition knows (P2-01D). The
   * default is zero readers: the first production reader ships with its Agent
   * adapter; in-process harnesses inject a synthetic reader here.
   */
  conversationHistoryReaders?: readonly ConversationHistoryReader[] | undefined;
}

export { recordActivityWithAttention } from '../support/activity-log-support.js';

/**
 * The one rebuild function for every DB-bound owner (F1-03). First boot,
 * the atomic restore switch and staging reconciliation all build their
 * owner graph here through the same lifecycle and owner-work registries;
 * there is no second, hardcoded owner path. Building never activates the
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
  const userControl = new UserControl(
    new SqliteUserControlRepository(database),
    modelProfileRepository,
  );
  // S-5 (F1-04): the model-processing eligibility check now has its real
  // consumer; a grant's providerId is the exact profile identity and resolves
  // to the stored credential fingerprint.
  const dataLifecycle = new DataLifecycle(
    new SqliteDataLifecycleRepository(database, readModelStore),
    (providerId) =>
      userControl
        .listCognitionModelProfiles()
        .find((profile) => profile.profileId === providerId)?.credentialFingerprint ?? null,
  );
  const configurationStore = new SqliteConfigurationRepository(database);
  const readModelStatus = new ReadModelStatusReader(
    readModelStore,
    () => dataLifecycle.ownerGenerations(),
  );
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

  const synchronizeDeletionFailureProjection = (): void => {
    const failures = dataLifecycle.failedDeletionOperations();
    const latest = failures.at(-1);
    needsAttention.synchronize(
      'SOURCE_DELETION_FAILED',
      'source-deletion',
      latest === undefined
        ? null
        : `${failures.length} source deletion(s) failed; latest owner ${latest.participantName} exhausted ${latest.attempts} attempts (${latest.errorCode})`,
    );
  };
  const synchronizeConnectorFailureProjection = (): void => {
    const summary = sourceEvidence.connectorCapture.failureSummary();
    needsAttention.synchronize(
      'CONNECTOR_EVENT_FAILED',
      'codex',
      summary === null
        ? null
        : `${summary.count} accepted event(s) failed; latest ${summary.latestEventKind} exhausted ${summary.latestAttempts} attempts (${summary.latestErrorCode})`,
    );
  };
  const synchronizeExactQuoteFailureProjection = (): void => {
    needsAttention.synchronize(
      'BACKGROUND_WORK_FAILED',
      'source-exact-quote-index',
      sourceEvidenceRepository.exactQuoteIndex.readiness() === 'FAILED'
        ? 'Source exact quote indexing has terminally failed and exact targeting is unavailable'
        : null,
    );
  };
  const synchronizeHistoryImportFailureProjection = (): void => {
    const failures = sourceEvidence.conversationHistory.failedHistoryImportOperations();
    const latest = failures.at(-1);
    needsAttention.synchronize(
      'BACKGROUND_WORK_FAILED',
      'source-conversation-history',
      latest === undefined
        ? null
        : `${failures.length} history import(s) failed; latest exhausted ${latest.attemptCount} attempts (${latest.lastErrorCode ?? 'unknown'})`,
    );
  };
  const safelySynchronizeFailureProjection = (
    owner: string,
    synchronize: () => void,
  ): void => {
    try {
      synchronize();
    } catch (error) {
      process.stderr.write(
        `[sapilume] ${owner} failure projection failed (${supportErrorCode(error)})\n`,
      );
    }
  };
  const synchronizeFailureProjection = (): void => {
    synchronizeDeletionFailureProjection();
    synchronizeConnectorFailureProjection();
    synchronizeExactQuoteFailureProjection();
    synchronizeHistoryImportFailureProjection();
  };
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
      safelySynchronizeFailureProjection(
        'source exact quote',
        synchronizeExactQuoteFailureProjection,
      );
    },
  });
  const cognitionModelConfiguration = new CognitionModelConfiguration(configurationStore);
  const cognitionConfiguration = new CognitionConfiguration(configurationStore);
  const contextConfiguration = new ContextConfiguration(configurationStore);
  // F1-06: the distillation budgets resolve against the active profile's
  // declared context window; without an active profile AUTO has no number.
  const distillationConfiguration = new DistillationConfiguration({
    configurationStore,
    activeModelBudgets: () => {
      const active = userControl
        .listCognitionModelProfiles()
        .find((profile) => profile.state === 'active');
      return active === undefined
        ? null
        : {
            inputBudgetTokens: active.inputBudgetTokens,
            outputBudgetTokens: active.outputBudgetTokens,
          };
    },
  });
  const configurationCatalog = new ConfigurationCatalog(
    sourceEvidence,
    cognitionModelConfiguration,
    cognitionConfiguration,
    distillationConfiguration,
    contextConfiguration,
  );
  // F1-05 (plan §9.5): the shared attempt budget and the structured repair
  // bound are real configuration values consumed per adapter construction.
  const adapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
  }): OpenAiCompatibleCognitionModelAdapter =>
    new OpenAiCompatibleCognitionModelAdapter({
      ...input,
      totalAttempts: configurationCatalog.effectiveModelTotalAttempts(),
      maxStructuredRepairs: configurationCatalog.effectiveModelStructuredRepairs(),
    });
  const modelProfiles = new ModelProfileService({
    userControl,
    dataLifecycle,
    credentials: deps.credentials,
    credentialService: LLM_PROFILE_CREDENTIAL_SERVICE,
    credentialAccountFor: llmProfileCredentialAccount,
    modelTimeoutMs: () => configurationCatalog.effectiveModelTimeoutMs(),
    distillationReserves: () => configurationCatalog.effectiveDistillationReserves(),
    adapterFactory,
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
  // F1-06: the Support lexical projection (rebuildable FTS, never a second
  // Cognition truth). The Cognition owner is its projection source; the
  // closure is only evaluated after both exist.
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
  // The MODEL lane owner: cg_operations is its only durable truth. The model
  // resolver reads the active profile and its Keychain-held secret per
  // interpretation round; no profile means MODEL_SETUP_REQUIRED downstream.
  const cognitionRepository = new SqliteCognitionRepository(database, readModelStore);
  const cognition: Cognition = new Cognition({
    repository: cognitionRepository,
    organizationRepository: new CognitionOrganizationStore(database, readModelStore),
    workshopRepository: new CognitionWorkshopStore(database, cognitionRepository),
    sourceEvidence,
    dataLifecycle,
    modelResolver: async (): Promise<CognitionModelResolution | null> => {
      const active = userControl
        .listCognitionModelProfiles()
        .find((profile) => profile.state === 'active');
      if (active === undefined) {
        return null;
      }
      const credentialSecret =
        active.credentialRef === null
          ? null
          : await deps.credentials.read(LLM_PROFILE_CREDENTIAL_SERVICE, active.credentialRef);
      if (active.credentialRef !== null && credentialSecret === null) {
        return null;
      }
      return {
        adapter: adapterFactory({
          endpointUrl: active.endpointUrl,
          modelId: active.modelId,
          credentialSecret,
          inputBudgetTokens: active.inputBudgetTokens,
          outputBudgetTokens: active.outputBudgetTokens,
        }),
        profileId: active.profileId,
        profileGeneration: active.generation,
        processingLocation: active.processingLocation,
      };
    },
    configuration: cognitionConfiguration,
    distillation: distillationConfiguration,
    relationCandidates: lexicalIndex,
    lexicalReceipts: lexicalStore,
    userId: () => userControl.getState().userId,
    modelTimeoutMs: () => configurationCatalog.effectiveModelTimeoutMs(),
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
  const sourceDeletionCommands = new SourceDeletionCommandCoordinator({
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle,
    cognition,
    sourceEvidence,
    activitySupport: supportProjection,
  });
  // P2-01E Part 1: the human-readable export freezes its cross-owner cut in
  // the DataLifecycle-owned preview table, then stages, independently
  // reopens and atomically publishes through this one coordinator. The
  // staging-reconciliation stack never serves an export, so its placeholder
  // installation identity can never reach a published manifest.
  const humanReadableExport = new HumanReadableExportCoordinator({
    dataDir: deps.requestedDataDir,
    installationId: deps.installationId ?? 'staging-reconciliation',
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle,
    cognition,
    sourceEvidence,
    activitySupport: supportProjection,
  });
  // P2-01C: directory scans run as MAINTENANCE owner-local work. Eligibility
  // is the exact-binding DIRECTORY_SYNC grant; MISSING entries drain through
  // the existing Source deletion chain.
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
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
  });
  // P2-01D Part 1: history import is MAINTENANCE owner-local work authorized
  // by an operation+agent double-EXACT NEW_CONVERSATION_CAPTURE grant. No
  // production ConversationHistoryReader exists yet (the first real reader
  // ships with its Agent adapter); composition-injected readers (today: only
  // in-process harnesses) resolve by readerId@readerVersion.
  const conversationHistoryReaders = new Map(
    (deps.conversationHistoryReaders ?? []).map((reader) => [
      `${reader.readerId}@${reader.readerVersion}`,
      reader,
    ] as const),
  );
  sourceEvidence.conversationHistory.attach({
    readerFor: (readerId, readerVersion) =>
      conversationHistoryReaders.get(`${readerId}@${readerVersion}`) ?? null,
    grantHistoryImportUse: ({ userId, operationId, agentRegistrationId }) => {
      const grant = dataLifecycle.grantUse({
        useKind: 'NEW_CONVERSATION_CAPTURE',
        userId,
        scope: exactDataUseScope({ operation: operationId, agent: agentRegistrationId }),
      });
      return { permissionId: grant.permissionId, generation: grant.generation };
    },
    eligibility: {
      check: ({ userId, permissionId }) => {
        const grant = dataLifecycle.dataUseGrant(permissionId);
        return {
          granted: grant !== null && grant.userId === userId && grant.state === 'granted',
          generation: grant?.generation ?? null,
        };
      },
    },
    drain: (input) => agentGateway.drainClaimedInboxEvent(input),
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    previewTtlMs: 10 * 60 * 1000,
    importDeadlineMs: 5 * 60 * 1000,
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
      safelySynchronizeFailureProjection(
        'conversation history',
        synchronizeHistoryImportFailureProjection,
      );
    },
  });
  const commandRouter = new ApplicationCommandRouter({
    cognition,
    interactiveBudgetMs: config.cognitionCommandInteractiveBudgetMs.value,
  });
  const contextWorkerPool = new ContextWorkerPool({ databasePath: deps.databasePath });
  const context = new Context({
    repository: new SqliteContextRepository(database),
    selector: contextWorkerPool,
    cognition,
    outputBudgetChars: () => configurationCatalog.effectiveContextOutputBudgetChars(),
    maxItems: () => configurationCatalog.effectiveContextMaxItems(),
    retentionDays: () => configurationCatalog.effectiveContextPackReceiptRetentionDays(),
    nowMs: () => Date.now(),
    deadlineNowMs: () => performance.now(),
  });
  // Context-owned maintenance is explicit, never an incidental write in a
  // delivery prepare path. The same stack rebuild path runs after restore.
  context.purgeExpired();
  const agentRuntime = new AgentRuntime(
    new SqliteAgentRuntimeRepository(database),
    context,
    () => configurationCatalog.effectiveContextHardTimeoutMs(),
  );
  const agentGateway = new LocalAgentGateway({
    userControl,
    probes: {
      codex: {
        installation:
          deps.codexProbe ?? new MacosCodexProbe(config.codexProbeTimeoutMs.value),
        plugin:
          deps.codexPluginProbe ??
          new MacosCodexPluginProbe(undefined, {
            nodePath: process.execPath,
            bridgeMainPath: defaultCodexBridgeMainPath,
          }),
      },
    },
    sessions: new InMemoryAgentSessionStore(),
    credentials: deps.credentials,
    bindingCredentialAccount: (agentType) =>
      agentBindingCredentialAccount(deps.requestedDataDir, agentType),
    sourceEvidence,
    dataLifecycle,
    limits: {
      inboxMaxPendingEvents: config.inboxMaxPendingEvents.value,
      inboxMaxPendingPayloadBytes: config.inboxMaxPendingPayloadBytes.value,
    },
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
    agentRuntime,
    database,
    // F1-06: Stop/prompt commits wake the automatic coverage work, and an
    // explicit cognition imperative in a captured user prompt enters the one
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

  // F1-09: the three Control Center spaces read only these rebuildable Support
  // projections. Detail routes still ask SourceEvidence/Cognition owners again.
  const sourceLibraryReadModel = new SourceLibraryReadModel(database);
  const cognitionWorkshopReadModel = new CognitionWorkshopReadModel(database);
  const cognitionHiveReadModel = new CognitionHiveReadModel(database);
  const gardenSummaryReadModel = new GardenSummaryReadModel(database);
  const globalDiscoveryReadModel = new GlobalDiscoveryReadModel(database, gardenSummaryReadModel);
  const readModelMaintenance = new ReadModelMaintenance({
    store: readModelStore,
    sources: sourceLibraryReadModel,
    workshop: cognitionWorkshopReadModel,
    hive: cognitionHiveReadModel,
    garden: gardenSummaryReadModel,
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
    onFailureStateChange: () => safelySynchronizeFailureProjection(
      'source deletion',
      synchronizeDeletionFailureProjection,
    ),
  });

  // Restart recovery recycles only expired owner-work leases; nothing else
  // reconstructs scheduling state at boot or after a restore switch.
  sourceEvidence.connectorCapture.recoverExpired(Date.now());
  sourceEvidence.directorySync.recoverExpiredClaims(Date.now());
  sourceEvidence.conversationHistory.recoverExpiredClaims(Date.now());
  sourceExactQuoteIndex.recoverExpiredClaims(Date.now());
  dataLifecycle.recoverExpiredClaims(Date.now());
  cognition.recoverExpiredClaims(Date.now());
  lexicalIndex.recoverExpiredClaims(Date.now());
  readModelMaintenance.recoverExpiredClaims(Date.now());
  modelCredentialCleanup.recoverExpiredClaims(Date.now());
  // A terminally failed projection receipt fails every candidate read closed;
  // boot self-heals by rebuilding the index from the owner truth.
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
      safelySynchronizeFailureProjection(
        'connector inbox',
        synchronizeConnectorFailureProjection,
      );
    },
    onTerminalPurge: () => safelySynchronizeFailureProjection(
      'connector inbox',
      synchronizeConnectorFailureProjection,
    ),
  });
  const ownerWorkRegistry = new OwnerWorkRegistry();
  ownerWorkRegistry.register(captureWork);
  ownerWorkRegistry.register(sourceEvidence.directorySync);
  ownerWorkRegistry.register(sourceEvidence.conversationHistory);
  ownerWorkRegistry.register(sourceExactQuoteIndex);
  ownerWorkRegistry.register(cognition);
  ownerWorkRegistry.register(dataLifecycle);
  ownerWorkRegistry.register(lexicalIndex);
  ownerWorkRegistry.register(readModelMaintenance);
  ownerWorkRegistry.register(modelCredentialCleanup);
  const durableWorkRunner = new DurableWorkRunner({
    registry: ownerWorkRegistry,
    lanes: {
      CAPTURE: { claimLimit: 100, concurrency: 1 },
      // F1-05 (plan §9.5): cognition.model.concurrency is a real value (F1
      // allows exactly 1); the runner independently refuses anything else.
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
        deps.installationId ?? objectKey,
        `${lane} owner-work lane failed with ${errorCode}`,
      );
    },
  });

  const diagnosticsReadModel = new DiagnosticsReadModel(database, activityLog, readModelStatus);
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
    agentRuntime,
    cognition,
    context,
    contextConfiguration,
    cognitionConfiguration,
    cognitionLexicalIndex: lexicalIndex,
    sourceLibraryReadModel,
    cognitionWorkshopReadModel,
    cognitionHiveReadModel,
    globalDiscoveryReadModel,
    readModelStore,
    readModelStatus,
    readModelMaintenance,
    commandRouter,
    ownerWorkRegistry,
    durableWorkRunner,
    activityLog,
    needsAttention,
    diagnosticsReadModel,
    synchronizeFailureProjection,
    closeDatabaseReaders: () =>
      Promise.all([context.close(), officeParsePool.close()]).then(() => undefined),
  };
  try {
    contextWorkerPool.start();
    return stack;
  } catch (error) {
    contextWorkerPool.shutdown();
    officeParsePool.shutdown();
    throw error;
  }
}
