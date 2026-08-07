import {
  agentBindingCredentialAccount,
  LLM_PROFILE_CREDENTIAL_SERVICE,
  llmProfileCredentialAccount,
} from '@sapilume/contracts/credential-account';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import { SqliteAgentSessionRepository } from '../adapters/sqlite/agent-session-repository.js';
import { SqliteConnectorInboxRepository } from '../adapters/sqlite/connector-inbox-repository.js';
import { SqliteConnectorTurnRepository } from '../adapters/sqlite/connector-turn-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import {
  SqliteInstallationRepository,
  SqliteSettingsRepository,
} from '../adapters/sqlite/installation-repository.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { config } from '../config.js';
import {
  LocalAgentGateway,
  type CodexInstallationProbe,
  type CodexPluginProbe,
} from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { ConnectorCaptureLifecycle } from '../gateway/local-agent-gateway/connector-capture-lifecycle.js';
import { ConnectorCaptureWork } from '../gateway/local-agent-gateway/connector-capture-work.js';
import { MacosCodexPluginProbe } from '../platform/macos-codex-plugin-probe.js';
import { MacosCodexProbe } from '../platform/macos-codex-probe.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import { Context } from '../modules/context/context.js';
import { ContextConfiguration } from '../modules/context/context-configuration.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { CognitionModelConfiguration } from '../modules/cognition/cognition-model-port.js';
import {
  Cognition,
  CognitionConfiguration,
  CognitionSourceChangeSuspender,
  type CognitionModelResolution,
} from '../modules/cognition/cognition.js';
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
import { ConfigurationCatalog } from '../application/configuration-catalog.js';
import { ModelProfileService } from '../application/model-profiles.js';
import { ConnectorTurns } from '../modules/connector-turn/connector-turn.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { ActivityLog } from '../support/activity-log.js';
import { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { BoundedRetryPolicy } from '../support/durable-work/bounded-retry-policy.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import { LifecycleParticipantRegistry } from './lifecycle-participant-registry.js';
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
  readModelStore: ReadModelStore;
  readModelMaintenance: ReadModelMaintenance;
  commandRouter: ApplicationCommandRouter;
  connectorInbox: SqliteConnectorInboxRepository;
  connectorTurns: ConnectorTurns;
  agentGateway: LocalAgentGateway;
  agentRuntime: AgentRuntime;
  lifecycleRegistry: LifecycleParticipantRegistry;
  ownerWorkRegistry: OwnerWorkRegistry;
  durableWorkRunner: DurableWorkRunner;
  activityLog: ActivityLog;
  needsAttention: NeedsAttention;
  diagnosticsReadModel: DiagnosticsReadModel;
  /** Needs-Attention projection of owner terminal failures (boot and per pass). */
  synchronizeFailureProjection(): void;
}

export interface CoreStackDeps {
  database: SqliteDatabase;
  /** Null only for staging reconciliation, where failure projection never runs. */
  installationId: string | null;
  requestedDataDir: string;
  credentials: SecureCredentialStore;
  codexProbe?: CodexInstallationProbe | undefined;
  codexPluginProbe?: CodexPluginProbe | undefined;
}

type ActivitySupportWarning = 'ACTIVITY_LOG_WRITE_FAILED';

interface ActivitySupportResult {
  warning: ActivitySupportWarning | null;
  /** Present only when neither the activity log nor Needs Attention could persist diagnostics. */
  reportingFailure: AggregateError | null;
}

interface ActivitySupportProjection {
  db: SqliteDatabase;
  activityLog: ActivityLog;
  needsAttention: NeedsAttention;
}

function supportErrorCode(error: unknown): string {
  const candidate = error instanceof Error ? error.name : 'UnknownError';
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(candidate) ? candidate : 'UnknownError';
}

/**
 * Activity Log is a support projection, not the authority for the operation.
 * Filesystem side effects such as a completed backup cannot share a SQLite
 * transaction with it, so a failed projection is surfaced explicitly and
 * persisted in Needs Attention whenever that support table remains writable.
 */
export function recordActivityWithAttention(
  stack: ActivitySupportProjection,
  kind: string,
  objectType: string,
  objectId: string,
  summary: string,
): ActivitySupportResult {
  try {
    stack.db.transaction(() => {
      stack.activityLog.record(kind, objectType, objectId, summary);
      stack.needsAttention.resolveFor('ACTIVITY_LOG_WRITE_FAILED', kind);
    });
    return { warning: null, reportingFailure: null };
  } catch (activityError) {
    try {
      stack.needsAttention.open(
        'ACTIVITY_LOG_WRITE_FAILED',
        kind,
        `${kind} support record failed with ${supportErrorCode(activityError)}`,
      );
      return { warning: 'ACTIVITY_LOG_WRITE_FAILED', reportingFailure: null };
    } catch (attentionError) {
      const reportingFailure = new AggregateError(
        [activityError, attentionError],
        `${kind} activity log and Needs Attention writes both failed`,
      );
      process.stderr.write(`[sapilume] ${reportingFailure.message}\n`);
      return { warning: 'ACTIVITY_LOG_WRITE_FAILED', reportingFailure };
    }
  }
}

/**
 * The one rebuild function for every DB-bound owner (F1-03). First boot,
 * the atomic restore switch and staging reconciliation all build their
 * owner graph here through the same lifecycle and owner-work registries;
 * there is no second, hardcoded owner path. Building never activates the
 * stack: beginCoreEpoch, catalog sync and runner start stay with the live
 * caller. Construction only repairs expired owner-work leases (restart
 * recovery recycles expired leases, nothing else).
 */
export function buildCoreStack(deps: CoreStackDeps): CoreStack {
  const database = deps.database;
  const installations = new SqliteInstallationRepository(database);
  const settings = new SqliteSettingsRepository(database);
  const sessions = new SqliteWebSessionRepository(database, config.webSessionTtlMs.value);
  const userControl = new UserControl(
    new SqliteUserControlRepository(database),
    new SqliteModelProfileRepository(database),
  );
  // S-5 (F1-04): the model-processing eligibility check now has its real
  // consumer; a grant's providerId is the exact profile identity and resolves
  // to the stored credential fingerprint.
  const dataLifecycle = new DataLifecycle(
    new SqliteDataLifecycleRepository(database),
    (providerId) =>
      userControl
        .listCognitionModelProfiles()
        .find((profile) => profile.profileId === providerId)?.credentialFingerprint ?? null,
  );
  const configurationStore = new SqliteConfigurationRepository(database);
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(database),
    dataLifecycle,
    configurationStore,
  );
  const sourceIngestion = new SourceIngestion(sourceEvidence, {
    dataLifecycle,
    transact: <T>(operation: () => T): T => database.transaction(operation),
    // Late-bound: Cognition is constructed below; the enqueue only ever runs
    // after the whole stack is built.
    enqueueDistillation: (input) => cognition.enqueueFileDistillation(input),
  });
  const durableRetryPolicy = new BoundedRetryPolicy({
    maxAttempts: config.durableWorkMaxAttempts.value,
    baseDelayMs: config.durableWorkBaseDelayMs.value,
    jitterRatio: config.durableWorkJitterRatio.value,
  });
  const activityLog = new ActivityLog(database);
  const needsAttention = new NeedsAttention(database);
  const supportProjection = { db: database, activityLog, needsAttention };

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
        String(failure.receiptSeq),
        `lexical projection receipt exhausted bounded retries (${failure.errorCode})`,
      );
    },
  });
  // The MODEL lane owner: cg_operations is its only durable truth. The model
  // resolver reads the active profile and its Keychain-held secret per
  // interpretation round; no profile means MODEL_SETUP_REQUIRED downstream.
  const cognition: Cognition = new Cognition({
    repository: new SqliteCognitionRepository(database),
    sourceEvidence,
    dataLifecycle,
    scopeAuthorization: userControl,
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
  const commandRouter = new ApplicationCommandRouter({
    cognition,
    userControl,
    interactiveBudgetMs: config.cognitionCommandInteractiveBudgetMs.value,
  });
  const connectorInbox = new SqliteConnectorInboxRepository(database);
  const connectorTurns = new ConnectorTurns(new SqliteConnectorTurnRepository(database));
  const context = new Context({
    repository: new SqliteContextRepository(database),
    lexicalCandidates: lexicalIndex,
    cognition,
    outputBudgetChars: () => configurationCatalog.effectiveContextOutputBudgetChars(),
    maxItems: () => configurationCatalog.effectiveContextMaxItems(),
    retentionDays: () => configurationCatalog.effectiveContextPackReceiptRetentionDays(),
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
    sessions: new SqliteAgentSessionRepository(database),
    credentials: deps.credentials,
    bindingCredentialAccount: (agentType) =>
      agentBindingCredentialAccount(deps.requestedDataDir, agentType),
    inbox: connectorInbox,
    turns: connectorTurns,
    sourceEvidence,
    sourceIngestion,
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
            projectId: input.projectId,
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
  const readModelStore = new ReadModelStore(database);
  const sourceLibraryReadModel = new SourceLibraryReadModel(database, readModelStore);
  const cognitionWorkshopReadModel = new CognitionWorkshopReadModel(database, readModelStore);
  const cognitionHiveReadModel = new CognitionHiveReadModel(database, readModelStore);
  const readModelMaintenance = new ReadModelMaintenance({
    store: readModelStore,
    sources: sourceLibraryReadModel,
    workshop: cognitionWorkshopReadModel,
    hive: cognitionHiveReadModel,
    retryPolicy: durableRetryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
  });

  // The same lifecycle registry for boot, restore switch and staging
  // reconciliation. Propagation order is durable work contract.
  const lifecycleRegistry = new LifecycleParticipantRegistry();
  lifecycleRegistry.register(context);
  // Every external read path fails closed while the source identity is still
  // available: FTS first, then the three visible rebuildable projections.
  lifecycleRegistry.register(lexicalIndex);
  lifecycleRegistry.register(sourceLibraryReadModel);
  lifecycleRegistry.register(cognitionWorkshopReadModel);
  lifecycleRegistry.register(cognitionHiveReadModel);
  // Only after all read paths exclude the deleted source can Cognition first
  // persist the effective SUSPENDED_SOURCE_CHANGE state. A distinct later
  // receipt then writes successor/retraction, so a failed re-evaluation never
  // rolls the suspension back.
  lifecycleRegistry.register(new CognitionSourceChangeSuspender(cognition));
  lifecycleRegistry.register(cognition);
  // Gateway-owned refs are removed only after Cognition has committed the
  // successor or retraction that makes the source's semantic effect absent.
  lifecycleRegistry.register(new ConnectorCaptureLifecycle(connectorInbox, connectorTurns));
  lifecycleRegistry.register(agentRuntime);
  // The Source owner is deliberately last: downstream owners must detach
  // from a stable Source identity before physical source rows disappear.
  lifecycleRegistry.register(sourceEvidence);
  dataLifecycle.attachLifecycle({
    participants: lifecycleRegistry.ordered(),
    sourceResolution: sourceEvidence,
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
  });

  // Restart recovery recycles only expired owner-work leases; nothing else
  // reconstructs scheduling state at boot or after a restore switch.
  connectorInbox.recoverExpiredClaims(Date.now());
  dataLifecycle.recoverExpiredClaims(Date.now());
  cognition.recoverExpiredClaims(Date.now());
  lexicalIndex.recoverExpiredClaims(Date.now());
  readModelMaintenance.recoverExpiredClaims(Date.now());
  // A terminally failed projection receipt fails every candidate read closed;
  // boot self-heals by rebuilding the index from the owner truth.
  lexicalIndex.rebuildIfFailed(Date.now());

  const synchronizeFailureProjection = (): void => {
    const inboxSummary = connectorInbox.terminalFailureSummary();
    const deletionFailures = dataLifecycle.failedDeletionOperations();
    const latestDeletion = deletionFailures.at(-1);
    needsAttention.synchronize(
      'SOURCE_DELETION_FAILED',
      'source-deletion',
      latestDeletion === undefined
        ? null
        : `${deletionFailures.length} source deletion(s) failed; latest owner ${latestDeletion.participantName} exhausted ${latestDeletion.attempts} attempts (${latestDeletion.errorCode})`,
    );
    needsAttention.synchronize(
      'CONNECTOR_EVENT_FAILED',
      'codex',
      inboxSummary === null
        ? null
        : `${inboxSummary.count} accepted event(s) failed; latest ${inboxSummary.latestEventKind} exhausted ${inboxSummary.latestAttempts} attempts (${inboxSummary.latestErrorCode})`,
    );
  };

  const captureWork = new ConnectorCaptureWork({
    inbox: connectorInbox,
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
    },
  });
  const ownerWorkRegistry = new OwnerWorkRegistry();
  ownerWorkRegistry.register(captureWork);
  ownerWorkRegistry.register(cognition);
  ownerWorkRegistry.register(dataLifecycle);
  ownerWorkRegistry.register(lexicalIndex);
  ownerWorkRegistry.register(readModelMaintenance);
  const durableWorkRunner = new DurableWorkRunner({
    registry: ownerWorkRegistry,
    lanes: {
      CAPTURE: { claimLimit: 100, concurrency: 1 },
      // F1-05 (plan §9.5): cognition.model.concurrency is a real value (F1
      // allows exactly 1); the runner independently refuses anything else.
      MODEL: { claimLimit: 1, concurrency: configurationCatalog.effectiveModelConcurrency() },
      MAINTENANCE: { claimLimit: 100, concurrency: 1 },
    },
    afterLanePass: (lane) => {
      if (lane === 'MODEL') {
        return;
      }
      try {
        synchronizeFailureProjection();
      } catch (error) {
        process.stderr.write(
          `[sapilume] durable failure projection failed (${supportErrorCode(error)})\n`,
        );
      }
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

  const diagnosticsReadModel = new DiagnosticsReadModel(database, activityLog, readModelStore);
  return {
    db: database,
    installations,
    settings,
    sessions,
    userControl,
    dataLifecycle,
    sourceEvidence,
    sourceIngestion,
    configurationCatalog,
    modelProfiles,
    connectorInbox,
    connectorTurns,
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
    readModelStore,
    readModelMaintenance,
    commandRouter,
    lifecycleRegistry,
    ownerWorkRegistry,
    durableWorkRunner,
    activityLog,
    needsAttention,
    diagnosticsReadModel,
    synchronizeFailureProjection,
  };
}
