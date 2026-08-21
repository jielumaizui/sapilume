export function analyzeSourceContract(files, isProductionPath) {
  let definition = {};
  try {
    definition = JSON.parse(files['package.json'] ?? '{}');
  } catch {
    // Governance reports the malformed package definition separately.
  }
  const sourceRunner = definition.scripts?.['test:performance:p1-global:source'] ?? '';
  const aggregateRunner = definition.scripts?.['test:performance:p1-global'] ?? '';
  const defaultPerformanceRunner = definition.scripts?.['test:performance'] ?? '';
  const sourcePerformance = files['apps/core/performance/p1-global-source.test.ts'] ?? '';
  const fileCommit = files['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] ?? '';
  const officeFormats = files['apps/core/src/modules/source-evidence/source-import-formats.ts'] ?? '';
  const officePool = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] ?? '';
  const officeSandbox = files['apps/core/src/modules/source-evidence/office-worker-sandbox.ts'] ?? '';
  const officeProtocol = files[
    'apps/core/src/modules/source-evidence/worker/office-worker-protocol.ts'
  ] ?? '';
  const officeParsers = files['apps/core/src/modules/source-evidence/worker/office-worker-parsers.ts'] ?? '';
  const officeContract = files['apps/core/src/modules/source-evidence/source-evidence-contract.ts'] ?? '';
  const officeMigration = files['db/global-migrations/0010_native_locator_contract.sql'] ?? '';
  const directoryMigration = files['db/global-migrations/0011_directory_binding_contract.sql'] ?? '';
  const scopeMigration = files['db/global-migrations/0008_data_use_scope_v2_contract.sql'] ?? '';
  const representationMigration = files['db/global-migrations/0009_source_representation_contract.sql'] ?? '';
  const importFormats = files['apps/core/src/modules/source-evidence/source-import-formats.ts'] ?? '';
  const directoryContract = files['apps/core/src/modules/source-evidence/source-directory-contract.ts'] ?? '';
  const directoryEngine = `${files['apps/core/src/modules/source-evidence/source-directory-bindings.ts'] ?? ''}\n${
    files['apps/core/src/modules/source-evidence/source-directory-scan-reconcile.ts'] ?? ''}`;
  const directoryFs = files['apps/core/src/modules/source-evidence/source-directory-scan-fs.ts'] ?? '';
  const directoryRoutes = files['apps/core/src/adapters/loopback-http/directory-bindings-routes.ts'] ?? '';
  const directoryClient = files['apps/control-center/src/api/directory-bindings-client.ts'] ?? '';
  const sourcesPage = files['apps/control-center/src/pages/SourcesPage.tsx'] ?? '';
  const dataUsePanel = files['apps/control-center/src/features/data-use/DataUsePanel.tsx'] ?? '';
  const i18nMessages = `${files['apps/control-center/src/i18n/messages.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/directory-sync.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/conversation-history.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/exports.ts'] ?? ''}`;
  const historyMigration = files['db/global-migrations/0012_conversation_history_contract.sql'] ?? '';
  const historyContract = files[
    'apps/core/src/modules/source-evidence/source-conversation-history-contract.ts'
  ] ?? '';
  const historyEngine = files['apps/core/src/modules/source-evidence/source-conversation-history.ts'] ?? '';
  const historyImportEvent = files[
    'apps/core/src/modules/source-evidence/source-conversation-history-import-event.ts'
  ] ?? '';
  const historyRoutes = files['apps/core/src/adapters/loopback-http/conversation-history-routes.ts'] ?? '';
  const historyClient = files['apps/control-center/src/api/conversation-history-client.ts'] ?? '';
  const historyModel = files[
    'apps/control-center/src/features/conversation-history/conversation-history-model.ts'
  ] ?? '';
  const historyPanel = files[
    'apps/control-center/src/features/conversation-history/ConversationHistoryPanel.tsx'
  ] ?? '';
  const sourcesWireContract = files['apps/core/src/adapters/loopback-http/contracts/sources.ts'] ?? '';
  const connectorCapture = files['apps/core/src/modules/source-evidence/source-connector-capture.ts'] ?? '';
  const historyRepo = files['apps/core/src/adapters/sqlite/source-history-repository.ts'] ?? '';
  const exportMigration = files['db/global-migrations/0013_human_readable_export_contract.sql'] ?? '';
  const exportComposer = `${files['apps/core/src/composition/export-composer.ts'] ?? ''}\n${
    files['apps/core/src/composition/export-render.ts'] ?? ''}\n${
    files['apps/core/src/composition/export-contract.ts'] ?? ''}`;
  const exportRoutes = files['apps/core/src/adapters/loopback-http/export-routes.ts'] ?? '';
  const exportClient = files['apps/control-center/src/api/exports-client.ts'] ?? '';
  const dataPrivacyPage = files['apps/control-center/src/pages/DataPrivacyPage.tsx'] ?? '';
  const modelRoleMigration = files['db/global-migrations/0014_role_aware_model_profile_contract.sql'] ?? '';
  const modelDataUseMigration = files['db/global-migrations/0015_remote_model_data_use_contract.sql'] ?? '';
  const embeddingVectorMigration = files['db/global-migrations/0016_embedding_vector_generation.sql'] ?? '';
  const hybridRetrievalMigration = files['db/global-migrations/0017_hybrid_retrieval_trace.sql'] ?? '';
  const retrievalSnapshotMigration = files[
    'db/global-migrations/0023_retrieval_eligibility_snapshot.sql'
  ] ?? '';
  const rerankerMigration = files['db/global-migrations/0024_remote_reranker.sql'] ?? '';
  const modelRoleContract = files['apps/core/src/modules/user-control/user-control-contract.ts'] ?? '';
  const modelAdapter = files['apps/core/src/adapters/cognition-model/openai-compatible-adapter.ts'] ?? '';
  const modelTransport = files['apps/core/src/adapters/remote-model/openai-compatible-transport.ts'] ?? '';
  const embeddingAdapter = files[
    'apps/core/src/adapters/remote-model/openai-compatible-embedding-adapter.ts'
  ] ?? '';
  const vectorGeneration = files['apps/core/src/modules/context/cognition-vector-generation.ts'] ?? '';
  const vectorStore = files['apps/core/src/adapters/sqlite/cognition-vector-store.ts'] ?? '';
  const embeddingQueryStage = files['apps/core/src/modules/context/embedding-query-stage.ts'] ?? '';
  const rerankerStage = files['apps/core/src/modules/context/reranker-stage.ts'] ?? '';
  const rerankerAdapter = files[
    'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts'
  ] ?? '';
  const rerankerReceipt = files[
    'apps/core/src/modules/context/retrieval-rerank-receipt.ts'
  ] ?? '';
  const hybridSelector = files['apps/core/src/modules/context/hybrid-retrieval-selector.ts'] ?? '';
  const retrievalDegradation = files[
    'apps/control-center/src/app/retrieval-degradation.ts'
  ] ?? '';
  const retrievalEligibility = files['apps/core/src/modules/context/retrieval-eligibility-sql.ts'] ?? '';
  const retrievalWorker = files[
    'apps/core/src/modules/context/worker/context-worker-selection.ts'
  ] ?? '';
  const retrievalProtocol = files[
    'apps/core/src/modules/context/worker/context-worker-protocol.ts'
  ] ?? '';
  const contextRepository = files['apps/core/src/adapters/sqlite/context-repository.ts'] ?? '';
  const retrievalTraceWire = files[
    'apps/core/src/adapters/loopback-http/contracts/retrieval-trace.ts'
  ] ?? '';
  const globalDiscovery = files[
    'apps/core/src/support/read-models/global-discovery-read-model.ts'
  ] ?? '';
  const hybridPerformance = files['apps/core/performance/p2-hybrid-retrieval.test.ts'] ?? '';
  const backupRestore = files['apps/core/src/adapters/sqlite/backup-restore-support.ts'] ?? '';
  const retainedUninstallRepository = files[
    'apps/core/src/adapters/sqlite/retained-uninstall-repository.ts'
  ] ?? '';
  const modelProfileService = files['apps/core/src/application/model-profiles.ts'] ?? '';
  const userControlRoutes = files['apps/core/src/adapters/loopback-http/user-control-routes.ts'] ?? '';
  const settingsPage = `${files['apps/control-center/src/features/settings/SettingsPage.tsx'] ?? ''}\n${
    files['apps/control-center/src/features/settings/ModelRolesPanel.tsx'] ?? ''}`;
  const modelCard = files['apps/control-center/src/features/settings/ModelProfileCard.tsx'] ?? '';
  const dataLifecycleRoutes = files['apps/core/src/adapters/loopback-http/data-lifecycle-routes.ts'] ?? '';
  const cognitionCoordinator = files['apps/core/src/modules/cognition/cognition-explicit-coordinator.ts'] ?? '';
  const cognitionModelPermission = files['apps/core/src/modules/cognition/cognition-model-permission.ts'] ?? '';
  const cognitionRemotePermissionFence = files[
    'apps/core/src/modules/cognition/cognition-remote-permission-fence.ts'
  ] ?? '';
  const cognitionSnapshotCodec = files['apps/core/src/adapters/sqlite/cognition-operation-row-codec.ts'] ?? '';
  const rootComposition = files['apps/core/src/composition/root.ts'] ?? '';
  const serverSource = files['apps/core/src/adapters/loopback-http/server.ts'] ?? '';
  const lifecycleContract = files['apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts'] ?? '';
  const gardenSummary = files['apps/core/src/support/read-models/garden-summary-read-model.ts'] ?? '';
  const sourceFacade = files['apps/core/src/modules/source-evidence/source-evidence.ts'] ?? '';
  const commandRouter = files['apps/core/src/application/application-command-router.ts'] ?? '';
  const durableWorkRunner = files[
    'apps/core/src/support/durable-work/durable-work-runner.ts'
  ] ?? '';
  const dataLifecycleOwner = files['apps/core/src/modules/data-lifecycle/data-lifecycle.ts'] ?? '';
  const coreStack = files['apps/core/src/composition/core-stack.ts'] ?? '';
  const coreStackLifecycle = files['apps/core/src/composition/core-stack-lifecycle.ts'] ?? '';
  const historyComposition = files[
    'apps/core/src/composition/source-conversation-history-stack.ts'
  ] ?? '';
  // The main-process bundle must never load a parsing library; only the
  // worker entry's parsing module may. Tests and fixtures are not production.
  const parseLibraryOutsideWorker = Object.entries(files)
    .filter(([path, text]) =>
      isProductionPath(path)
      && !path.startsWith('apps/core/src/modules/source-evidence/worker/')
      && /(?:from|import)\s*\(?\s*['"](?:pdfjs-dist|jszip|fast-xml-parser|linkedom)/.test(text))
    .map(([path]) => path);
  const sourceProduction = Object.entries(files)
    .filter(([path]) => isProductionPath(path) && path.includes('/source-evidence/'))
    .map(([, text]) => text)
    .join('\n');
  return {
      runnerCases:
        /SAPILUME_SOURCE_PERFORMANCE_CASE=source\b/.test(sourceRunner) &&
        /SAPILUME_SOURCE_PERFORMANCE_CASE=cascade\b/.test(sourceRunner) &&
        (sourceRunner.match(/performance\/p1-global-source\.test\.ts/g)?.length ?? 0) === 2,
      runnerTitleFilter: /(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(sourceRunner),
      executableCases:
        /it\.runIf\([^\n]*'source'\)/.test(sourcePerformance) &&
        /it\.runIf\([^\n]*'cascade'\)/.test(sourcePerformance) &&
        /executedPerformanceCases\.add\('source'\)/.test(sourcePerformance) &&
        /executedPerformanceCases\.add\('cascade'\)/.test(sourcePerformance) &&
        /afterAll\([\s\S]*executedPerformanceCases/.test(sourcePerformance),
      corpus:
        /10 \* 1024 \* 1024/.test(sourcePerformance) &&
        /300_000/.test(sourcePerformance) &&
        /50_001/.test(sourcePerformance) &&
        /'界'\.repeat\(171\)/.test(sourcePerformance) &&
        /measureConcurrentHttp\([\s\S]{0,300}\b32\b/.test(sourcePerformance),
      mutationProof:
        /DELETE FROM se_exact_quote_index/.test(sourcePerformance) &&
        /DROP INDEX cg_revision_evidence_source_basis/.test(sourcePerformance),
      cascadeConfirmGate:
        /expectLatency\('10k cascade confirm \(production HTTP\)'/.test(sourcePerformance) &&
        /p95:\s*1_300,\s*p99:\s*1_600,\s*max:\s*1_800/.test(sourcePerformance) &&
        /lag:\s*800,\s*response:\s*64 \* 1024/.test(sourcePerformance) &&
        !/reportLatency\('10k cascade confirm/.test(sourcePerformance),
      byteOwner:
        !/\bcanonicalText\b/.test(sourceProduction) &&
        /const canonical = input\.canonicalBytes;/.test(fileCommit) &&
        /this\.repository\.insertEvidenceSpans\(\s*prepared\.spans\.map/.test(fileCommit) &&
        !/prepared\.spans\.(?:map|forEach)\([^\n]*insertEvidenceSpans\(\[/.test(fileCommit),
      exactQuoteOwner:
        !/resolveExactQuoteScan|scanExactQuote|findExactQuoteCandidatesByScan/.test(sourceProduction) &&
        /SMALL_BATCH_RECEIPTS = 128/.test(sourceProduction) &&
        /SMALL_BATCH_PAYLOAD_BYTES = 192 \* 1024/.test(sourceProduction) &&
        /EXACT_QUOTE_TIMER_TURN_BUDGET_MS = 8/.test(sourceFacade) &&
        /if \(nowMs >= this\.exactQuoteTimerTurnDeadlineMs\) \{[\s\S]{0,240}await scheduler\.wait\(0\)[\s\S]{0,240}performance\.now\(\) \+ EXACT_QUOTE_TIMER_TURN_BUDGET_MS/.test(
          sourceFacade,
        ) &&
        !/scheduler\.yield\(\)/.test(sourceFacade),
      foregroundScheduling:
        /async withForegroundPriority<T>\(operation: \(\) => Promise<T>\)/.test(durableWorkRunner) &&
        /lane === 'MAINTENANCE' && this\.foregroundPriorityHolders > 0/.test(durableWorkRunner) &&
        /this\.foregroundPriorityHolders === 0/.test(durableWorkRunner) &&
        /this\.startTick\('MAINTENANCE', controller\)/.test(durableWorkRunner) &&
        (commandRouter.match(/this\.dependencies\.foregroundWork\.withForegroundPriority/g)?.length ?? 0) === 2 &&
        /foregroundWork:\s*durableWorkRunner/.test(coreStack),
      startupScheduling:
        /start\(intervalMs: number, options: StartOwnerWorkOptions = \{\}\)/.test(durableWorkRunner) &&
        /if \(options\.initialPass !== false\)/.test(durableWorkRunner) &&
        /durableWorkRunner\.start\(intervalMs, \{ initialPass: false \}\)/.test(coreStackLifecycle) &&
        /lanes:\s*\['CAPTURE'\]/.test(rootComposition),
      officeWorker: {
        parseLibrariesOnlyInWorker:
          parseLibraryOutsideWorker.length === 0 &&
          /from 'fast-xml-parser'/.test(officeParsers) &&
          /from 'jszip'/.test(officeParsers) &&
          /from 'linkedom'/.test(officeParsers) &&
          /pdfjs-dist\/legacy\/build\/pdf\.mjs/.test(officeParsers),
        workerCapabilityStructure:
          /officeWorkerLaunch\(this\.entryPath, stagingDir/.test(officePool) &&
          /'--permission'/.test(officeSandbox) &&
          /macosProfile/.test(officeSandbox) &&
          /\/usr\/bin\/sandbox-exec/.test(officeSandbox) &&
          /\(deny network\*\)/.test(officeSandbox) &&
          /--allow-fs-read=/.test(officeSandbox) &&
          /--allow-fs-write=/.test(officeSandbox) &&
          /SAPILUME_OFFICE_STAGING_DIR/.test(officeSandbox) &&
          !/--allow-(?:net|addons|ffi|child-process|worker|wasi)/.test(officeSandbox),
        boundedStaging:
          /flag: 'wx'/.test(officePool) &&
          /rm\(paths\.inputPath/.test(officePool) &&
          /OFFICE_CANONICAL_MAX_BYTES/.test(officePool) &&
          /inputSha256/.test(officeProtocol) &&
          !/originalBytes\b/.test(officeProtocol),
        deadlineBreakerAndMemory:
          /OFFICE_WORKER_DEADLINE_MS = 30_000/.test(officeProtocol) &&
          /SIGTERM/.test(officePool) &&
          /SIGKILL/.test(officePool) &&
          /replenishmentBlocked/.test(officePool) &&
          /--max-old-space-size/.test(officeSandbox) &&
          /LANG: 'C'/.test(officeSandbox),
        parserSafetyBudgets:
          /OFFICE_ZIP_MAX_ENTRIES = 10_000/.test(officeProtocol) &&
          /OFFICE_ZIP_MAX_RATIO = 100/.test(officeProtocol) &&
          /256 \* 1024 \* 1024/.test(officeProtocol) &&
          /64 \* 1024 \* 1024/.test(officeProtocol) &&
          /NESTED_ARCHIVE_EXTENSIONS/.test(officeParsers),
        honestRejection:
          /SOURCE_FILE_NO_TEXT_LAYER/.test(officeProtocol) &&
          /EXTERNAL_REFERENCE_SKIPPED/.test(officeProtocol) &&
          /HTML_FOREIGN_CHARSET_IGNORED/.test(officeProtocol) &&
          !/docm|xlsm|pptm/.test(officeFormats) &&
          /'PARSED'/.test(officeContract) &&
          (officeFormats.match(/parserId: '/g)?.length ?? 0) === 7,
        locatorOwner:
          /CREATE TABLE se_span_native_locators/.test(officeMigration) &&
          /REFERENCES se_evidence_spans/.test(officeMigration) &&
          /insertSpanNativeLocators/.test(fileCommit),
      },
      scopeV2Contract: {
        migration:
          /CREATE TABLE dl_data_use_grants \(/.test(scopeMigration) &&
          /scope_json TEXT NOT NULL/.test(scopeMigration) &&
          /json_object\('mode', 'EXACT', 'value', grant_row\.agent_registration_id\)/.test(scopeMigration) &&
          /json_object\('mode', 'EXACT', 'value', grant_row\.profile_generation\)/.test(scopeMigration) &&
          !/agent_registration_id TEXT/.test(scopeMigration) &&
          /schema_version = 8/.test(scopeMigration),
        contract:
          /DataUseScopeSchema/.test(lifecycleContract) &&
          /dataUseDimensionSchema/.test(lifecycleContract) &&
          /mode: z\.literal\('ANY'\)/.test(lifecycleContract) &&
          /mode: z\.literal\('EXACT'\)/.test(lifecycleContract) &&
          /canonicalDataUseScopeJson/.test(lifecycleContract) &&
          /dataUseGrantCovers/.test(lifecycleContract),
      },
      representationContract: {
        migration:
          /CREATE TABLE se_source_representations/.test(representationMigration) &&
          /source_revision_id TEXT NOT NULL UNIQUE REFERENCES se_source_revisions/.test(representationMigration) &&
          /parser_id TEXT NOT NULL/.test(representationMigration) &&
          /backfill:/.test(representationMigration) &&
          /schema_version = 9/.test(representationMigration),
        contract:
          /SOURCE_IMPORT_FORMATS/.test(importFormats) &&
          /SourceImportFormat/.test(importFormats) &&
          /insertSourceRepresentation\(\{/.test(fileCommit) &&
          /sourceRepresentation\(sourceRevisionId: string\)/.test(sourceFacade) &&
          /findSourceRepresentation/.test(sourceFacade),
      },
      directoryContract: {
        migration:
          /CREATE TABLE se_directory_bindings/.test(directoryMigration) &&
          /CREATE TABLE se_directory_entries/.test(directoryMigration) &&
          /CREATE TABLE se_directory_scan_operations/.test(directoryMigration) &&
          /'DIRECTORY_SYNC'/.test(directoryMigration) &&
          /'RETIRED'/.test(directoryMigration) &&
          /WHERE state IN \('ACTIVE', 'SUSPENDED'\)/.test(directoryMigration) &&
          /json_set\(grant_row\.scope_json, '\$\.binding'/.test(directoryMigration) &&
          /UNIQUE \(binding_id, scan_generation\)/.test(directoryMigration),
        scopeDimension:
          /'DIRECTORY_SYNC'/.test(lifecycleContract) &&
          /binding: dataUseDimensionSchema/.test(lifecycleContract) &&
          /dimensionCovers\(grantScope\.binding/.test(lifecycleContract) &&
          /'\$\.binding\.mode'\) = 'ANY'/.test(gardenSummary),
        ownerWiring:
          /implements OwnerWorkParticipant/.test(directoryEngine) &&
          /'MAINTENANCE' as const/.test(directoryEngine) &&
          /isSymbolicLink/.test(directoryEngine) &&
          /realpathSync\.native/.test(directoryEngine) &&
          /COMPLETED_WITH_GAPS/.test(directoryEngine) &&
          /'REVOKED'/.test(directoryEngine) &&
          /authorizationGeneration/.test(directoryEngine) &&
          /deleteMissingSource/.test(directoryEngine) &&
          /retireDirectoryBinding/.test(directoryEngine) &&
          /DIRECTORY_SCAN_ERROR_ENTRY_DRIFT/.test(directoryEngine) &&
          /DIRECTORY_SCAN_ERROR_PARSER_FINGERPRINT/.test(directoryEngine) &&
          /rawSegments/.test(directoryEngine) &&
          /rawSegments/.test(directoryFs) &&
          /normalize\('NFC'\)/.test(directoryFs) &&
          /seenInodes/.test(directoryFs) &&
          /readonly directorySync: SourceDirectorySync/.test(sourceFacade) &&
          /ownerWorkRegistry\.register\(sourceEvidence\.directorySync\)/.test(coreStack) &&
          /exactDataUseScope\(\{ binding: input\.bindingId \}\)/.test(coreStack),
        outcomes:
          /'UNCHANGED'/.test(directoryContract) &&
          /'NEW_COMMITTED'/.test(directoryContract) &&
          /'CHANGED_COMMITTED'/.test(directoryContract) &&
          /'MOVED_COMMITTED'/.test(directoryContract) &&
          /'MISSING_OBSERVED'/.test(directoryContract) &&
          /'TERMINAL_UNSUPPORTED'/.test(directoryContract) &&
          /'BLOCKING_GAP'/.test(directoryContract),
        part2: (() => {
          // Reviewed exemption (P2-01C audit minor-3): UserControl.getState()
          // creates the single uc_users row on a virgin database by design;
          // that singleton INSERT is not a route write and stays exempt from
          // the GET zero-write family of checks.
          // GET handlers must stay pure reads: every mutating service call in
          // the routes file belongs to a POST handler. The token list covers
          // the directory orchestration commands plus the generic write seams
          // (activity log, grant lifecycle, owner row writes).
          const mutatingCalls = [
            ...directoryRoutes.matchAll(
              /(?:authorizeBindAndScan|requestDirectoryScan|retireDirectoryBinding|previewDirectoryBinding|activityLog\.record|\.grantUse|\.revokeGrant|\.bindDirectory|upsertDirectoryEntry|deleteDirectoryEntry|insertDirectoryBinding|insertDirectoryScanOperation)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = directoryRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post';
          });
          return {
            httpSurface:
              /app\.post\('\/api\/v1\/directory-bindings\/preview'/.test(directoryRoutes) &&
              /app\.post\('\/api\/v1\/directory-bindings'/.test(directoryRoutes) &&
              /app\.get\('\/api\/v1\/directory-bindings'/.test(directoryRoutes) &&
              /app\.get\('\/api\/v1\/directory-bindings\/:bindingId'/.test(directoryRoutes) &&
              /app\.post\('\/api\/v1\/directory-bindings\/:bindingId\/scans'/.test(directoryRoutes) &&
              /app\.post\('\/api\/v1\/directory-bindings\/:bindingId\/retire'/.test(directoryRoutes) &&
              /registerDirectoryBindingRoutes/.test(serverSource) &&
              /directory-bindings-contract/.test(files['apps/core/package.json'] ?? '') &&
              getZeroWrite,
            webSurface:
              /DirectorySyncPanel/.test(sourcesPage) &&
              /previewDirectoryBinding/.test(directoryClient) &&
              /requestDirectoryScan/.test(directoryClient) &&
              /retireDirectoryBinding/.test(directoryClient) &&
              /dataUseDirectorySyncHint/.test(dataUsePanel) &&
              /directoryOutcomeGap/.test(i18nMessages) &&
              /directoryRetireConfirm/.test(i18nMessages),
          };
        })(),
      },
      historyContract: {
        migration:
          /ALTER TABLE se_connector_turns[\s\S]*?HISTORY_BACKFILL/.test(historyMigration) &&
          /ALTER TABLE se_source_revisions[\s\S]*?HISTORY_BACKFILL/.test(historyMigration) &&
          /CREATE TABLE se_conversation_history_streams/.test(historyMigration) &&
          /CREATE TABLE se_conversation_history_ranges/.test(historyMigration) &&
          /CREATE TABLE se_history_import_operations/.test(historyMigration) &&
          /CREATE TABLE se_history_import_previews/.test(historyMigration) &&
          /UNIQUE \(\s*agent_registration_id, connector_installation_id, surface_id, native_session_id\s*\)/.test(historyMigration) &&
          /UNIQUE \(user_id, request_id\)/.test(historyMigration) &&
          /schema_version = 12/.test(historyMigration),
        originWiring:
          /ConversationOriginSchema = z\.enum\(\['LIVE', 'HISTORY_BACKFILL', 'PORTABLE_RESTORE'\]\)/.test(officeContract) &&
          /origin: turn\.origin/.test(connectorCapture) &&
          /origin: 'LIVE'/.test(fileCommit) &&
          /row\.origin === 'LIVE'/.test(
            files['apps/core/src/gateway/local-agent-gateway/connector-inbox-drainer.ts'] ?? '',
          ),
        readerPort:
          /interface ConversationHistoryReader/.test(historyContract) &&
          /describeRanges\(input: \{/.test(historyContract) &&
          /readRangeEvents\(input: \{/.test(historyContract) &&
          /signal: AbortSignal/.test(historyContract) &&
          /deadlineAtMs: number/.test(historyContract) &&
          /maxRanges: number/.test(historyContract) &&
          /maxEvents: number/.test(historyContract) &&
          /maxBytes: number/.test(historyContract) &&
          /Promise<ConversationHistoryRangePage>/.test(historyContract) &&
          /Promise<ConversationHistoryEventPage>/.test(historyContract) &&
          /ConversationHistoryRangePageSchema/.test(historyContract) &&
          /ConversationHistoryEventPageSchema/.test(historyContract) &&
          /HISTORY_IMPORT_MAX_PLANNED_EVENTS/.test(historyContract) &&
          /HISTORY_IMPORT_MAX_BUFFERED_BYTES/.test(historyContract) &&
          /nextCursor/.test(historyContract) &&
          /historyRangeSetDigest/.test(historyContract) &&
          /'ORIGINAL_COMPLETE'/.test(historyContract) &&
          /'ORIGINAL_PARTIAL'/.test(historyContract) &&
          /'COMPRESSED'/.test(historyContract) &&
          /'UNAVAILABLE'/.test(historyContract),
        ownerWiring:
          /implements OwnerWorkParticipant/.test(historyEngine) &&
          /'MAINTENANCE' as const/.test(historyEngine) &&
          /AWAITING_CONFIRMATION/.test(historyEngine) &&
          /historyRangeImportStateFor/.test(historyEngine) &&
          /origin: 'HISTORY_BACKFILL'/.test(historyImportEvent) &&
          /deletionGenerationObserved: 0/.test(historyImportEvent) &&
          /authorization_permission_id/.test(historyMigration) &&
          /operation\.authorizationPermissionId/.test(historyEngine) &&
          /existing\.payloadSha256 !== payloadSha256/.test(historyImportEvent) &&
          /HISTORY_IMPORT_COUNT_DRIFT/.test(historyEngine) &&
          /ConversationHistoryReaderReportInvalid/.test(historyEngine) &&
          /callHistoryReader/.test(historyEngine) &&
          /HISTORY_READER_CALL_TIMEOUT_MS/.test(historyEngine) &&
          /HISTORY_IMPORT_MAX_PLANNED_EVENTS/.test(historyEngine) &&
          /HISTORY_IMPORT_MAX_BUFFERED_BYTES/.test(historyEngine) &&
          /attempt_count = attempt_count \+ 1/.test(historyRepo) &&
          /releaseHistoryImportOperationRanges/.test(historyEngine) &&
          /expireHistoryImportPreviews/.test(historyEngine) &&
          /readonly conversationHistory: SourceConversationHistory/.test(sourceFacade) &&
          /ownerWorkRegistry\.register\(sourceEvidence\.conversationHistory\)/.test(coreStack) &&
          /useKind: 'CONVERSATION_HISTORY_READ'/.test(historyComposition) &&
          /exactDataUseScope\(\{ agent: agentRegistrationId \}\)/.test(historyComposition) &&
          /readerFor/.test(historyComposition),
        part2: (() => {
          // GET handlers stay pure reads: every mutating owner/activity call
          // in the routes file belongs to a POST handler.
          const mutatingCalls = [
            ...historyRoutes.matchAll(
              /(?:discoverSessions|discoverHistoryRanges|createHistoryImportPreview|confirmHistoryImportPreview|requestHistoryImport|activityLog\.record)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = historyRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post';
          });
          return {
            httpSurface:
              /app\.get\('\/api\/v1\/conversation-history\/streams'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/session-discoveries'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/streams\/:streamId\/discovery'/.test(historyRoutes) &&
              /app\.get\('\/api\/v1\/conversation-history\/streams\/:streamId'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/streams\/:streamId\/import-previews'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/import-previews\/:requestId\/confirm'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/streams\/:streamId\/imports'/.test(historyRoutes) &&
              /app\.get\('\/api\/v1\/conversation-history\/import-operations\/:operationId'/.test(historyRoutes) &&
              /registerConversationHistoryRoutes/.test(serverSource) &&
              /conversation-history-contract/.test(files['apps/core/package.json'] ?? '') &&
              /conversation: z\.object/.test(sourcesWireContract) &&
              getZeroWrite,
            webSurface:
              /ConversationHistoryPanel/.test(sourcesPage) &&
              /discoverSessions/.test(historyPanel) &&
              /discoverRanges/.test(historyPanel) &&
              /refreshEpoch/.test(historyPanel) &&
              /AbortController/.test(historyPanel) &&
              /conversationHistoryStreams/.test(historyClient) &&
              /createHistoryImportPreview/.test(historyClient) &&
              /confirmHistoryImportPreview/.test(historyClient) &&
              /requestHistoryImport/.test(historyClient) &&
              /historyFidelityCompressed/.test(historyModel) &&
              /historyFidelityCompressed/.test(i18nMessages) &&
              /historyConfirmContentHidden/.test(i18nMessages) &&
              /conversationHistoryReaders/.test(rootComposition),
          };
        })(),
      },
      exportContract: {
        migration:
          /CREATE TABLE dl_export_previews/.test(exportMigration) &&
          /UNIQUE \(user_id, request_id\)/.test(exportMigration) &&
          /cut_digest TEXT NOT NULL/.test(exportMigration) &&
          /include_evidence INTEGER NOT NULL CHECK \(include_evidence IN \(0, 1\)\)/.test(exportMigration) &&
          /CHECK \(status IN \('ACTIVE', 'CONFIRMED', 'EXPIRED'\)\)/.test(exportMigration) &&
          /schema_version = 13/.test(exportMigration),
        ownerWiring:
          /createExportPreview/.test(dataLifecycleOwner) &&
          /confirmExportPreview/.test(dataLifecycleOwner) &&
          /maintainExportPreviews/.test(dataLifecycleOwner) &&
          /enumerateExportableRevisions/.test(exportComposer) &&
          /exportEvidenceSpans/.test(exportComposer) &&
          /exportCutDigest/.test(exportComposer) &&
          /renameSync/.test(exportComposer) &&
          /FORBIDDEN_OUTPUT_PATTERNS/.test(exportComposer) &&
          /new HumanReadableExportCoordinator\(\{/.test(coreStack) &&
          /sweepExportStagingDirectories/.test(rootComposition),
        part2: (() => {
          // GET handlers stay pure reads: every mutating owner call in the
          // routes file belongs to a POST handler.
          const mutatingCalls = [
            ...exportRoutes.matchAll(
              /(?:\.createPreview|\.start|\.cancel)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = exportRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post';
          });
          return {
            httpSurface:
              /app\.post\('\/api\/v1\/exports\/preview'/.test(exportRoutes) &&
              /app\.post\('\/api\/v1\/exports'/.test(exportRoutes) &&
              /app\.get\('\/api\/v1\/exports\/current'/.test(exportRoutes) &&
              /app\.post\('\/api\/v1\/exports\/current\/cancel'/.test(exportRoutes) &&
              /registerExportRoutes/.test(serverSource) &&
              /exports-contract/.test(files['apps/core/package.json'] ?? '') &&
              getZeroWrite,
            webSurface:
              /ExportPanel/.test(dataPrivacyPage) &&
              /previewExport/.test(exportClient) &&
              /startExport/.test(exportClient) &&
              /cancelExport/.test(exportClient) &&
              /exportStatus/.test(exportClient) &&
              /exportEvidenceWarning/.test(i18nMessages) &&
              /exportFailedDrifted/.test(i18nMessages),
          };
        })(),
      },
      modelRoleContract: {
        migration:
          /model_role TEXT NOT NULL CHECK \(model_role IN \('LLM', 'EMBEDDING', 'RERANKER'\)\)/
            .test(modelRoleMigration) &&
          /destination_json TEXT NOT NULL/.test(modelRoleMigration) &&
          /ON uc_cognition_model_profiles \(model_role\) WHERE state = 'active'/.test(modelRoleMigration) &&
          /'redirect', 'deny'/.test(modelRoleMigration) &&
          /json_extract\(scope_json, '\$\.processingLocation\.value'\) = 'LOCAL'/.test(modelRoleMigration) &&
          !/processing_location TEXT/.test(modelRoleMigration) &&
          /schema_version = 14/.test(modelRoleMigration),
        contract:
          /ModelRoleSchema = z\.enum\(\['LLM', 'EMBEDDING', 'RERANKER'\]\)/.test(modelRoleContract) &&
          /ModelDestinationPolicySchema/.test(modelRoleContract) &&
          /freezeModelDestination/.test(modelRoleContract) &&
          /modelDestinationMatches/.test(modelRoleContract) &&
          /scheme: z\.literal\('https'\)/.test(modelRoleContract) &&
          /redirect: z\.literal\('deny'\)/.test(modelRoleContract) &&
          !/classifyModelEndpoint/.test(modelRoleContract) &&
          !/ModelProcessingLocationSchema/.test(modelRoleContract) &&
          /z\.enum\(\['REMOTE'\]\)/.test(lifecycleContract),
        ownerWiring:
          /role: ModelRole/.test(modelProfileService) &&
          /rerankerAdapterFactory/.test(modelProfileService) &&
          /capabilityFingerprint/.test(modelProfileService) &&
          /postOpenAiCompatibleJson/.test(modelAdapter) &&
          /MODEL_DESTINATION_DRIFT/.test(modelTransport) &&
          /redirect: 'manual'/.test(modelTransport) &&
          /modelTransport/.test(coreStack) &&
          /activateProfile/.test(
            files['apps/core/src/adapters/sqlite/model-profile-repository.ts'] ?? '',
          ) &&
          /model_role = \?/.test(
            files['apps/core/src/adapters/sqlite/model-profile-repository.ts'] ?? '',
          ),
        part2: (() => {
          // GET handlers stay pure reads: every mutating call in the routes
          // file belongs to a POST/PUT handler.
          const mutatingCalls = [
            ...userControlRoutes.matchAll(
              /(?:\.saveModelProfile|\.smokeModelProfile|\.activateModelProfile|activityLog\.record)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = userControlRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|put|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post' || handler === 'put';
          });
          return {
            httpSurface:
              /app\.get\('\/api\/v1\/model-profiles'/.test(userControlRoutes) &&
              /MODEL_PROFILE_ROUTES/.test(userControlRoutes) &&
              /segment: 'llm'/.test(userControlRoutes) &&
              /segment: 'embedding'/.test(userControlRoutes) &&
              /segment: 'reranker'/.test(userControlRoutes) &&
              /app\.put\(basePath/.test(userControlRoutes) &&
              /app\.post\(`\$\{basePath\}\/smoke`/.test(userControlRoutes) &&
              /app\.post\(`\$\{basePath\}\/activate`/.test(userControlRoutes) &&
              /ModelProfilesOverviewResponseSchema/.test(userControlRoutes) &&
              !/localProcessingGranted/.test(userControlRoutes) &&
              getZeroWrite,
            webSurface:
              /ModelRolesPanel/.test(settingsPage) &&
              !/ModelRoleUnavailableCard/.test(settingsPage) &&
              /modelProfilesOverview/.test(
                files['apps/control-center/src/api/user-control-client.ts'] ?? '',
              ) &&
              /app\.get\('\/api\/v1\/model-profiles'/.test(userControlRoutes) &&
              /role="EMBEDDING"/.test(settingsPage) &&
              /role="RERANKER"/.test(settingsPage) &&
              /settingsRerankerGrantRequired/.test(i18nMessages) &&
              !/settingsModelRoleUnavailable/.test(i18nMessages) &&
              !/settingsModelLocalGrant/.test(i18nMessages) &&
              !/localProcessingGranted/.test(modelCard) &&
              /destination\.host/.test(modelCard),
          };
        })(),
      },
      modelDataUseContract: {
        migration:
          /'\$\.modelRole', json\('\{"mode":"ANY"\}'\)/.test(modelDataUseMigration) &&
          /'\$\.modelPurpose', json\('\{"mode":"ANY"\}'\)/.test(modelDataUseMigration) &&
          /'\$\.destinationFingerprint', json\('\{"mode":"ANY"\}'\)/.test(modelDataUseMigration) &&
          /WHERE use_kind = 'MODEL_PROCESSING' AND state = 'granted'/.test(modelDataUseMigration) &&
          /MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION/.test(modelDataUseMigration) &&
          /schema_version = 15/.test(modelDataUseMigration),
        contract:
          /modelRole: dataUseDimensionSchema/.test(lifecycleContract) &&
          /modelPurpose: dataUseDimensionSchema/.test(lifecycleContract) &&
          /destinationFingerprint: dataUseDimensionSchema/.test(lifecycleContract) &&
          /dimensionCovers\(grantScope\.modelRole/.test(lifecycleContract) &&
          /dimensionCovers\(grantScope\.modelPurpose/.test(lifecycleContract) &&
          /dimensionCovers\(grantScope\.destinationFingerprint/.test(lifecycleContract),
        ownerWiring:
          /cognitionModelPurposeFor\(operation\.operationKind\)/.test(cognitionCoordinator) &&
          /cognitionModelPermissionScope\(model, modelPurpose\)/.test(cognitionCoordinator) &&
          /freezeCognitionModelPermission\(model, eligibility, modelPurpose\)/.test(cognitionCoordinator) &&
          /contractVersion: 2/.test(cognitionModelPermission) &&
          /permissionId: grant\.permissionId/.test(cognitionModelPermission) &&
          /permissionGeneration: grant\.generation/.test(cognitionModelPermission) &&
          /permissionScope: grant\.scope/.test(cognitionModelPermission) &&
          /COGNITION_CONSOLIDATION_MODEL_PURPOSE/.test(cognitionModelPermission) &&
          /COGNITION_INTERPRETATION_MODEL_PURPOSE/.test(cognitionModelPermission) &&
          /scope: snapshot\.permissionScope/.test(cognitionRemotePermissionFence) &&
          /grant\?\.permissionId === snapshot\.permissionId/.test(cognitionRemotePermissionFence) &&
          /grant\.generation === snapshot\.permissionGeneration/.test(cognitionRemotePermissionFence) &&
          /contractVersion: z\.literal\(2\)/.test(cognitionSnapshotCodec),
        httpWeb:
          /modelDestinationFingerprint\(profile\.destination\)/.test(dataLifecycleRoutes) &&
          /modelPurposesForProfileRole\(profile\.role\)/.test(dataLifecycleRoutes) &&
          /EMBEDDING_INDEX_MODEL_PURPOSE/.test(modelProfileService) &&
          /RERANKER: \[RERANK_MODEL_PURPOSE\]/.test(modelProfileService) &&
          /modelRole: 'LLM' as const/.test(modelCard) &&
          /modelRole: 'RERANKER' as const/.test(modelCard) &&
          /modelRole: 'EMBEDDING' as const/.test(modelCard) &&
          /\| 'EMBEDDING_INDEX'/.test(modelCard) &&
          /\| 'EMBEDDING_QUERY'/.test(modelCard) &&
          /modelPurpose: purpose/.test(modelCard) &&
          /destinationFingerprint: profile\.destinationFingerprint/.test(modelCard),
        modelIdentity:
          /model: z\.string\(\)\.min\(1\)/.test(modelAdapter) &&
          /MODEL_IDENTITY_DRIFT/.test(modelAdapter),
      },
      embeddingVectorContract: {
        migration:
          /limits_json TEXT NOT NULL/.test(embeddingVectorMigration) &&
          /model_role = 'EMBEDDING'/.test(embeddingVectorMigration) &&
          /CREATE TABLE app_cognition_vector_generations/.test(embeddingVectorMigration) &&
          /CREATE TABLE app_cognition_vector_items/.test(embeddingVectorMigration) &&
          /com\.sapilume\.cognition-model\.llm/.test(embeddingVectorMigration) &&
          /schema_version = 16/.test(embeddingVectorMigration),
        transportAndAdapter:
          /postOpenAiCompatibleJson/.test(embeddingAdapter) &&
          /MODEL_IDENTITY_DRIFT/.test(embeddingAdapter) &&
          /item\.embedding\.length !== this\.config\.dimension/.test(embeddingAdapter) &&
          /input: \[input\]/.test(embeddingAdapter) &&
          /input: string/.test(embeddingAdapter) &&
          /normalizeL2/.test(embeddingAdapter) &&
          /REMOTE_MODEL_MAX_RESPONSE_BYTES = 2 \* 1024 \* 1024/.test(modelTransport) &&
          /MODEL_ENDPOINT_REDIRECT/.test(modelTransport) &&
          /MODEL_REQUEST_TIMEOUT/.test(modelTransport),
        ownerGeneration:
          /modelPurpose: EMBEDDING_INDEX_MODEL_PURPOSE/.test(vectorGeneration) &&
          /deletion !== generation\.deletionGeneration/.test(vectorGeneration) &&
          /heads\.watermark !== generation\.cognitionWatermark/.test(vectorGeneration) &&
          /currentHeadDigest !== generation\.currentHeadDigest/.test(vectorGeneration) &&
          /status = 'RETIRED'/.test(vectorStore) &&
          /latestFailedGeneration/.test(vectorStore) &&
          /status IN \('FAILED', 'RETIRED'\)/.test(vectorStore) &&
          /vec_distance_cosine\(item\.vector/.test(vectorStore) &&
          /item\.revision_id IN \(SELECT CAST\(value AS TEXT\) FROM json_each\(\?\)\)/.test(vectorStore) &&
          /DELETE FROM app_cognition_vector_generations/.test(backupRestore),
        httpWeb:
          /MODEL_PROFILE_ROUTES/.test(userControlRoutes) &&
          /segment: 'embedding'/.test(userControlRoutes) &&
          /vector-index\/rebuild/.test(userControlRoutes) &&
          /saveModelProfile/.test(
            files['apps/control-center/src/api/user-control-client.ts'] ?? '',
          ) &&
          /role="EMBEDDING"/.test(settingsPage) &&
          /rebuildVectorIndex/.test(modelCard) &&
          /vectorStatus\?\.readiness !== 'BUILDING'/.test(modelCard) &&
          /settingsEmbeddingVectorFailure/.test(modelCard) &&
          /settingsEmbeddingDescription/.test(i18nMessages),
        terminalCredentialOwnership:
          /FROM uc_credential_cleanup_operations/.test(retainedUninstallRepository) &&
          /modelProfileCredentialService\(row\.model_role\)/.test(retainedUninstallRepository) &&
          /owner_kind IN \('MODEL_PROFILE', 'AGENT_BINDING'\)/.test(retainedUninstallRepository),
        noFallback:
          !/Transformers\.js|transformers\.js|local model|provider fallback/i.test(
            `${embeddingAdapter}\n${vectorGeneration}\n${vectorStore}`,
          ),
      },
      hybridRetrievalContract: {
        migration:
          /CREATE TABLE ct_context_retrieval_traces/.test(hybridRetrievalMigration) &&
          /UNAVAILABLE_HISTORICAL/.test(hybridRetrievalMigration) &&
          /schema_version = 17/.test(hybridRetrievalMigration) &&
          /eligibility_digest TEXT/.test(retrievalSnapshotMigration) &&
          /relation_state TEXT/.test(retrievalSnapshotMigration) &&
          /DISABLED_CAPACITY/.test(retrievalSnapshotMigration) &&
          /ct_context_retrieval_traces_live_insert/.test(retrievalSnapshotMigration) &&
          /ct_context_retrieval_traces_immutable/.test(retrievalSnapshotMigration) &&
          /schema_version = 23/.test(retrievalSnapshotMigration),
        exactQueryGrant:
          /EMBEDDING_QUERY_MODEL_PURPOSE/.test(embeddingQueryStage) &&
          (embeddingQueryStage.match(/this\.sameAccess\(/g)?.length ?? 0) >= 2 &&
          /sameVectorAdmission\(current, admission\)/.test(embeddingQueryStage) &&
          /EMBEDDING_INDEX_MODEL_PURPOSE, EMBEDDING_QUERY_MODEL_PURPOSE/.test(modelProfileService),
        filterFirstSelector:
          /consumer: z\.literal\('CONTEXT'\)/.test(retrievalProtocol) &&
          /consumer: z\.literal\('GLOBAL_SEARCH'\)/.test(retrievalProtocol) &&
          /return db\.transaction\(\(\) => selectFromSnapshot/.test(retrievalWorker) &&
          /captureEligibilitySnapshot\(db, request\)/.test(retrievalWorker) &&
          /function eligibilityEvaluation\(/.test(retrievalWorker) &&
          (retrievalWorker.match(/LEFT JOIN cg_delivery_exceptions/g)?.length ?? 0) === 1 &&
          /WITH eligible AS \(\$\{eligibleRelation\.sql\}\)/.test(retrievalWorker) &&
          /eligibleRevisionIds: snapshot\.eligible\.map/.test(retrievalWorker) &&
          /relation\.lifecycle_state = 'ACTIVE'/.test(retrievalWorker) &&
          /JOIN eligible ON eligible\.revision_id = neighbours\.revision_id/.test(retrievalWorker) &&
          /retrievalEligibilityDecision\(deliveryScoped\)/.test(retrievalWorker) &&
          /retrievalEligibilityPredicate\(true\)/.test(contextRepository) &&
          /retrievalEligibilityPredicate\(false\)/.test(globalDiscovery) &&
          /WHEN NOT EXISTS \([\s\S]{0,120}allowed_influence_json[\s\S]{0,80}RETRIEVAL/.test(retrievalEligibility) &&
          !/app_cognition_fts/.test(globalDiscovery),
        traceAndDegradation:
          /INSERT INTO ct_context_retrieval_traces/.test(contextRepository) &&
          /JOIN ct_context_retrieval_traces AS trace/.test(contextRepository) &&
          /prepared\.retrievalTrace\.deletionGeneration/.test(contextRepository) &&
          /selection\.retrievalTrace\.deletionGeneration/.test(globalDiscovery) &&
          /owner\.context_watermark !== selection\.contextWatermark/.test(globalDiscovery) &&
          /LiveRetrievalTraceResponseSchema/.test(retrievalTraceWire) &&
          /cognitionRetrieval/.test(globalDiscovery) &&
          /INDEX_STALE/.test(globalDiscovery) &&
          /retrievalDegradationMessage/.test(files['apps/control-center/src/app/AppShell.tsx'] ?? '') &&
          /DISABLED_CAPACITY/.test(retrievalDegradation) &&
          /DISABLED_PROVENANCE/.test(retrievalDegradation) &&
          !/provider fallback/i.test(`${embeddingQueryStage}\n${hybridSelector}\n${retrievalWorker}`),
        performance:
          /test:performance:p2-hybrid/.test(defaultPerformanceRunner) &&
          /createCorpus\(10_000\)/.test(hybridPerformance) &&
          /createCorpus\(100_000\)/.test(hybridPerformance) &&
          /maxEventLoopLagMs/.test(hybridPerformance) &&
          /CHILD_RSS_MAX_BYTES/.test(hybridPerformance) &&
          /CONTEXT_WORKER_IPC_MAX_BYTES/.test(hybridPerformance) &&
          /eligibleCount: 9_999/.test(hybridPerformance) &&
          /installRelationFanout\(db, 320\)/.test(hybridPerformance) &&
          /relationCandidateCount/.test(hybridPerformance) &&
          (hybridPerformance.match(/pool\.recheck\(/g)?.length ?? 0) === 2 &&
          /rechecks\.durationMs\)\.toBeLessThan\(500\)/.test(hybridPerformance),
      },
      rerankerContract: {
        migration:
          /model_role TEXT NOT NULL CHECK \(model_role IN \('LLM', 'EMBEDDING', 'RERANKER'\)\)/.test(rerankerMigration) &&
          /rerank_state TEXT NOT NULL/.test(rerankerMigration) &&
          /UNAVAILABLE_HISTORICAL/.test(rerankerMigration) &&
          /schema_version = 24/.test(rerankerMigration),
        exactGrantAndEligibilityFence:
          /exactEligibleDataUseGrant\(eligibility\)/.test(rerankerStage) &&
          (rerankerStage.match(/this\.recheck\(input\.recheckEligibility\)/g)?.length ?? 0) === 2 &&
          /kind: z\.literal\('RECHECK'\)/.test(retrievalProtocol) &&
          /recheckContextCandidateSelection/.test(retrievalWorker) &&
          /owner\.watermark !== request\.cognitionWatermark/.test(retrievalWorker) &&
          /owner\.context_watermark !== request\.contextWatermark/.test(retrievalWorker) &&
          /exactCandidateRefsEligible/.test(retrievalWorker) &&
          !/selectedAtMs/.test(retrievalProtocol) &&
          /recheckEligibility: \(\) =>/.test(hybridSelector),
        opaqueRemoteContract:
          /postOpenAiCompatibleJson/.test(rerankerAdapter) &&
          /MODEL_IDENTITY_DRIFT/.test(rerankerAdapter) &&
          /returnedAliases\.some\(\(alias\) => !aliases\.has\(alias\)\)/.test(rerankerAdapter) &&
          /right\.relevance_score - left\.relevance_score/.test(rerankerAdapter) &&
          /canonicalJson\(/.test(rerankerReceipt) &&
          /canonicalJson\(/.test(rerankerStage),
        webAndNoFallback:
          /segment: 'reranker'/.test(userControlRoutes) &&
          /role="RERANKER"/.test(settingsPage) &&
          /settingsRerankerGrantRequired/.test(i18nMessages) &&
          /RERANK_MESSAGES\[trace\.rerankState\]/.test(retrievalDegradation) &&
          !/ModelRoleUnavailableCard/.test(settingsPage) &&
          !/provider fallback/i.test(`${rerankerAdapter}\n${rerankerStage}\n${hybridSelector}`),
      },
    };
}
