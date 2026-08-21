function completePerformanceChain(runner, scripts, nestedChildren = []) {
  const commands = runner.split(' && ').map((command) => command.trim()).filter(Boolean);
  const names = commands.map((command) => /^pnpm (test:performance:[a-z0-9:-]+)$/u.exec(command)?.[1]);
  const nested = new Set(nestedChildren);
  const required = [
    'test:performance:p1-global',
    ...Object.keys(scripts).filter(
      (name) => /^test:performance:p2-[a-z0-9:-]+$/u.test(name) && !nested.has(name),
    ),
  ];
  return names.every((name) => name !== undefined && typeof scripts[name] === 'string') &&
    new Set(names).size === names.length &&
    names.length === required.length &&
    required.every((name) => names.includes(name));
}

export function analyzeReadModelContracts(files) {
  let definition = {};
  try {
    definition = JSON.parse(files['package.json'] ?? '{}');
  } catch {
    // Governance reports the malformed package definition separately.
  }
  const sourcePerformance = files['apps/core/performance/p1-global-source.test.ts'] ?? '';
  const aggregateRunner = definition.scripts?.['test:performance:p1-global'] ?? '';
  const defaultPerformanceRunner = definition.scripts?.['test:performance'] ?? '';
  const projectionRunner = definition.scripts?.['test:performance:p1-global:projection'] ?? '';
  const hiveRunner = definition.scripts?.['test:performance:p1-global:hive'] ?? '';
  const projectionPerformance = files['apps/core/performance/p1-global-projection.test.ts'] ?? '';
  const hivePerformance = files['apps/core/performance/p1-global-hive.test.ts'] ?? '';
  const readModelStore = files['apps/core/src/support/read-models/read-model-store.ts'] ?? '';
  const hiveProjection = files[
    'apps/core/src/support/read-models/cognition-hive-read-model.ts'
  ] ?? '';
  const hiveRoutes = files['apps/core/src/adapters/loopback-http/hive-routes.ts'] ?? '';
  const hiveClient = files['apps/control-center/src/api/hive-client.ts'] ?? '';
  const displayCache = files[
    'apps/control-center/src/display-cache/indexed-display-cache.ts'
  ] ?? '';
  const readModelCache = files[
    'apps/control-center/src/display-cache/read-model-cache.ts'
  ] ?? '';
  const webRunner = definition.scripts?.['test:performance:p1-global:web'] ?? '';
  const webPerformance = files['tests/performance/p1-global-web.spec.ts'] ?? '';
  const webPerformanceConfig = files['playwright.performance.config.ts'] ?? '';
  const performanceRuntime = files[
    'apps/core/performance/read-model-performance-runtime.ts'
  ] ?? '';
  const sourceCoreProcess = files['apps/core/performance/source-core-process.mjs'] ?? '';
  const platformPerformanceOwner = files['scripts/p2-platform-reliability-gate.mjs'] ?? '';
  const platformChildren = ['portable', 'lifecycle', 'restore', 'package', 'diagnostics'];
  const nestedPerformanceChildren =
    definition.scripts?.['test:performance:p2-platform-reliability'] ===
      'node scripts/p2-platform-reliability-gate.mjs performance' &&
    platformChildren.every((child) => platformPerformanceOwner.includes(`p2-${child}-gate.mjs`))
      ? platformChildren.map((child) => `test:performance:p2-${child}`)
      : [];
  const browserTransport = files['apps/control-center/src/api/transport.ts'] ?? '';
  const globalReadState = files[
    'apps/control-center/src/display-cache/global-read-state.ts'
  ] ?? '';
  const virtualWindow = files['apps/control-center/src/components/VirtualWindow.tsx'] ?? '';
  const commandResume = files[
    'apps/control-center/src/api/cognition-command-resume.ts'
  ] ?? '';
  const commandError = files['apps/control-center/src/api/command-error.ts'] ?? '';
  const workshopClient = files['apps/control-center/src/api/workshop-client.ts'] ?? '';
  const cognitionInspector = files[
    'apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'
  ] ?? '';
  const sourceInspector = files[
    'apps/control-center/src/features/sources/SourceInspectorContent.tsx'
  ] ?? '';
  const cognitionCommandObservation = files[
    'apps/control-center/src/features/durable-operation-observation.ts'
  ] ?? '';
  const workshopRoutes = files['apps/core/src/adapters/loopback-http/workshop-routes.ts'] ?? '';
  const commandRouter = files['apps/core/src/application/application-command-router.ts'] ?? '';
  const appShell = files['apps/control-center/src/app/AppShell.tsx'] ?? '';
  const hiveCanvas = files[
    'apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'
  ] ?? '';
  const gardenReadModel = files[
    'apps/core/src/support/read-models/garden-summary-read-model.ts'
  ] ?? '';
  const globalDiscovery = files[
    'apps/core/src/support/read-models/global-discovery-read-model.ts'
  ] ?? '';
  const readModelMaintenance = files[
    'apps/core/src/support/read-models/read-model-maintenance.ts'
  ] ?? '';
  const gardenMigration = files['db/global-migrations/0006_garden_summary_contract.sql'] ?? '';
  const discoveryRoutes = files[
    'apps/core/src/adapters/loopback-http/discovery-routes.ts'
  ] ?? '';
  const gardenExperience = files[
    'apps/control-center/src/features/garden/GardenExperience.tsx'
  ] ?? '';
  const readModelStatus = files[
    'apps/core/src/support/read-models/read-model-status.ts'
  ] ?? '';
  const cognitionOperationStore = files[
    'apps/core/src/adapters/sqlite/cognition-operation-store.ts'
  ] ?? '';
  const cognitionRepository = files[
    'apps/core/src/adapters/sqlite/cognition-repository.ts'
  ] ?? '';
  const cognitionSourceDeletion = files[
    'apps/core/src/adapters/sqlite/cognition-source-deletion-repository.ts'
  ] ?? '';
  const cognitionOrganization = files[
    'apps/core/src/adapters/sqlite/cognition-organization-store.ts'
  ] ?? '';
  const dataUseGrants = files[
    'apps/core/src/adapters/sqlite/data-use-grant-repository.ts'
  ] ?? '';
  const backupRestore = files[
    'apps/core/src/adapters/sqlite/backup-restore-support.ts'
  ] ?? '';
  return {
    p1r07Contract: {
      runners:
        /pnpm --filter @sapilume\/core build/.test(projectionRunner) &&
        /performance\/p1-global-projection\.test\.ts/.test(projectionRunner) &&
        (projectionRunner.match(/performance\/p1-global-projection\.test\.ts/g)?.length ?? 0) === 1 &&
        /pnpm --filter @sapilume\/core build/.test(hiveRunner) &&
        /performance\/p1-global-hive\.test\.ts/.test(hiveRunner) &&
        (hiveRunner.match(/performance\/p1-global-hive\.test\.ts/g)?.length ?? 0) === 1 &&
        !/(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(`${projectionRunner}\n${hiveRunner}`),
      denominator:
        /sourceProjectionRuns/.test(sourcePerformance) &&
        /waitForSourceDerivation\(core, 'sources', run\)/.test(sourcePerformance) &&
        /waitForSourceDerivation\(jointCore, 'joint', 1\)/.test(sourcePerformance) &&
        /for \(let run = 1; run <= 5; run \+= 1\)/.test(sourcePerformance) &&
        !/300_000|buildCanonicalSourceCorpus/.test(projectionPerformance) &&
        /250_000/.test(projectionPerformance) &&
        /Array\.from\(\{ length: 4 \}/.test(projectionPerformance) &&
        /runClaimLoop\(store, 2_500\)/.test(projectionPerformance) &&
        /expect\(claimMetrics\.map\(\(metric\) => metric\.count\)\)\.toEqual\(\[2_500, 2_500, 2_500, 2_500\]\)/.test(
          projectionPerformance,
        ) &&
        /const SERIAL_CLAIM_SAMPLE_TARGET = 400;/.test(projectionPerformance) &&
        /const SERIAL_CLAIM_BATCH_PER_SPACE = 64;/.test(projectionPerformance) &&
        /expect\(serialSamples\.length\)\.toBe\(SERIAL_CLAIM_SAMPLE_TARGET\)/.test(projectionPerformance) &&
        /expect\(serialClaimedReceipts\)\.toBeGreaterThanOrEqual\(SERIAL_CLAIM_MIN_RECEIPTS\)/.test(
          projectionPerformance,
        ) &&
        /if \(!claimExecuted\)/.test(projectionPerformance) &&
        /200_000/.test(hivePerformance) &&
        /100_001/.test(hivePerformance) &&
        /run <= 5/.test(hivePerformance) &&
        /const INCREMENTAL_SAMPLES = 30;/.test(hivePerformance) &&
        /if \(!executed\)/.test(hivePerformance),
      budgets:
        /300k exact-quote index owner regression ceiling[^;]{0,240}p95: 45_000/.test(sourcePerformance) &&
        /300k Source owner-receipt to Sources CURRENT[^;]{0,500}p95: 45_000/.test(sourcePerformance) &&
        /300k Source exact-index and projection linkage[^;]{0,240}p95: 60_000/.test(sourcePerformance) &&
        /claimResult\.p95\)\.toBeLessThanOrEqual\(5\)/.test(projectionPerformance) &&
        /claimResult\.p99\)\.toBeLessThanOrEqual\(10\)/.test(projectionPerformance) &&
        /cold\.p95\)\.toBeLessThanOrEqual\(5_000\)/.test(hivePerformance) &&
        /incremental\.p95\)\.toBeLessThanOrEqual\(100\)/.test(hivePerformance) &&
        /response: 2 \* 1024 \* 1024/.test(hivePerformance),
      mutationProof:
        /DROP INDEX app_projection_work_space_due/.test(projectionPerformance) &&
        /canonicalSourceOwnerDigest/.test(sourcePerformance) &&
        /DROP INDEX app_cognition_hive_edges_from/.test(hivePerformance) &&
        /canonicalHiveOwnerDigest\(database\)[\s\S]{0,240}expectedIncrementalOwnerDigest/.test(
          hivePerformance,
        ),
      production:
        /export const READ_MODEL_CLAIM_DUE_SQL = `[\s\S]*UPDATE app_projection_work_receipts/.test(
          readModelStore,
        ) &&
        /INDEXED BY app_projection_work_space_due/.test(readModelStore) &&
        !/\bdl_[a-z0-9_]+\b/.test(readModelStore) &&
        /forward AS \([\s\S]*ORDER BY edge\.relation_id[\s\S]*reverse AS \([\s\S]*ORDER BY edge\.relation_id/.test(
          hiveProjection,
        ) &&
        /const encode = [\s\S]{0,180}JSON\.stringify\(responseFor\(edgeCount, byteTrimmed\)\)/.test(
          hiveRoutes,
        ) &&
        (hiveRoutes.match(/JSON\.stringify\(/g)?.length ?? 0) === 1 &&
        !/HiveTileResponseSchema\.parse/.test(hiveRoutes) &&
        /return this\.transport\.read\([\s\S]{0,80}HiveTileResponseSchema,[\s\S]{0,80}'\/api\/v1\/cognition-hive\/tiles'/.test(
          hiveClient,
        ) &&
        /permissionGeneration/.test(displayCache) &&
        /deletionGeneration/.test(displayCache) &&
        /sessionCacheRevision/.test(readModelCache) &&
        /response\.readModel\.readiness !== 'CURRENT'/.test(readModelCache),
    },
    p1r08Contract: {
      runner:
        webRunner === 'pnpm build && playwright test --config playwright.performance.config.ts' &&
        /testDir: '\.\/tests\/performance'/.test(webPerformanceConfig) &&
        /workers: 1/.test(webPerformanceConfig),
      denominator:
        /const CORPUS_SIZE = 1_000;/.test(webPerformance) &&
        /const WARMUPS = 3;/.test(webPerformance) &&
        /const SAMPLES = 30;/.test(webPerformance) &&
        /kind: 'sources'/.test(webPerformance) &&
        /kind: 'workshop'/.test(webPerformance) &&
        /kind: 'hive'/.test(webPerformance) &&
        /sampleHivePan/.test(webPerformance) &&
        /virtual lists navigate all 1000 items/.test(webPerformance),
      budgets:
        /sources'[^\n]*p95: 1_500[^\n]*p99: 2_200[^\n]*max: 3_000/.test(webPerformance) &&
        /workshop'[^\n]*p95: 1_500[^\n]*p99: 2_200[^\n]*max: 3_000/.test(webPerformance) &&
        /hive'[^\n]*p95: 2_000[^\n]*p99: 3_000[^\n]*max: 4_000/.test(webPerformance) &&
        /p95: 1_200,[\s\S]{0,80}p99: 1_800,[\s\S]{0,80}max: 2_500/.test(webPerformance) &&
        /p95: 250,[\s\S]{0,80}p99: 500,[\s\S]{0,80}max: 750/.test(webPerformance) &&
        /toBeLessThanOrEqual\(100\)/.test(webPerformance) &&
        /toBeLessThanOrEqual\(2_500\)/.test(webPerformance),
      realPath:
        /buildCanonicalWebCorpus/.test(webPerformance) &&
        /copyFileSync\(baseDatabase/.test(webPerformance) &&
        /startIsolatedCore/.test(webPerformance) &&
        /waitForDisplayCache/.test(webPerformance) &&
        /new AxeBuilder/.test(webPerformance) &&
        /data-hive-requested-tile/.test(webPerformance) &&
        /data-hive-rendered-tile/.test(webPerformance) &&
        /httpRequest/.test(performanceRuntime) &&
        /hostname: '127\.0\.0\.1'/.test(performanceRuntime) &&
        /host: canonicalHost/.test(performanceRuntime) &&
        /catch \(error\) \{[\s\S]{0,120}terminateFailedStartup\(child\)/.test(performanceRuntime) &&
        /EVENT_LOOP_DELAY_RESOLUTION_MS = 10/.test(sourceCoreProcess) &&
        /monitorEventLoopDelay\(\{ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS \}\)/.test(
          sourceCoreProcess,
        ) &&
        /percentile\(99\) \/ 1_000_000 - EVENT_LOOP_DELAY_RESOLUTION_MS/.test(
          sourceCoreProcess,
        ) &&
        !/fetch\(`\$\{origin\}/.test(performanceRuntime),
      production:
        /commandTails = new Map<string, Promise<void>>/.test(browserTransport) &&
        !/\boperationTail\b/.test(browserTransport) &&
        /outcomeMayBeCommitted \? 60_000 : 15_000/.test(browserTransport) &&
        /kind: 'loading'/.test(globalReadState) &&
        /kind: 'ready-data'/.test(globalReadState) &&
        /kind: 'ready-empty'/.test(globalReadState) &&
        /kind: 'updating'/.test(globalReadState) &&
        /kind: 'degraded'/.test(globalReadState) &&
        /kind: 'failed'/.test(globalReadState) &&
        /totalCount/.test(virtualWindow) &&
        /loadToIndex/.test(virtualWindow) &&
        /aria-setsize=\{totalCount\}/.test(virtualWindow) &&
        /sapilume\.cognition-command-resume\.v1/.test(commandResume) &&
        /cognitionCommandReceipt/.test(cognitionInspector) &&
        /observeDurableOperation/.test(cognitionInspector) &&
        /DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS = 60_000/.test(cognitionCommandObservation) &&
        /reason: 'PAGE_HIDDEN'/.test(cognitionCommandObservation) &&
        /reason: 'AUTOMATIC_WINDOW_EXHAUSTED'/.test(cognitionCommandObservation) &&
        /document\.visibilityState !== 'hidden'/.test(cognitionCommandObservation) &&
        /rejectWhen/.test(cognitionCommandObservation) &&
        /commandWasDefinitelyRejected/.test(cognitionInspector) &&
        /cognitionObservationRecheck/.test(cognitionInspector) &&
        /observeDurableOperation/.test(sourceInspector) &&
        /sourceDeleteStatus/.test(sourceInspector) &&
        /document\.visibilityState !== 'hidden'/.test(sourceInspector) &&
        /setObservationCycle/.test(sourceInspector) &&
        !/setInterval/.test(sourceInspector) &&
        /RETRYABLE_COMMAND_STATUS/.test(commandError) &&
        /cognitionCommandReceipt/.test(workshopClient) &&
        /cognition-command-receipts\/:idempotencyKey/.test(workshopRoutes) &&
        /browserCommandReceipt/.test(commandRouter) &&
        !/cognitionCommandStatus/.test(workshopClient) &&
        !/cognition-commands\/:operationId/.test(workshopRoutes) &&
        !/browserCommandStatus/.test(commandRouter) &&
        !/edge\.path\s*\?\?/.test(hiveCanvas) &&
        /writeInspectorDescriptor/.test(appShell) &&
        /discoveryClient\.search/.test(appShell),
    },
    p1r09Contract: {
      aggregateRunner:
        completePerformanceChain(
          defaultPerformanceRunner,
          definition.scripts ?? {},
          nestedPerformanceChildren,
        ) &&
        aggregateRunner === [
          'pnpm test:performance:p1-global:backup-large',
          'pnpm test:performance:p1-global:source',
          'pnpm test:performance:p1-global:context',
          'pnpm test:performance:p1-global:projection',
          'pnpm test:performance:p1-global:hive',
          'pnpm test:performance:p1-global:web',
        ].join(' && '),
      gardenPath:
        /kind: 'garden'/.test(webPerformance) &&
        /api\/v1\/garden-summary/.test(webPerformance) &&
        /FROM app_garden_summary AS garden[\s\S]*JOIN app_projection_watermarks AS sources ON sources\.projection_kind = 'SOURCES'[\s\S]*WHERE garden\.summary_id = 1/.test(gardenReadModel) &&
        /return this\.garden\.read\(\)/.test(globalDiscovery) &&
        /receipt\.space === 'garden'/.test(readModelMaintenance) &&
        /CREATE TABLE app_garden_summary/.test(gardenMigration) &&
        /projection_kind IN \('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN'\)/.test(gardenMigration),
      gardenInterfaceState:
        /readModelStatus\.status\('garden'\)/.test(discoveryRoutes) &&
        /globalReadState/.test(gardenExperience) &&
        /data-read-state=\{readState\.kind\}/.test(gardenExperience) &&
        /displayCacheGeneration:[\s\S]{0,120}own\.displayCacheGeneration \+ sources\.displayCacheGeneration/.test(readModelStatus),
      gardenOwnerFacts:
        /protected recordWorkshopChange[\s\S]{0,800}space: 'workshop'[\s\S]{0,500}space: 'garden'/.test(cognitionOperationStore) &&
        /private recordHiveChange[\s\S]{0,900}space: 'hive'[\s\S]{0,600}space: 'garden'/.test(cognitionRepository) &&
        /UPDATE cg_proposals[\s\S]{0,300}RETURNING operation_id[\s\S]{0,300}recordWorkshopChange\(changed\.operation_id, changedAtMs\)/.test(cognitionRepository) &&
        /ownerKind: 'COGNITION_OPERATION'[\s\S]{0,350}space: 'garden'[\s\S]{0,120}ownerKind: 'COGNITION_OPERATION'/.test(cognitionSourceDeletion) &&
        /space: 'garden'/.test(cognitionOrganization) &&
        /useKind === 'CONTEXT_DELIVERY'[\s\S]{0,300}space: 'garden'/.test(dataUseGrants) &&
        /else if \(space === 'garden'\)[\s\S]{0,400}garden\.applyOperations[\s\S]{0,300}garden\.applyCognitions/.test(readModelMaintenance) &&
        /private readonly garden: GardenSummaryReadModel/.test(globalDiscovery) &&
        !/new GardenSummaryReadModel/.test(globalDiscovery),
      gardenRebuild:
        /VALUES \(1, 0, 0, 0, 0, 0\)/.test(gardenMigration) &&
        /p1r09-garden-operation:/.test(gardenMigration) &&
        /p1r09-garden-cognition:/.test(gardenMigration) &&
        /p1r09-garden-effective:/.test(gardenMigration) &&
        /p1r09-garden-expiry:/.test(gardenMigration) &&
        !/INSERT INTO app_garden_(?:operation|cognition)_contributions[^;]*\bFROM\s+cg_/s.test(gardenMigration) &&
        /DELETE FROM app_garden_operation_contributions/.test(backupRestore) &&
        /DELETE FROM app_garden_cognition_contributions/.test(backupRestore) &&
        /UPDATE app_garden_summary[\s\S]{0,250}forming_operations=0[\s\S]{0,250}active_cognitions=0/.test(backupRestore) &&
        /restore-garden-operation:/.test(backupRestore) &&
        /restore-garden-cognition:/.test(backupRestore) &&
        /restore-garden-effective:/.test(backupRestore) &&
        /restore-garden-expiry:/.test(backupRestore) &&
        /garden_source_count=CASE WHEN projection_kind='SOURCES'[\s\S]{0,180}lifecycle_state='ACTIVE'/.test(backupRestore) &&
        /w\.status='pending'/.test(backupRestore) &&
        /private promoteScheduled[\s\S]*UPDATE app_display_cache_epochs SET epoch = epoch \+ 1/.test(readModelStore),
    },
  };
}
