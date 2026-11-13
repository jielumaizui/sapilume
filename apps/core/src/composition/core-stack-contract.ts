import type { ClaudeCodeAgentAdapter } from '../adapters/claude-code/claude-code-agent-adapter.js';
import type { ClaudeCodeHistorySource } from '../adapters/claude-code/claude-code-conversation-history-reader.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import type { ClineAgentAdapter } from '../adapters/cline/cline-agent-adapter.js';
import type { ClineHistorySource } from '../adapters/cline/cline-conversation-history-reader.js';
import type { ClineInstallationProbe, ClinePluginProbe } from '../adapters/cline/cline-observation.js';
import type { CodexAgentAdapter } from '../adapters/codex/codex-agent-adapter.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import type { CodexInstallationProbe, CodexPluginProbe } from '../adapters/codex/codex-observation.js';
import type { ModelTransport } from '../adapters/cognition-model/cognition-json-adapter.js';
import type { PublicWebTransport } from '../adapters/external-search/public-web-transport.js';
import type { HermesAgentAdapter } from '../adapters/hermes/hermes-agent-adapter.js';
import type { HermesHistorySource } from '../adapters/hermes/hermes-conversation-history-reader.js';
import type { HermesInstallationProbe, HermesPluginProbe } from '../adapters/hermes/hermes-observation.js';
import type { OpenClawAgentAdapter } from '../adapters/openclaw/openclaw-agent-adapter.js';
import type { OpenClawHistorySource } from '../adapters/openclaw/openclaw-conversation-history-reader.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from '../adapters/openclaw/openclaw-observation.js';
import type { OpenCodeAgentAdapter } from '../adapters/opencode/opencode-agent-adapter.js';
import type { OpenCodeHistorySource } from '../adapters/opencode/opencode-conversation-history-reader.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteInstallationRepository, SqliteSettingsRepository } from '../adapters/sqlite/installation-repository.js';
import type { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import type { ApplicationCommandRouter } from '../application/application-command-router.js';
import type { ConfigurationCatalog } from '../application/configuration-catalog.js';
import type { DecisionSupportEnvelopeCommand } from '../application/decision-support-envelope-command.js';
import type { ModelProfileService } from '../application/model-profiles.js';
import type { RunFeedbackCommand } from '../application/run-feedback-command.js';
import type { SourceDeletionCommandCoordinator } from '../application/source-deletion-command.js';
import type { SourceDirectorySyncService } from '../application/source-directory-sync.js';
import type { SourceIngestion } from '../application/source-ingestion.js';
import type { LocalAgentGateway } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { CognitionConfiguration } from '../modules/cognition/cognition-configuration.js';
import type { CognitionQuality } from '../modules/cognition/cognition-quality.js';
import type { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import type { CognitionVectorGeneration } from '../modules/context/cognition-vector-generation.js';
import type { Context } from '../modules/context/context.js';
import type { ContextConfiguration } from '../modules/context/context-configuration.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { Evolution } from '../modules/evolution/evolution.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import type { DirectoryFileReadPort } from '../modules/source-evidence/source-directory-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { ActivityLog } from '../support/activity-log.js';
import type { DiagnosticsReadModel, OnlineDiagnosticLifecycle } from '../support/diagnostics-read-model.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import type { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import type { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import type { NeedsAttention } from '../support/needs-attention.js';
import type { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import type { CognitionMocReadModel } from '../support/read-models/cognition-moc-read-model.js';
import type { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import type { GlobalDiscoveryReadModel } from '../support/read-models/global-discovery-read-model.js';
import type { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import type { ReadModelStatusReader } from '../support/read-models/read-model-status.js';
import type { ReadModelStore } from '../support/read-models/read-model-store.js';
import type { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { CoreStackLifecycle } from './core-stack-lifecycle.js';
import type { HumanReadableExportCoordinator } from './export-composer.js';
import type { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import type { PortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import type { ReadModelPublicationStrategy } from './read-model-publication.js';
import type { HiveTileQuery } from './read-model-stack.js';
import type { ConversationHistoryDiscovery } from './source-conversation-history-stack.js';
import type { SupportBundleService } from './support-bundle.js';

interface AsyncClosable {
  close(): Promise<void>;
}

interface AsyncStoppable {
  stop(): Promise<void>;
}

/** The sole shared seam needed to inject the Windows lifecycle owner. */
export interface CoreStackLifecycleFactoryInput {
  readonly database: SqliteDatabase;
  readonly durableWorkRunner: DurableWorkRunner;
  readonly portableArchive: PortableArchiveExportCoordinator;
  readonly humanReadableExport: AsyncStoppable;
  readonly context: AsyncClosable;
  readonly officeParsePool: AsyncClosable;
  readonly cliProcesses: AsyncClosable;
  readonly capabilityRuntime?: { quiesce(): Promise<void> };
}

export type CoreStackLifecycleFactory = (input: CoreStackLifecycleFactoryInput) => CoreStackLifecycle;

/** Every database-bound object, rebuilt atomically when a restore swaps the file. */
export interface CoreStack extends CoreStackLifecycle {
  db: SqliteDatabase;
  installations: SqliteInstallationRepository;
  settings: SqliteSettingsRepository;
  sessions: SqliteWebSessionRepository;
  userControl: UserControl;
  p5Settings: P5Settings;
  decisionSupportEnvelope: DecisionSupportEnvelopeCommand;
  dataLifecycle: DataLifecycle;
  sourceEvidence: SourceEvidence;
  sourceIngestion: SourceIngestion;
  sourceDeletionCommands: SourceDeletionCommandCoordinator;
  sourceDirectorySync: SourceDirectorySyncService;
  humanReadableExport: HumanReadableExportCoordinator;
  portableArchive: PortableArchiveExportCoordinator;
  configurationCatalog: ConfigurationCatalog;
  modelProfiles: ModelProfileService;
  autonomySetup: import('../application/autonomy-setup.js').AutonomySetup;
  cognition: Cognition;
  judgmentStandards: JudgmentStandards;
  judgmentReviews: import('../modules/cognition/judgment-reviews.js').JudgmentReviews;
  judgmentReviewCommands: import('../application/judgment-review-commands.js').JudgmentReviewCommands;
  externalSearchProfile: import('../application/external-search-profile-command.js').ExternalSearchProfileCommand;
  externalSearchAuthorization: import('../application/external-search-authorization-command.js').ExternalSearchAuthorizationCommand;
  externalEvidenceRequest: import('../application/external-evidence-request-command.js').ExternalEvidenceRequestCommand;
  externalEvidenceSearch: import('../application/external-evidence-search-command.js').ExternalEvidenceSearchCommand;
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
  queryHiveTile: HiveTileQuery;
  cognitionMocReadModel: CognitionMocReadModel;
  globalDiscoveryReadModel: GlobalDiscoveryReadModel;
  readModelStore: ReadModelStore;
  readModelStatus: ReadModelStatusReader;
  readModelMaintenance: ReadModelMaintenance;
  commandRouter: ApplicationCommandRouter;
  agentGateway: LocalAgentGateway;
  codexAdapter: CodexAgentAdapter;
  workBuddyAdapter: import('../adapters/workbuddy/workbuddy-agent-adapter.js').WorkBuddyAgentAdapter;
  claudeCodeAdapter: ClaudeCodeAgentAdapter;
  openCodeAdapter: OpenCodeAgentAdapter;
  hermesAdapter: HermesAgentAdapter;
  clineAdapter: ClineAgentAdapter;
  openClawAdapter: OpenClawAgentAdapter;
  conversationHistoryDiscovery: ConversationHistoryDiscovery;
  agentRuntime: AgentRuntime;
  evolution: Evolution;
  runFeedback: RunFeedbackCommand;
  capabilityCommands: import('../application/capability-commands.js').CapabilityCommands;
  capabilityLearning: import('../modules/evolution/capability-learning.js').CapabilityLearning;
  capabilityEvaluationWork: import('../modules/evolution/capability-evaluation-work.js').CapabilityEvaluationWork;
  capabilityTrialExecution: import('../modules/evolution/capability-trial-execution.js').CapabilityTrialExecution;
  action: import('../modules/action/action.js').Action;
  ownerWorkRegistry: OwnerWorkRegistry;
  durableWorkRunner: DurableWorkRunner;
  activityLog: ActivityLog;
  needsAttention: NeedsAttention;
  diagnosticsReadModel: DiagnosticsReadModel;
  supportBundle: SupportBundleService;
  /** Rebuilds Needs Attention from authoritative owner failures at boot/rebind. */
  synchronizeFailureProjection(): void;
}

/** Explicit construction inputs for the one rebuildable database-bound stack. */
export interface CoreStackDeps {
  readonly directoryFileRead: DirectoryFileReadPort;
  readonly managedInstallLayout?: import('./install-layout.js').InstallLayout | undefined;
  readonly database: SqliteDatabase;
  readonly portableArchivePlatformPolicy: PortableArchivePlatformPolicy;
  readonly readModelPublication: ReadModelPublicationStrategy;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly installationId: string;
  readonly requestedDataDir: string;
  readonly databasePath: string;
  readonly diagnosticsLifecycle?: OnlineDiagnosticLifecycle | undefined;
  readonly credentials: SecureCredentialStore;
  readonly workBuddyProbe?: import('../adapters/workbuddy/workbuddy-observation.js').WorkBuddyInstallationProbe | undefined;
  readonly workBuddyHookProbe?: import('../adapters/workbuddy/workbuddy-observation.js').WorkBuddyHookProbe | undefined;
  readonly workBuddyProfileRoot?: string | undefined;
  readonly workBuddyHistorySource?: import('../adapters/workbuddy/workbuddy-history.js').WorkBuddyHistorySource | undefined;
  readonly codexProbe?: CodexInstallationProbe | undefined;
  readonly codexPluginProbe?: CodexPluginProbe | undefined;
  readonly claudeCodeProbe?: ClaudeCodeInstallationProbe | undefined;
  readonly claudeCodeHookProbe?: ClaudeCodeHookProbe | undefined;
  readonly openCodeProbe?: OpenCodeInstallationProbe | undefined;
  readonly openCodePluginProbe?: OpenCodePluginProbe | undefined;
  readonly hermesProbe?: HermesInstallationProbe | undefined;
  readonly hermesPluginProbe?: HermesPluginProbe | undefined;
  readonly clineProbe?: ClineInstallationProbe | undefined;
  readonly clinePluginProbe?: ClinePluginProbe | undefined;
  readonly openClawProbe?: OpenClawInstallationProbe | undefined;
  readonly openClawPluginProbe?: OpenClawPluginProbe | undefined;
  /** Additional isolated readers used by test compositions. */
  readonly conversationHistoryReaders?: readonly ConversationHistoryReader[] | undefined;
  /** Isolated native-history sources used only by test compositions. */
  readonly codexHistorySource?: CodexHistorySource | undefined;
  readonly claudeCodeHistorySource?: ClaudeCodeHistorySource | undefined;
  readonly openCodeHistorySource?: OpenCodeHistorySource | undefined;
  readonly hermesHistorySource?: HermesHistorySource | undefined;
  readonly clineHistorySource?: ClineHistorySource | undefined;
  readonly openClawHistorySource?: OpenClawHistorySource | undefined;
  /** Production uses global fetch; the loopback HTTPS harness injects this seam. */
  readonly modelTransport?: ModelTransport | undefined;
  /** Production uses the guarded Node HTTPS transport; tests may inject a local synthetic transport. */
  readonly publicWebTransport?: PublicWebTransport | undefined;
  /** Platform composition owns lifecycle capabilities; the shared stack never downcasts its database. */
  readonly createLifecycle?: CoreStackLifecycleFactory | undefined;
  readonly readerCancellationSettlementMs?: number | undefined;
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
