export function analyzePerformanceAndOfficeRules(sources) {
  const {
    sourceRunner,
    sourcePerformanceRunner,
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
    rootComposition,
    sourceFacade,
    commandRouter,
    durableWorkRunner,
    coreStack,
    coreStackLifecycle,
    parseLibraryOutsideWorker,
    sourceProduction,
  } = sources;
  const concurrentStagingCleanup = new RegExp(
    [
      String.raw`Promise\.all\(\[`,
      String.raw`rm\(paths\.inputPath, \{ force: true \}\), `,
      String.raw`rm\(paths\.outputPath, \{ force: true \}\), `,
      String.raw`rm\(paths\.locatorPath, \{ force: true \}\)\]\)`,
    ].join(''),
  );
  const concurrentWindowsStagingCleanup = new RegExp(
    [
      String.raw`Promise\.all\(\[\s*`,
      String.raw`rm\(paths\.inputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS\),\s*`,
      String.raw`rm\(paths\.outputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS\),\s*`,
      String.raw`rm\(paths\.locatorPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS\),?\s*\]\)`,
    ].join(''),
  );
  const baselineCascadeConfirmBudget = new RegExp(
    [
      String.raw`BASELINE_SOURCE_PERFORMANCE_BUDGETS[\s\S]{0,1600}cascadeConfirm:\s*\{\s*`,
      String.raw`p95:\s*1_300,\s*p99:\s*1_600,\s*max:\s*1_800,[^\n]*lag:\s*800,\s*response:\s*64 \* 1024`,
    ].join(''),
  );
  const sourceBudgetFragments = [
    'import: { p95: 1_500, p99: 2_000, max: 2_500, rss: 192 * 1024 * 1024, lag: 75, response: 64 * 1024 }',
    [
      'exactIndex: { p95: 45_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, ',
      'lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 }',
    ].join(''),
    [
      'sources: { p95: 45_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, ',
      'lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 }',
    ].join(''),
    [
      'joint: { p95: 60_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, ',
      'lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 }',
    ].join(''),
    'quote: { p95: 100 * 1.2, p99: 200 * 1.2, max: 350 * 1.2, rss: 64 * 1024 * 1024 * 1.2, lag: 25 * 1.2, response: 16 * 1024 }',
    'cascadePreview: { p95: 1_500, p99: 2_500, max: 3_000, rss: 256 * 1024 * 1024, lag: 75, response: 256 * 1024 }',
    'cascadeConfirm: { p95: 1_300, p99: 1_600, max: 1_800, rss: 192 * 1024 * 1024, lag: 800, response: 64 * 1024 }',
    'cascadeSafety: { candidateOverflowMaxMs: 500, receiptOverflowMaxMs: 500, previewPageMaxBytes: 256 * 1024, rejectionMaxBytes: 64 * 1024 }',
    'import: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.import, lag: 150 }',
    'exactIndex: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.exactIndex, lag: 75 * 1.2, bindMax: 2_500 * 1.2 }',
    'sources: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.sources, p95: 50_000 * 1.2, lag: 75 * 1.2, bindMax: 2_500 * 1.2 }',
    'joint: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.joint, lag: 75 * 1.2, bindMax: 2_500 * 1.2 }',
    'quote: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.quote, p95: 220 * 1.2, p99: 250 * 1.2, max: 400 * 1.2, rss: 80 * 1024 * 1024 * 1.2, lag: 35 * 1.2 }',
    'cascadePreview: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadePreview, lag: 150 }',
    'cascadeConfirm: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadeConfirm, p95: 2_500, p99: 2_600, max: 2_800, lag: 1_600 }',
    'cascadeSafety: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadeSafety, candidateOverflowMaxMs: 600 }',
  ];
  return {
    runnerCases:
      sourceRunner === 'pnpm build && node scripts/run-p1-global-source-performance.mjs' &&
      /for \(const performanceCase of \['source', 'cascade'\]\)/.test(sourcePerformanceRunner) &&
      (sourcePerformanceRunner.match(/performance\/p1-global-source\.test\.ts/g)?.length ?? 0) === 1 &&
      /env: \{ \.\.\.process\.env, SAPILUME_SOURCE_PERFORMANCE_CASE: performanceCase \}/.test(sourcePerformanceRunner) &&
      /let exitCode = 0;/.test(sourcePerformanceRunner) &&
      /if \(result\.status !== 0\) exitCode = result\.status \?\? 1;/.test(sourcePerformanceRunner) &&
      /\}\s*process\.exitCode = exitCode;/.test(sourcePerformanceRunner) &&
      !/process\.exit\(/.test(sourcePerformanceRunner),
    runnerTitleFilter: /(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(`${sourceRunner}\n${sourcePerformanceRunner}`),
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
    mutationProof: /DELETE FROM se_exact_quote_index/.test(sourcePerformance) && /DROP INDEX cg_revision_evidence_source_basis/.test(sourcePerformance),
    cascadeConfirmGate:
      baselineCascadeConfirmBudget.test(sourcePerformance) &&
      /WINDOWS_SOURCE_PERFORMANCE_BUDGETS[\s\S]{0,1000}cascadeConfirm:\s*\{[^\n]*p95:\s*2_500,\s*p99:\s*2_600,\s*max:\s*2_800,\s*lag:\s*1_600/.test(
        sourcePerformance,
      ) &&
      /process\.platform === 'win32' \? WINDOWS_SOURCE_PERFORMANCE_BUDGETS : BASELINE_SOURCE_PERFORMANCE_BUDGETS/.test(sourcePerformance) &&
      /expectLatency\('10k cascade confirm \(production HTTP\)', confirmMetrics, SOURCE_PERFORMANCE_BUDGETS\.cascadeConfirm\)/.test(sourcePerformance) &&
      /SOURCE_PERFORMANCE_BUDGET_RATIONALE/.test(sourcePerformance) &&
      !/reportLatency\('10k cascade confirm/.test(sourcePerformance),
    platformBudgetGate:
      sourceBudgetFragments.every((fragment) => sourcePerformance.replace(/\s+/gu, '').replaceAll(',}', '}').includes(fragment.replace(/\s+/gu, ''))) &&
      /P1 global Source performance budgets:/.test(sourcePerformance) &&
      /platform: process\.platform/.test(sourcePerformance) &&
      /arch: process\.arch/.test(sourcePerformance),
    completeMetricEvidence:
      /maxBindMs/.test(sourcePerformance) &&
      /expect\.soft\(result\.maxBindMs/.test(sourcePerformance) &&
      /for \(const \[label, warmups\] of \[\s*\['cold', 0\],\s*\['hot', 3\],?\s*\] as const\)/.test(sourcePerformance) &&
      /const metrics = await measureIsolatedImports\(tenMiBParagraphCorpus\(\), warmups\)/.test(sourcePerformance) &&
      /expect\.soft\(metrics\.maxHealthLatencyMs/.test(sourcePerformance) &&
      /expect\.soft\(percentile\(gardenSamples/.test(sourcePerformance) &&
      /Source cascade safety metrics:/.test(sourcePerformance) &&
      /SOURCE_PERFORMANCE_BUDGETS\.cascadeSafety\.candidateOverflowMaxMs/.test(sourcePerformance) &&
      /SOURCE_PERFORMANCE_BUDGETS\.cascadeSafety\.receiptOverflowMaxMs/.test(sourcePerformance) &&
      /SOURCE_PERFORMANCE_BUDGETS\.cascadeSafety\.previewPageMaxBytes/.test(sourcePerformance) &&
      /SOURCE_PERFORMANCE_BUDGETS\.cascadeSafety\.rejectionMaxBytes/.test(sourcePerformance) &&
      !/expect(?:\.soft)?\(core\.bindMs/.test(sourcePerformance),
    byteOwner:
      !/\bcanonicalText\b/.test(sourceProduction) &&
      /const canonical = input\.canonicalBytes;/.test(fileCommit) &&
      /this\.repository\.insertEvidenceSpans\(\s*prepared\.spans\.map/.test(fileCommit) &&
      !/prepared\.spans\.(?:map|forEach)\([^\n]*insertEvidenceSpans\(\[/.test(fileCommit),
    exactQuoteOwner: (() => {
      const exactQuoteMethod = sourceFacade.match(/(?:^|\n)  async resolveExactQuote\([\s\S]*?\n  \}/u)?.[0] ?? '';
      const deadlineYield = new RegExp(
        [
          'if \\(this\\.exactQuoteTimerTurn !== null && nowMs >= this\\.exactQuoteTimerTurnDeadlineMs\\) \\{[\\s\\S]{0,240}',
          'await this\\.exactQuoteTimerTurn;[\\s\\S]{0,360}',
          'this\\.exactQuoteTimerTurnDeadlineMs = performance\\.now\\(\\) \\+ EXACT_QUOTE_TIMER_TURN_BUDGET_MS;',
        ].join(''),
      );
      return (
        !/resolveExactQuoteScan|scanExactQuote|findExactQuoteCandidatesByScan/.test(sourceProduction) &&
        /SMALL_BATCH_RECEIPTS = 64/.test(sourceProduction) &&
        /SMALL_BATCH_PAYLOAD_BYTES = 96 \* 1024/.test(sourceProduction) &&
        /EXACT_QUOTE_TIMER_TURN_BUDGET_MS = 8/.test(sourceFacade) &&
        deadlineYield.test(exactQuoteMethod) &&
        /this\.exactQuoteTimerTurn = scheduler\.wait\(0\)\.then\(\(\) => \{\s*this\.exactQuoteTimerTurn = null;\s*\}\)/.test(exactQuoteMethod) &&
        !/scheduler\.yield\(\)/.test(exactQuoteMethod)
      );
    })(),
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
        /createOfficeParseWorkerPool\(deps\.requestedDataDir\)/.test(coreStack) &&
        /if \(process\.platform !== 'win32'\) return new OfficeParseWorkerPool\(\{ tempDir: join\(dataDir, 'office-parse-staging'\) \}\);/.test(
          officeComposition,
        ) &&
        /return new WindowsOfficeParseWorkerPool\(\{/.test(officeComposition) &&
        /sandbox: \{/.test(officeComposition) &&
        /secureNativeFiles\.createWindowsOfficeSandboxProfile/.test(officeComposition) &&
        /secureNativeFiles\.assertWindowsOfficeSandboxWorkspace/.test(officeComposition) &&
        /secureNativeFiles\.pinWindowsOfficeSandboxProcess/.test(officeComposition) &&
        /secureNativeFiles\.settleWindowsOfficeSandboxProcess/.test(officeComposition) &&
        /secureNativeFiles\.terminateWindowsOfficeSandboxProcess/.test(officeComposition) &&
        /secureNativeFiles\.deleteWindowsOfficeSandboxProfile/.test(officeComposition) &&
        /officeWorkerLaunch\(this\.entryPath, stagingDir/.test(officePool) &&
        !/win32|WindowsOffice|windows-office|secure-native/.test(officePool) &&
        /windowsOfficeWorkerLaunch\(\{/.test(officeWindowsPool) &&
        /launcherPath: this\.options\.sandbox\.launcherPath/.test(officeWindowsPool) &&
        /profileName: this\.artifactOwner\.active!\.profileName/.test(officeWindowsPool) &&
        /'--permission'/.test(officeSandbox) &&
        /macosProfile/.test(officeSandbox) &&
        /\/usr\/bin\/sandbox-exec/.test(officeSandbox) &&
        /\(deny network\*\)/.test(officeSandbox) &&
        /--allow-fs-read=/.test(officeSandbox) &&
        /--allow-fs-write=/.test(officeSandbox) &&
        /SAPILUME_OFFICE_STAGING_DIR/.test(officeSandbox) &&
        !/--allow-(?:net|addons|ffi|child-process|worker|wasi)/.test(officeSandbox) &&
        /execPath: input\.launcherPath/.test(officeWindowsSandbox) &&
        /execArgv: \[input\.profileName, input\.stagingDir, input\.nodePath, \.\.\.permissions\]/.test(officeWindowsSandbox) &&
        /'--preserve-symlinks'/.test(officeWindowsSandbox) &&
        /'--preserve-symlinks-main'/.test(officeWindowsSandbox) &&
        /'--permission'/.test(officeWindowsSandbox) &&
        !/--allow-(?:net|addons|ffi|child-process|worker|wasi)/.test(officeWindowsSandbox) &&
        /PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES/.test(officeWindowsLauncher) &&
        /PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT/.test(officeWindowsLauncher) &&
        /TokenIsLessPrivilegedAppContainer/.test(officeWindowsLauncher) &&
        /exact_app_container_sid/.test(officeWindowsLauncher) &&
        /exact_capabilities/.test(officeWindowsLauncher) &&
        /S-1-15-2-1/.test(officeWindowsLauncher) &&
        /S-1-15-2-2/.test(officeWindowsLauncher) &&
        /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/.test(officeWindowsLauncher) &&
        /registryRead/.test(officeWindowsLauncher) &&
        /lpacCom/.test(officeWindowsLauncher) &&
        !/(?:internetClient|internetClientServer|privateNetworkClientServer)/.test(officeWindowsLauncher) &&
        /CreateAppContainerProfile/.test(officeWindowsProfile) &&
        /WINDOWS_OFFICE_SANDBOX_PROFILE_EXISTS/.test(officeWindowsProfile),
      boundedStaging:
        /flag: 'wx'/.test(officePool) &&
        concurrentStagingCleanup.test(officePool) &&
        /readUtf8RegularFileNoFollow\(paths\.outputPath, OFFICE_CANONICAL_MAX_BYTES\)/.test(officePool) &&
        /readUtf8RegularFileNoFollow\(paths\.locatorPath, OFFICE_LOCATOR_MAX_BYTES\)/.test(officePool) &&
        /pending\.reject\(failure\);\s*this\.fail\(slot, failure\)/.test(officePool) &&
        /SAPILUME_OFFICE_LOCATOR_MAX_BYTES/.test(officePool) &&
        /SAPILUME_OFFICE_PDFJS_INLINE_WORKER/.test(officePool) &&
        /lines\.length > OFFICE_LOCATOR_MAX_COUNT/.test(officePool) &&
        !/process\.platform/.test(officePool) &&
        /flag: 'wx'/.test(officeWindowsPool) &&
        concurrentWindowsStagingCleanup.test(officeWindowsPool) &&
        /readUtf8RegularFileNoFollow\(paths\.outputPath, OFFICE_CANONICAL_MAX_BYTES\)/.test(officeWindowsPool) &&
        /readUtf8RegularFileNoFollow\(paths\.locatorPath, OFFICE_LOCATOR_MAX_BYTES\)/.test(officeWindowsPool) &&
        /OFFICE_LOCATOR_MAX_BYTES = 64 \* 1024 \* 1024/.test(officeProtocol) &&
        /inputSha256/.test(officeProtocol) &&
        !/originalBytes\b/.test(officeProtocol),
      deadlineBreakerAndMemory:
        /OFFICE_WORKER_DEADLINE_MS = 30_000/.test(officeProtocol) &&
        /private static readonly SIGKILL_GRACE_MS = 100/.test(officePool) &&
        /SIGTERM/.test(officePool) &&
        /SIGKILL/.test(officePool) &&
        /replenishmentBlocked/.test(officePool) &&
        !/startupTimedOut|waitForWindowsOfficeChildClose|closeDeadlineMs|process\.platform/.test(officePool) &&
        /--max-old-space-size/.test(officeSandbox) &&
        /LANG: 'C'/.test(officeSandbox) &&
        /this\.startupDeadlineMs = options\.startupDeadlineMs \?\? 5_000/.test(officeWindowsPool) &&
        /this\.closeDeadlineMs = options\.closeDeadlineMs \?\? 5_000/.test(officeWindowsPool) &&
        /waitForExactChildClose\(child\.settlement, this\.closeDeadlineMs\)/.test(officeWindowsPool) &&
        /startupTimedOut\(slot: WorkerSlot\)/.test(officeWindowsPool) &&
        /pending\.reject\(failure\);\s*this\.fail\(slot, failure\)/.test(officeWindowsPool) &&
        /const SIGKILL_GRACE_MS = 100/.test(officeWindowsPool) &&
        /owner\.terminateLauncher\(child\.settlement\.launcher\.handle, profileName\)/.test(officeWindowsPool) &&
        /SIGKILL/.test(officeWindowsPool) &&
        /replenishmentBlocked/.test(officeWindowsPool) &&
        /--max-old-space-size/.test(officeWindowsSandbox) &&
        /LANG: 'C'/.test(officeWindowsSandbox),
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
  };
}

export function analyzeSourceOwnerRules(sources) {
  const {
    files,
    fileCommit,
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
    serverSource,
    lifecycleContract,
    gardenSummary,
    sourceFacade,
    coreStack,
  } = sources;
  return {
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
        /const parent = anchor\.parent\(file\.parent\)/.test(directoryEngine) &&
        /anchor\.valid\(\)/.test(directoryEngine) &&
        /finally\s*\{\s*anchor\.close\(\)/.test(directoryEngine) &&
        /new DirectoryScanAnchor\(root\)/.test(directoryFs) &&
        /normalize\('NFC'\)/.test(directoryFs) &&
        /seenInodes/.test(directoryFs) &&
        /readonly directorySync: SourceDirectorySync/.test(sourceFacade) &&
        /ownerWorkRegistry\.register\((?:input\.)?sourceEvidence\.directorySync\)/.test(coreStack) &&
        /buildSourceDirectorySync\(\{/.test(coreStack) &&
        /exactDataUseScope\(\{ binding: request\.bindingId \}\)/.test(directoryComposition),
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
        const mutatingCallPattern = new RegExp(
          [
            '(?:authorizeBindAndScan|requestDirectoryScan|retireDirectoryBinding|previewDirectoryBinding',
            '|activityLog\\.record|\\.grantUse|\\.revokeGrant|\\.bindDirectory|upsertDirectoryEntry',
            '|deleteDirectoryEntry|insertDirectoryBinding|insertDirectoryScanOperation)\\(',
          ].join(''),
          'g',
        );
        const mutatingCalls = [...directoryRoutes.matchAll(mutatingCallPattern)];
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
  };
}

export function analyzeHistoryAndExportRules(sources) {
  const {
    files,
    fileCommit,
    officeContract,
    sourcesPage,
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
    rootComposition,
    serverSource,
    sourceFacade,
    dataLifecycleOwner,
    coreStack,
    historyComposition,
  } = sources;
  return {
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
        /let revisionOrigin: 'LIVE' \| 'PORTABLE_RESTORE'/.test(fileCommit) &&
        /revisionOrigin = 'LIVE'/.test(fileCommit) &&
        /\(\{ fileOriginId, revisionOrigin, portableOriginId \} = provenance\)/.test(fileCommit) &&
        /origin: revisionOrigin/.test(fileCommit) &&
        /row\.origin === 'LIVE'/.test(files['apps/core/src/gateway/local-agent-gateway/connector-inbox-drainer.ts'] ?? ''),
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
        /ownerWorkRegistry\.register\((?:input\.)?sourceEvidence\.conversationHistory\)/.test(coreStack) &&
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
            /conversation:\s*z\s*\.object/.test(sourcesWireContract) &&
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
        const mutatingCalls = [...exportRoutes.matchAll(/(?:\.createPreview|\.start|\.cancel)\(/g)];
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
  };
}
