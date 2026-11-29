import { analyzeModelOwnerRules, analyzeRetrievalRules } from './p1-global-source-invariant-model-rules.mjs';
import { analyzeHistoryAndExportRules, analyzePerformanceAndOfficeRules, analyzeSourceOwnerRules } from './p1-global-source-invariant-source-rules.mjs';

export function analyzeSourceContract(files, isProductionPath) {
  let definition = {};
  try {
    definition = JSON.parse(files['package.json'] ?? '{}');
  } catch {
    // Governance reports the malformed package definition separately.
  }
  const sourceRunner = definition.scripts?.['test:performance:p1-global:source'] ?? '';
  const sourcePerformanceRunner = files['scripts/run-p1-global-source-performance.mjs'] ?? '';
  const defaultPerformanceRunner = definition.scripts?.['test:performance'] ?? '';
  const sourcePerformance = files['apps/core/performance/p1-global-source.test.ts'] ?? '';
  const fileCommit = files['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] ?? '';
  const officeFormats = files['apps/core/src/modules/source-evidence/source-import-formats.ts'] ?? '';
  const officePool = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] ?? '';
  const officeWindowsPool = [
    files['apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'] ?? '',
    files['apps/core/src/modules/source-evidence/windows-office-worker-artifacts.ts'] ?? '',
    files['apps/core/src/modules/source-evidence/windows-office-worker-child.ts'] ?? '',
  ].join('\n');
  const officeComposition = files['apps/core/src/composition/office-parse-worker-pool-composition.ts'] ?? '';
  const officeSandbox = files['apps/core/src/modules/source-evidence/office-worker-sandbox.ts'] ?? '';
  const officeWindowsSandbox = files['apps/core/src/modules/source-evidence/windows-office-worker-sandbox.ts'] ?? '';
  const officeWindowsLauncher = files['packages/agent-connector-bridge/native/windows_office_sandbox_launcher.cc'] ?? '';
  const officeWindowsProfile = files['packages/agent-connector-bridge/native/secure_files_windows_office_sandbox.cc'] ?? '';
  const officeProtocol = files['apps/core/src/modules/source-evidence/worker/office-worker-protocol.ts'] ?? '';
  const officeParsers = files['apps/core/src/modules/source-evidence/worker/office-worker-parsers.ts'] ?? '';
  const officeContract = files['apps/core/src/modules/source-evidence/source-evidence-contract.ts'] ?? '';
  const officeMigration = files['db/global-migrations/0010_native_locator_contract.sql'] ?? '';
  const directoryMigration = files['db/global-migrations/0011_directory_binding_contract.sql'] ?? '';
  const scopeMigration = files['db/global-migrations/0008_data_use_scope_v2_contract.sql'] ?? '';
  const representationMigration = files['db/global-migrations/0009_source_representation_contract.sql'] ?? '';
  const importFormats = files['apps/core/src/modules/source-evidence/source-import-formats.ts'] ?? '';
  const directoryContract = files['apps/core/src/modules/source-evidence/source-directory-contract.ts'] ?? '';
  const directoryEngine = `${files['apps/core/src/modules/source-evidence/source-directory-bindings.ts'] ?? ''}\n${
    files['apps/core/src/modules/source-evidence/source-directory-scan-reconcile.ts'] ?? ''
  }\n${files['apps/core/src/modules/source-evidence/source-directory-scan-cut.ts'] ?? ''}`;
  const directoryComposition = files['apps/core/src/composition/source-directory-sync-composition.ts'] ?? '';
  const directoryFs = files['apps/core/src/modules/source-evidence/source-directory-scan-fs.ts'] ?? '';
  const directoryRoutes = files['apps/core/src/adapters/loopback-http/directory-bindings-routes.ts'] ?? '';
  const directoryClient = files['apps/control-center/src/api/directory-bindings-client.ts'] ?? '';
  const sourcesPage = files['apps/control-center/src/pages/SourcesPage.tsx'] ?? '';
  const dataUsePanel = files['apps/control-center/src/features/data-use/DataUsePanel.tsx'] ?? '';
  const i18nMessages = `${files['apps/control-center/src/i18n/messages.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/directory-sync.ts'] ?? ''
  }\n${files['apps/control-center/src/i18n/conversation-history.ts'] ?? ''}\n${files['apps/control-center/src/i18n/exports.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/model-settings.ts'] ?? ''
  }`;
  const historyMigration = files['db/global-migrations/0012_conversation_history_contract.sql'] ?? '';
  const historyContract = files['apps/core/src/modules/source-evidence/source-conversation-history-contract.ts'] ?? '';
  const historyEngine = files['apps/core/src/modules/source-evidence/source-conversation-history.ts'] ?? '';
  const historyImportEvent = files['apps/core/src/modules/source-evidence/source-conversation-history-import-event.ts'] ?? '';
  const historyRoutes = files['apps/core/src/adapters/loopback-http/conversation-history-routes.ts'] ?? '';
  const historyClient = files['apps/control-center/src/api/conversation-history-client.ts'] ?? '';
  const historyModel = files['apps/control-center/src/features/conversation-history/conversation-history-model.ts'] ?? '';
  const historyPanel = files['apps/control-center/src/features/conversation-history/ConversationHistoryPanel.tsx'] ?? '';
  const sourcesWireContract = files['apps/core/src/adapters/loopback-http/contracts/sources.ts'] ?? '';
  const connectorCapture = files['apps/core/src/modules/source-evidence/source-connector-capture.ts'] ?? '';
  const historyRepo = files['apps/core/src/adapters/sqlite/source-history-repository.ts'] ?? '';
  const exportMigration = files['db/global-migrations/0013_human_readable_export_contract.sql'] ?? '';
  const exportComposer = `${files['apps/core/src/composition/export-composer.ts'] ?? ''}\n${
    files['apps/core/src/composition/export-render.ts'] ?? ''
  }\n${files['apps/core/src/composition/export-contract.ts'] ?? ''}`;
  const exportRoutes = files['apps/core/src/adapters/loopback-http/export-routes.ts'] ?? '';
  const exportClient = files['apps/control-center/src/api/exports-client.ts'] ?? '';
  const dataPrivacyPage = files['apps/control-center/src/pages/DataPrivacyPage.tsx'] ?? '';
  const modelRoleMigration = files['db/global-migrations/0014_role_aware_model_profile_contract.sql'] ?? '';
  const modelDataUseMigration = files['db/global-migrations/0015_remote_model_data_use_contract.sql'] ?? '';
  const embeddingVectorMigration = files['db/global-migrations/0016_embedding_vector_generation.sql'] ?? '';
  const hybridRetrievalMigration = files['db/global-migrations/0017_hybrid_retrieval_trace.sql'] ?? '';
  const retrievalSnapshotMigration = files['db/global-migrations/0023_retrieval_eligibility_snapshot.sql'] ?? '';
  const rerankerMigration = files['db/global-migrations/0024_remote_reranker.sql'] ?? '';
  const modelRoleContract = files['apps/core/src/modules/user-control/user-control-contract.ts'] ?? '';
  const modelAdapter = files['apps/core/src/adapters/cognition-model/cognition-json-adapter.ts'] ?? '';
  const llmJsonClient = files['apps/core/src/adapters/remote-model/llm-json-client.ts'] ?? '';
  const modelTransport = files['apps/core/src/adapters/remote-model/remote-model-transport.ts'] ?? '';
  const embeddingAdapter = files['apps/core/src/adapters/remote-model/openai-compatible-embedding-adapter.ts'] ?? '';
  const vectorGeneration = files['apps/core/src/modules/context/cognition-vector-generation.ts'] ?? '';
  const vectorStore = files['apps/core/src/adapters/sqlite/cognition-vector-store.ts'] ?? '';
  const embeddingQueryStage = files['apps/core/src/modules/context/embedding-query-stage.ts'] ?? '';
  const rerankerStage = files['apps/core/src/modules/context/reranker-stage.ts'] ?? '';
  const rerankerAdapter = files['apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts'] ?? '';
  const rerankerReceipt = files['apps/core/src/modules/context/retrieval-rerank-receipt.ts'] ?? '';
  const hybridSelector = files['apps/core/src/modules/context/hybrid-retrieval-selector.ts'] ?? '';
  const retrievalDegradation = files['apps/control-center/src/app/retrieval-degradation.ts'] ?? '';
  const retrievalEligibility = files['apps/core/src/modules/context/retrieval-eligibility-sql.ts'] ?? '';
  const retrievalWorker = files['apps/core/src/modules/context/worker/context-worker-selection.ts'] ?? '';
  const retrievalProtocol = files['apps/core/src/modules/context/worker/context-worker-protocol.ts'] ?? '';
  const contextRepository = [
    files['apps/core/src/adapters/sqlite/context-repository.ts'] ?? '',
    files['apps/core/src/adapters/sqlite/context-repository-pack-persistence.ts'] ?? '',
  ].join('\n');
  const contextExplanation = files['apps/core/src/adapters/sqlite/context-repository-explanation.ts'] ?? '';
  const retrievalTraceWire = files['apps/core/src/adapters/loopback-http/contracts/retrieval-trace.ts'] ?? '';
  const globalDiscovery = files['apps/core/src/support/read-models/global-discovery-read-model.ts'] ?? '';
  const hybridPerformance = files['apps/core/performance/p2-hybrid-retrieval.test.ts'] ?? '';
  const backupRestore = files['apps/core/src/adapters/sqlite/backup-restore-support.ts'] ?? '';
  const retainedUninstallRepository = files['apps/core/src/adapters/sqlite/retained-uninstall-repository.ts'] ?? '';
  const modelProfileService = files['apps/core/src/application/model-profiles.ts'] ?? '';
  const userControlRoutes = files['apps/core/src/adapters/loopback-http/user-control-routes.ts'] ?? '';
  const settingsPage = [
    files['apps/control-center/src/features/settings/SettingsPage.tsx'] ?? '',
    files['apps/control-center/src/features/settings/AutonomySetupPanel.tsx'] ?? '',
    files['apps/control-center/src/features/settings/ModelRolesPanel.tsx'] ?? '',
  ].join('\n');
  const modelCard = [
    files['apps/control-center/src/features/settings/ModelProfileCard.tsx'] ?? '',
    files['apps/control-center/src/features/settings/model-profile-copy.ts'] ?? '',
  ].join('\n');
  const dataLifecycleRoutes = files['apps/core/src/adapters/loopback-http/data-lifecycle-routes.ts'] ?? '';
  const cognitionCoordinator = files['apps/core/src/modules/cognition/cognition-explicit-coordinator.ts'] ?? '';
  const cognitionModelPermission = files['apps/core/src/modules/cognition/cognition-model-permission.ts'] ?? '';
  const cognitionRemotePermissionFence = files['apps/core/src/modules/cognition/cognition-remote-permission-fence.ts'] ?? '';
  const cognitionSnapshotCodec = files['apps/core/src/adapters/sqlite/cognition-operation-row-codec.ts'] ?? '';
  const rootComposition = files['apps/core/src/composition/root.ts'] ?? '';
  const serverSource = files['apps/core/src/adapters/loopback-http/server.ts'] ?? '';
  const lifecycleContract = files['apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts'] ?? '';
  const gardenSummary = files['apps/core/src/support/read-models/garden-summary-read-model.ts'] ?? '';
  const sourceFacade = files['apps/core/src/modules/source-evidence/source-evidence.ts'] ?? '';
  const commandRouter = files['apps/core/src/application/application-command-router.ts'] ?? '';
  const durableWorkRunner = files['apps/core/src/support/durable-work/durable-work-runner.ts'] ?? '';
  const dataLifecycleOwner = files['apps/core/src/modules/data-lifecycle/data-lifecycle.ts'] ?? '';
  const coreStack = [files['apps/core/src/composition/core-stack.ts'] ?? '', files['apps/core/src/composition/core-stack-owner-work.ts'] ?? ''].join('\n');
  const coreStackLifecycle = files['apps/core/src/composition/core-stack-lifecycle.ts'] ?? '';
  const historyComposition = files['apps/core/src/composition/source-conversation-history-stack.ts'] ?? '';
  // The main-process bundle must never load a parsing library; only the
  // worker entry's parsing module may. Tests and fixtures are not production.
  const parseLibraryOutsideWorker = Object.entries(files)
    .filter(
      ([path, text]) =>
        isProductionPath(path) &&
        !path.startsWith('apps/core/src/modules/source-evidence/worker/') &&
        /(?:from|import)\s*\(?\s*['"](?:pdfjs-dist|jszip|fast-xml-parser|linkedom)/.test(text),
    )
    .map(([path]) => path);
  const sourceProduction = Object.entries(files)
    .filter(([path]) => isProductionPath(path) && path.includes('/source-evidence/'))
    .map(([, text]) => text)
    .join('\n');
  const sources = {
    files,
    definition,
    sourceRunner,
    sourcePerformanceRunner,
    defaultPerformanceRunner,
    sourcePerformance,
    fileCommit,
    officeFormats,
    officePool,
    officeWindowsPool,
    officeComposition,
    officeSandbox,
    officeWindowsSandbox,
    officeWindowsLauncher,
    officeWindowsProfile,
    officeProtocol,
    officeParsers,
    officeContract,
    officeMigration,
    directoryMigration,
    scopeMigration,
    representationMigration,
    importFormats,
    directoryContract,
    directoryEngine,
    directoryComposition,
    directoryFs,
    directoryRoutes,
    directoryClient,
    sourcesPage,
    dataUsePanel,
    i18nMessages,
    historyMigration,
    historyContract,
    historyEngine,
    historyImportEvent,
    historyRoutes,
    historyClient,
    historyModel,
    historyPanel,
    sourcesWireContract,
    connectorCapture,
    historyRepo,
    exportMigration,
    exportComposer,
    exportRoutes,
    exportClient,
    dataPrivacyPage,
    modelRoleMigration,
    modelDataUseMigration,
    embeddingVectorMigration,
    hybridRetrievalMigration,
    retrievalSnapshotMigration,
    rerankerMigration,
    modelRoleContract,
    modelAdapter,
    llmJsonClient,
    modelTransport,
    embeddingAdapter,
    vectorGeneration,
    vectorStore,
    embeddingQueryStage,
    rerankerStage,
    rerankerAdapter,
    rerankerReceipt,
    hybridSelector,
    retrievalDegradation,
    retrievalEligibility,
    retrievalWorker,
    retrievalProtocol,
    contextRepository,
    contextExplanation,
    retrievalTraceWire,
    globalDiscovery,
    hybridPerformance,
    backupRestore,
    retainedUninstallRepository,
    modelProfileService,
    userControlRoutes,
    settingsPage,
    modelCard,
    dataLifecycleRoutes,
    cognitionCoordinator,
    cognitionModelPermission,
    cognitionRemotePermissionFence,
    cognitionSnapshotCodec,
    rootComposition,
    serverSource,
    lifecycleContract,
    gardenSummary,
    sourceFacade,
    commandRouter,
    durableWorkRunner,
    dataLifecycleOwner,
    coreStack,
    coreStackLifecycle,
    historyComposition,
    parseLibraryOutsideWorker,
    sourceProduction,
  };
  return {
    ...analyzePerformanceAndOfficeRules(sources),
    ...analyzeSourceOwnerRules(sources),
    ...analyzeHistoryAndExportRules(sources),
    ...analyzeModelOwnerRules(sources),
    ...analyzeRetrievalRules(sources),
  };
}
