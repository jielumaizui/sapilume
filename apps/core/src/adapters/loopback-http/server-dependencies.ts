import type { BackupCreateResponse, BackupOperationProgress } from './contracts/system.js';
import type { BackupRestorePreview } from '../../composition/backup-restore.js';
import type { WebSessionBootstrap } from '../../composition/web-session-bootstrap.js';
import type { WebSessions } from '../../composition/web-sessions.js';
import type { ActivityLog } from '../../support/activity-log.js';
import type { DiagnosticsReadModel } from '../../support/diagnostics-read-model.js';
import type { SupportBundleService } from '../../composition/support-bundle.js';
import type { NeedsAttention } from '../../support/needs-attention.js';
import type { SourceLibraryReadModel } from '../../support/read-models/source-library-read-model.js';
import type { CognitionWorkshopReadModel } from '../../support/read-models/cognition-workshop-read-model.js';
import type { CognitionHiveReadModel } from '../../support/read-models/cognition-hive-read-model.js';
import type { CognitionMocReadModel } from '../../support/read-models/cognition-moc-read-model.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { ReadModelStatusReader } from '../../support/read-models/read-model-status.js';
import type { ReadModelMaintenance } from '../../support/read-models/read-model-maintenance.js';
import type { GlobalDiscoveryReadModel } from '../../support/read-models/global-discovery-read-model.js';
import type { CognitionLexicalIndex } from '../../support/lexical-index/cognition-lexical-index.js';
import type { ContextPort } from '../../modules/context/context-contract.js';
import type { CognitionVectorGeneration } from '../../modules/context/cognition-vector-generation.js';
import type {
  ApplicationAdmissionGate,
  ApplicationExclusiveAdmission,
} from '../../support/request-quiescence.js';
import type { SessionEndWatcher } from '../codex/codex-session-end-watcher.js';
import type { LocalAgentGateway } from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import type { CodexAgentAdapter } from '../codex/codex-agent-adapter.js';
import type { ConversationHistoryDiscovery } from '../../composition/source-conversation-history-stack.js';
import type { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { Cognition } from '../../modules/cognition/cognition.js';
import type { CognitionQuality } from '../../modules/cognition/cognition-quality.js';
import type { ApplicationCommandRouter } from '../../application/application-command-router.js';
import type { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import type { SourceDirectorySyncService } from '../../application/source-directory-sync.js';
import type { SourceIngestion } from '../../application/source-ingestion.js';
import type { ConfigurationCatalog } from '../../application/configuration-catalog.js';
import type { ModelProfileService } from '../../application/model-profiles.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { HumanReadableExportCoordinator } from '../../composition/export-composer.js';
import type { PortableArchiveExportCoordinator } from '../../composition/portable-archive-export.js';
import type { PortableArchiveRestoreCoordinator } from '../../composition/portable-archive-restore.js';

/** Backup/restore use cases wired by the one composition root. */
export interface BackupRestoreRoutes {
  status(): BackupOperationProgress;
  create(input: { destinationPath?: string | undefined }): Promise<BackupCreateResponse>;
  restore(
    input: { path: string },
    runExclusive: <T>(
      operation: (admission: ApplicationExclusiveAdmission) => Promise<T>,
    ) => Promise<T>,
  ): Promise<{
    restored: true;
    backup: BackupRestorePreview;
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
  sessions: WebSessions;
  userControl: UserControl;
  /** Runs the one Agent catalog owner after a lifecycle fresh install leaves onboarding. */
  synchronizeAgentCatalog(): Promise<void>;
  dataLifecycle: DataLifecycle;
  agentRuntime: AgentRuntime;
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
  cognitionQuality: CognitionQuality;
  cognitionLexicalIndex: CognitionLexicalIndex;
  cognitionVectorGeneration: CognitionVectorGeneration;
  context: Pick<
    ContextPort,
    | 'explain'
    | 'latestPackForCognition'
    | 'qualifyEvidenceAnswer'
    | 'evidenceAnswerQualificationStatus'
  >;
  sourceLibraryReadModel: SourceLibraryReadModel;
  cognitionWorkshopReadModel: CognitionWorkshopReadModel;
  cognitionHiveReadModel: CognitionHiveReadModel;
  cognitionMocReadModel: CognitionMocReadModel;
  globalDiscoveryReadModel: GlobalDiscoveryReadModel;
  readModelStore: ReadModelStore;
  readModelStatus: ReadModelStatusReader;
  readModelMaintenance: ReadModelMaintenance;
  configurationCatalog: ConfigurationCatalog;
  modelProfiles: ModelProfileService;
  commandRouter: ApplicationCommandRouter;
  sessionEndWatcher: Pick<SessionEndWatcher, 'register' | 'cancel'>;
  transaction<T>(operation: () => T): T;
  /** The composition root's one application-wide writer admission owner. */
  admissionGate: ApplicationAdmissionGate;
}
