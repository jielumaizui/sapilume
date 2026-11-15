import type { ApplicationCommandRouter } from '../../application/application-command-router.js';
import type { ConfigurationCatalog } from '../../application/configuration-catalog.js';
import type { ModelProfileService } from '../../application/model-profiles.js';
import type { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import type { SourceDirectorySyncService } from '../../application/source-directory-sync.js';
import type { SourceIngestion } from '../../application/source-ingestion.js';
import type { RunFeedbackCommand } from '../../application/run-feedback-command.js';
import type { DecisionSupportEnvelopeCommand } from '../../application/decision-support-envelope-command.js';
import type { BackupRestorePreview } from '../../composition/backup-restore.js';
import type { HumanReadableExportCoordinator } from '../../composition/export-composer.js';
import type { PortableArchiveExportCoordinator } from '../../composition/portable-archive-export.js';
import type { PortableArchiveRestoreCoordinator } from '../../composition/portable-archive-restore.js';
import type { HiveTileQuery } from '../../composition/read-model-stack.js';
import type { ConversationHistoryDiscovery } from '../../composition/source-conversation-history-stack.js';
import type { SupportBundleService } from '../../composition/support-bundle.js';
import type { WebSessionBootstrap } from '../../composition/web-session-bootstrap.js';
import type { WebSessions } from '../../composition/web-sessions.js';
import type { LocalAgentGateway } from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { Cognition } from '../../modules/cognition/cognition.js';
import type { CognitionQuality } from '../../modules/cognition/cognition-quality.js';
import type { JudgmentStandards } from '../../modules/cognition/judgment-standards.js';
import type { JudgmentReviews } from '../../modules/cognition/judgment-reviews.js';
import type { JudgmentReviewCommands } from '../../application/judgment-review-commands.js';
import type { CognitionVectorGeneration } from '../../modules/context/cognition-vector-generation.js';
import type { Context } from '../../modules/context/context.js';
import type { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { Evolution } from '../../modules/evolution/evolution.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { P5Settings } from '../../modules/user-control/p5-settings.js';
import type { ActivityLog } from '../../support/activity-log.js';
import type { DiagnosticsReadModel } from '../../support/diagnostics-read-model.js';
import type { CognitionLexicalIndex } from '../../support/lexical-index/cognition-lexical-index.js';
import type { NeedsAttention } from '../../support/needs-attention.js';
import type { CognitionHiveReadModel } from '../../support/read-models/cognition-hive-read-model.js';
import type { CognitionMocReadModel } from '../../support/read-models/cognition-moc-read-model.js';
import type { CognitionWorkshopReadModel } from '../../support/read-models/cognition-workshop-read-model.js';
import type { GlobalDiscoveryReadModel } from '../../support/read-models/global-discovery-read-model.js';
import type { ReadModelMaintenance } from '../../support/read-models/read-model-maintenance.js';
import type { ReadModelStatusReader } from '../../support/read-models/read-model-status.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SourceLibraryReadModel } from '../../support/read-models/source-library-read-model.js';
import type { ApplicationAdmissionGate, ApplicationExclusiveAdmission } from '../../support/request-quiescence.js';
import type { CodexAgentAdapter } from '../codex/codex-agent-adapter.js';
import type { SessionEndWatcher } from '../codex/codex-session-end-watcher.js';
import type { BackupCreateResponse, BackupOperationProgress } from './contracts/system.js';

/** Backup/restore use cases wired by the one composition root. */
export interface BackupRestoreRoutes {
  status(): BackupOperationProgress;
  create(input: { destinationPath?: string | undefined; signal?: AbortSignal | undefined }): Promise<BackupCreateResponse>;
  restore(
    input: { path: string; signal?: AbortSignal | undefined },
    runExclusive: <T>(operation: (admission: ApplicationExclusiveAdmission) => Promise<T>) => Promise<T>,
  ): Promise<{
    restored: true;
    backup: BackupRestorePreview;
    cleanupPending: boolean;
  }>;
}

/**
 * One dependency surface for the loopback transport. Route registrars receive
 * narrow Pick views of this contract; they never become state owners.
 */
export interface ControlCenterServerOptions {
  host: string;
  port: number;
  runtimeId: string;
  installationId: string;
  platform: {
    readonly kind: string;
    readonly credentialStoreLabel: string;
  };
  sessions: WebSessions;
  userControl: UserControl;
  p5Settings: P5Settings;
  decisionSupportEnvelope: DecisionSupportEnvelopeCommand;
  /** Runs the one Agent catalog owner after a lifecycle fresh install leaves onboarding. */
  synchronizeAgentCatalog(): Promise<void>;
  dataLifecycle: DataLifecycle;
  evolution: Evolution;
  agentRuntime: AgentRuntime;
  runFeedback: RunFeedbackCommand;
  agentGateway: LocalAgentGateway;
  codexAdapter: CodexAgentAdapter;
  conversationHistoryDiscovery: ConversationHistoryDiscovery;
  uiDir: string;
  canonicalHostname: string;
  sessionBootstrap: WebSessionBootstrap;
  connectorBootstrapCredential: string;
  needsAttention: NeedsAttention;
  activityLog: ActivityLog;
  diagnosticsReadModel: DiagnosticsReadModel;
  supportBundle: SupportBundleService;
  backupRestore: BackupRestoreRoutes;
  sourceIngestion: SourceIngestion;
  sourceDeletionCommands: SourceDeletionCommandCoordinator;
  sourceDirectorySync: SourceDirectorySyncService;
  humanReadableExport: HumanReadableExportCoordinator;
  portableArchive: PortableArchiveExportCoordinator;
  portableRestore: PortableArchiveRestoreCoordinator | null;
  sourceEvidence: SourceEvidence;
  cognition: Cognition;
  judgmentStandards: JudgmentStandards;
  judgmentReviews: JudgmentReviews;
  judgmentReviewCommands: JudgmentReviewCommands;
  externalSearchProfile: import('../../application/external-search-profile-command.js').ExternalSearchProfileCommand;
  externalSearchAuthorization: import('../../application/external-search-authorization-command.js').ExternalSearchAuthorizationCommand;
  externalEvidenceRequest: import('../../application/external-evidence-request-command.js').ExternalEvidenceRequestCommand;
  capabilityCommands: import('../../application/capability-commands.js').CapabilityCommands;
  capabilityLearning: import('../../modules/evolution/capability-learning.js').CapabilityLearning;
  externalEvidenceSearch: import('../../application/external-evidence-search-command.js').ExternalEvidenceSearchCommand;
  cognitionQuality: CognitionQuality;
  cognitionLexicalIndex: CognitionLexicalIndex;
  cognitionVectorGeneration: CognitionVectorGeneration;
  context: Pick<
    Context,
    | 'explain'
    | 'recordDecisionRender'
    | 'latestPackForCognition'
    | 'qualifyEvidenceAnswer'
    | 'evidenceAnswerQualificationStatus'
    | 'countPacksForRun'
    | 'suggestionEvidenceIssue'
    | 'purgeExpired'
  >;
  sourceLibraryReadModel: SourceLibraryReadModel;
  cognitionWorkshopReadModel: CognitionWorkshopReadModel;
  cognitionHiveReadModel: CognitionHiveReadModel;
  queryHiveTile: HiveTileQuery;
  cognitionMocReadModel: CognitionMocReadModel;
  globalDiscoveryReadModel: GlobalDiscoveryReadModel;
  readModelStore: ReadModelStore;
  readModelStatus: ReadModelStatusReader;
  readModelMaintenance: ReadModelMaintenance;
  configurationCatalog: ConfigurationCatalog;
  modelProfiles: ModelProfileService;
  autonomySetup: import('../../application/autonomy-setup.js').AutonomySetup;
  commandRouter: ApplicationCommandRouter;
  sessionEndWatcher: Pick<SessionEndWatcher, 'register' | 'cancel'>;
  transaction<T>(operation: () => T): T;
  /** The composition root's one application-wide writer admission owner. */
  admissionGate: ApplicationAdmissionGate;
}
