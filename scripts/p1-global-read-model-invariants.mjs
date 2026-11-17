import { performanceBrowserCoreScope, performanceStartupCleanup } from './p1-global-performance-runtime.mjs';

function completePerformanceChain(runner, scripts, nestedChildren = []) {
  const commands = runner
    .split(' && ')
    .map((command) => command.trim())
    .filter(Boolean);
  if (commands.shift() !== 'node scripts/check-root-test-prerequisites.mjs performance') return false;
  const names = commands.map((command) => /^pnpm (test:performance:[a-z0-9:-]+)$/u.exec(command)?.[1]);
  const nested = new Set(nestedChildren);
  const comparisonOnly = 'test:performance:core-chain';
  if (scripts[comparisonOnly] !== undefined && scripts[comparisonOnly] !== 'node scripts/benchmark-core-chain.mjs') return false;
  const required = [
    'test:performance:p1-global',
    ...Object.keys(scripts).filter((name) => /^test:performance:(?!p1-global(?::|$))[a-z0-9:-]+$/u.test(name) && !nested.has(name) && name !== comparisonOnly),
  ];
  return (
    names.every((name) => name !== undefined && typeof scripts[name] === 'string') &&
    new Set(names).size === names.length &&
    names.length === required.length &&
    required.every((name) => names.includes(name))
  );
}

function exactProjectionOwner(files) {
  const store = files['apps/core/src/support/read-models/read-model-store.ts'] ?? '';
  const maintenance = files['apps/core/src/support/read-models/read-model-maintenance.ts'] ?? '';
  const strategy = files['apps/core/src/composition/read-model-publication.ts'] ?? '';
  const windowsStrategy = files['apps/core/src/composition/windows-read-model-publication.ts'] ?? '';
  const hiveProjection = files['apps/core/src/support/read-models/cognition-hive-read-model.ts'] ?? '';
  const readModelStack = files['apps/core/src/composition/read-model-stack.ts'] ?? '';
  const coreStack = files['apps/core/src/composition/core-stack.ts'] ?? '';
  const runner = files['apps/core/src/support/durable-work/durable-work-runner.ts'] ?? '';
  const ownerComposition = files['apps/core/src/composition/core-stack-owner-work.ts'] ?? '';
  const productionFiles = Object.entries(files).filter(
    ([path]) => /^apps\/core\/src\/.+\.ts$/u.test(path) && !/\.(?:test|spec)\.ts$/u.test(path) && !path.includes('/test-support/'),
  );
  const productionSources = productionFiles.map(([, fileSource]) => fileSource).join('\n');
  const projectionStateWriters = productionFiles
    .filter(([, fileSource]) =>
      /\b(?:INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+app_projection_(?:work_receipts|watermarks)\b/iu.test(fileSource),
    )
    .map(([path]) => path);
  const hiveCellWriters = productionFiles.filter(([, fileSource]) => /INSERT\s+INTO\s+app_cognition_hive_cells\b/iu.test(fileSource)).map(([path]) => path);
  const projectionStateWriterOwners = new Set([
    'apps/core/src/support/read-models/read-model-store.ts',
    'apps/core/src/adapters/sqlite/backup-restore-support.ts',
  ]);
  const durableRunnerConstructors = productionFiles.filter(([, fileSource]) => fileSource.includes('new DurableWorkRunner(')).map(([path]) => path);
  const removedSecondOwners = [
    'apps/core/src/composition/durable-work-runner-factory.ts',
    'apps/core/src/composition/windows-durable-work-runner.ts',
    'apps/core/src/support/durable-work/windows-durable-work-continuation-owner.ts',
    'apps/core/src/support/read-models/read-model-owner-store.ts',
    'apps/core/src/support/read-models/read-model-maintenance-contract.ts',
    'apps/core/src/support/read-models/read-model-receipt-publication.ts',
    'apps/core/src/support/read-models/windows-read-model-store.ts',
    'apps/core/src/support/read-models/windows-read-model-maintenance.ts',
    'apps/core/src/support/read-models/windows-read-model-projection-epoch-store.ts',
    'apps/core/src/support/read-models/windows-read-model-projection-policy.ts',
    'apps/core/src/support/read-models/windows-read-model-projection-sql.ts',
    'apps/core/src/support/read-models/windows-read-model-state-integrity.ts',
  ];
  return (
    store.includes('return this.db.transaction(() => {') &&
    store.includes('claimDue(nowMs: number') &&
    store.includes('recoverExpiredClaims(nowMs: number') &&
    store.includes('this.advanceAppliedWatermark(space);') &&
    store.includes('INDEXED BY app_projection_work_space_due') &&
    !store.includes('this.db.inTransaction') &&
    !/Windows|Epoch|Continuation/u.test(store) &&
    !/nextScheduledDueAtMs|observeScheduledDueAt|readNextScheduledDueAtMs/u.test(store) &&
    maintenance.includes('export const READ_MODEL_RECEIPT_BATCH_LIMITS = Object.freeze({') &&
    maintenance.includes('this.dependencies.receiptBatchLimits ?? READ_MODEL_RECEIPT_BATCH_LIMITS') &&
    maintenance.includes('this.dependencies.store.completeBatch(batch, nowMs, (receipts) => {') &&
    maintenance.includes('this.dependencies.hive.applyCognitions(cognitionIds, nowMs);') &&
    maintenance.includes('this.dependencies.garden.applyCognitions(cognitionIds, nowMs);') &&
    !/process\.platform|Windows|Epoch|Continuation/u.test(maintenance) &&
    strategy.includes('export interface ReadModelPublicationStrategy') &&
    strategy.includes('readonly sourceSelection: SourceLibrarySelection;') &&
    strategy.includes('readonly hiveCellWrite: HiveCellWriteStrategy;') &&
    strategy.includes('readonly receiptBatchLimits: ReadModelReceiptBatchLimits;') &&
    strategy.includes('hiveCellWrite: baselineHiveCellWriteStrategy') &&
    strategy.includes('receiptBatchLimits: READ_MODEL_RECEIPT_BATCH_LIMITS') &&
    !/createStore|createMaintenance|process\.platform|windows-read-model|hiveCellWriter|HiveCellProjectionWriter/u.test(strategy) &&
    hiveProjection.includes('baselineHiveCellWriteStrategy') &&
    hiveProjection.includes('batchSize: 1_000') &&
    hiveProjection.includes("encoding: 'json'") &&
    hiveProjection.includes('HIVE_CELL_WRITE_STRATEGY_INVALID') &&
    hiveProjection.includes('HIVE_VALUES_MAX_BATCH_SIZE') &&
    hiveProjection.includes('!Number.isSafeInteger(cellWrite.batchSize)') &&
    hiveProjection.includes('INSERT INTO app_cognition_hive_cells') &&
    hiveProjection.includes('FROM json_each(?) WHERE 1') &&
    hiveProjection.includes('this.db.run(') &&
    !/hiveCellWriter|HiveCellProjectionWriter/u.test(hiveProjection) &&
    windowsStrategy.includes('sources: 192') &&
    windowsStrategy.includes('workshop: 128') &&
    windowsStrategy.includes('hive: 2_000') &&
    windowsStrategy.includes('garden: 960') &&
    windowsStrategy.includes('batchSize: 1_500') &&
    windowsStrategy.includes("encoding: 'values'") &&
    windowsStrategy.includes('export const windowsReadModelPublication: ReadModelPublicationStrategy') &&
    !/process\.platform|WindowsReadModel|Epoch|Continuation|createStore|createMaintenance|INSERT INTO|app_cognition_hive_cells|db\.run|runMany/u.test(
      windowsStrategy,
    ) &&
    readModelStack.includes('readModelMaintenance: new ReadModelMaintenance({') &&
    readModelStack.includes('new CognitionHiveReadModel(input.database, input.publication.hiveCellWrite)') &&
    readModelStack.includes('receiptBatchLimits: input.publication.receiptBatchLimits') &&
    coreStack.includes('const readModelStore = new ReadModelStore(database);') &&
    ownerComposition.includes('const durableWorkRunner = new DurableWorkRunner({') &&
    durableRunnerConstructors.length === 1 &&
    durableRunnerConstructors[0] === 'apps/core/src/composition/core-stack-owner-work.ts' &&
    !/process\.platform|AsyncLocalStorage|Continuation|DURABLE_WORK_STOP_TIMEOUT/u.test(runner) &&
    !/protected (?:suspendClaimAdmission|resumeClaimAdmission|stopAdmission|yieldMaintenanceParticipant)/u.test(runner) &&
    (productionSources.match(/export class ReadModelStore\b/gu)?.length ?? 0) === 1 &&
    (productionSources.match(/export class ReadModelMaintenance\b/gu)?.length ?? 0) === 1 &&
    !/\b(?:ReadModelOwnerStore|ReadModelMaintenanceOwner|WindowsReadModelStore|WindowsReadModelMaintenance|ReadModelProjectionEpochStore)\b/u.test(
      productionSources,
    ) &&
    !productionSources.includes('publishReadModelReceipts') &&
    removedSecondOwners.every((path) => !(path in files)) &&
    projectionStateWriters.every((path) => projectionStateWriterOwners.has(path)) &&
    hiveCellWriters.length === 1 &&
    hiveCellWriters[0] === 'apps/core/src/support/read-models/cognition-hive-read-model.ts' &&
    !/hiveCellWriter|HiveCellProjectionWriter/u.test(productionSources) &&
    !/\bdl_[a-z0-9_]+\b/u.test(store)
  );
}

function analyzeP1R07Contract(files, definition, sourcePerformance) {
  const projectionRunner = definition.scripts?.['test:performance:p1-global:projection'] ?? '';
  const hiveRunner = definition.scripts?.['test:performance:p1-global:hive'] ?? '';
  const startupRetirement = new RegExp(
    String.raw`const retirement = await runtimePlatformPolicy\.retireUncomposedStartup\(database, \{ release: \(\) => undefined \}, null\);` +
      String.raw`\s*failures\.push\(\.\.\.retirement\.failures\);`,
  );
  const projectionPerformance = files['apps/core/performance/p1-global-projection.test.ts'] ?? '';
  const hivePerformance = files['apps/core/performance/p1-global-hive.test.ts'] ?? '';
  const hiveIncremental = files['apps/core/performance/p1-global-hive-incremental.test.ts'] ?? '';
  const sourceCoreProcess = files['apps/core/performance/source-core-process.mjs'] ?? '';
  const performanceRuntime = files['apps/core/performance/read-model-performance-runtime.ts'] ?? '';
  const hiveFixture = files['apps/core/performance/hive-performance-fixture.ts'] ?? '';
  const hiveProjection = files['apps/core/src/support/read-models/cognition-hive-read-model.ts'] ?? '';
  const hiveRoutes = files['apps/core/src/adapters/loopback-http/hive-routes.ts'] ?? '';
  const hiveContract = files['apps/core/src/adapters/loopback-http/contracts/hive.ts'] ?? '';
  const hiveClient = files['apps/control-center/src/api/hive-client.ts'] ?? '';
  const displayCache = files['apps/control-center/src/display-cache/indexed-display-cache.ts'] ?? '';
  const readModelCache = files['apps/control-center/src/display-cache/read-model-cache.ts'] ?? '';
  const sessionState = files['apps/control-center/src/session/session-state.ts'] ?? '';
  const ownersSettledBeforeDigest = new RegExp(
    [
      String.raw`if \(qualityState === 'CURRENT'\) await convergeQualityOwner\(database\);`,
      String.raw`[\s\S]*?history\.advance\(page\.after, page\.rows\);`,
      String.raw`[\s\S]*?return await canonicalHiveOwnerDigest\(database\);`,
    ].join(String.raw`\s*`),
    'u',
  );
  const concurrentClaimCountProof = new RegExp(
    [
      String.raw`expect\(claimMetrics\.map\(\(metric\) => metric\.count\)\)\.toEqual\(`,
      String.raw`Array\.from\(\{ length: CONCURRENT_CLAIM_LOOP_COUNT \},`,
      String.raw`\(\) => CONCURRENT_CLAIM_TARGET_PER_LOOP\)\)`,
    ].join(String.raw`\s*`),
    'u',
  );
  const sourceSamplingSettlement = new RegExp(
    [
      String.raw`elapsedMs = performance\.now\(\) - core\.startedAtMs;`,
      String.raw`\} catch \(error\) \{`,
      String.raw`failures\.push\(error\);`,
      String.raw`throw error;`,
      String.raw`\} finally \{`,
      String.raw`sampling = false;`,
      String.raw`try \{`,
      String.raw`await samplingLoop;`,
      String.raw`\} catch \(error\) \{`,
      String.raw`if \(failures\.length > 0\) \{`,
      String.raw`throw new AggregateError\(\[\.\.\.failures, error\], 'source convergence and RSS sampler both failed'\);`,
      String.raw`\}`,
      String.raw`throw error;`,
    ].join(String.raw`\s*`),
    'u',
  );
  const bindSocketSettlement = new RegExp(
    [
      String.raw`const activeSocket = socket;`,
      String.raw`socket = undefined;`,
      String.raw`if \(process\.platform === 'win32' && activeSocket !== undefined\) \{`,
      String.raw`const closeTimeout = setTimeout\(`,
      String.raw`activeSocket\.once\('close',`,
      String.raw`clearTimeout\(closeTimeout\);`,
      String.raw`activeSocket\.destroy\(\);`,
      String.raw`return;`,
      String.raw`\}`,
      String.raw`activeSocket\?\.destroy\(\);`,
    ].join(String.raw`[\s\S]{0,500}`),
    'u',
  );
  const incrementalRssMeasurementIndex = hiveIncremental.indexOf(
    "expect.soft(metrics.rssBytes, 'incremental Hive RSS').toBeLessThanOrEqual(512 * 1024 * 1024)",
  );
  const incrementalOwnerReferenceIndex = hiveIncremental.indexOf('const reference = openDatabase(referencePath, 5_000);');
  return {
    runners:
      /(?:^|&&\s*)pnpm build(?:\s*&&|$)/.test(projectionRunner) &&
      /performance\/p1-global-projection\.test\.ts/.test(projectionRunner) &&
      (projectionRunner.match(/performance\/p1-global-projection\.test\.ts/g)?.length ?? 0) === 1 &&
      /(?:^|&&\s*)pnpm build(?:\s*&&|$)/.test(hiveRunner) &&
      /performance\/p1-global-hive\.test\.ts/.test(hiveRunner) &&
      (hiveRunner.match(/performance\/p1-global-hive\.test\.ts/g)?.length ?? 0) === 1 &&
      /performance\/p1-global-hive-incremental\.test\.ts/.test(hiveRunner) &&
      (hiveRunner.match(/performance\/p1-global-hive-incremental\.test\.ts/g)?.length ?? 0) === 1 &&
      (hiveRunner.match(/pnpm --filter @sapilume\/core exec vitest run/g)?.length ?? 0) === 2 &&
      !/(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(`${projectionRunner}\n${hiveRunner}`),
    denominator:
      /sourceProjectionRuns/.test(sourcePerformance) &&
      /waitForSourceDerivation\(core, 'sources', run\)/.test(sourcePerformance) &&
      /waitForSourceDerivation\(jointCore, 'joint', 1\)/.test(sourcePerformance) &&
      /const SOURCE_CONVERGENCE_SAMPLES = process\.platform === 'win32' \? 20 : 5;/.test(sourcePerformance) &&
      (sourcePerformance.match(/run <= SOURCE_CONVERGENCE_SAMPLES/g)?.length ?? 0) === 2 &&
      !/300_000|buildCanonicalSourceCorpus/.test(projectionPerformance) &&
      /250_000/.test(projectionPerformance) &&
      /const CONCURRENT_CLAIM_LOOP_COUNT = 4;/.test(projectionPerformance) &&
      /const CONCURRENT_CLAIM_TARGET_PER_LOOP = process\.platform === 'win32' \? 25_000 : 2_500;/.test(projectionPerformance) &&
      /const CONCURRENT_CLAIM_TOTAL = CONCURRENT_CLAIM_LOOP_COUNT \* CONCURRENT_CLAIM_TARGET_PER_LOOP;/.test(projectionPerformance) &&
      /Array\.from\(\{ length: CONCURRENT_CLAIM_LOOP_COUNT \}, \(\) => runClaimLoop\(store, CONCURRENT_CLAIM_TARGET_PER_LOOP\)\)/.test(projectionPerformance) &&
      concurrentClaimCountProof.test(projectionPerformance) &&
      /status = 'processing'`\)\)\.toEqual\(\{[\s\S]{0,80}count: CONCURRENT_CLAIM_TOTAL,/.test(projectionPerformance) &&
      /throughputPerSecond: CONCURRENT_CLAIM_TOTAL \/ \(claimWallMs \/ 1_000\)/.test(projectionPerformance) &&
      /const SERIAL_CLAIM_SAMPLE_TARGET = 400;/.test(projectionPerformance) &&
      /const SERIAL_CLAIM_BATCH_PER_SPACE = 64;/.test(projectionPerformance) &&
      /expect\(serialSamples\.length\)\.toBe\(SERIAL_CLAIM_SAMPLE_TARGET\)/.test(projectionPerformance) &&
      /expect\(serialClaimedReceipts\)\.toBeGreaterThanOrEqual\(SERIAL_CLAIM_MIN_RECEIPTS\)/.test(projectionPerformance) &&
      /runtimePlatformPolicy\.database\.openDatabase\(claimPath, 5_000\)/.test(projectionPerformance) &&
      /runMigrations\(claimDatabase, defaultMigrationsDir\);\s*runtimePlatformPolicy\.startDatabasePublication\(claimDatabase\);/.test(projectionPerformance) &&
      projectionPerformance.includes("if (process.platform === 'darwin') await requireSqliteCheckpointPort(database).drainWriteAheadLogCheckpoint();") &&
      startupRetirement.test(projectionPerformance) &&
      /if \(!claimExecuted\)/.test(projectionPerformance) &&
      /200_000/.test(hivePerformance) &&
      /100_001/.test(hivePerformance) &&
      /const HIVE_COLD_SAMPLES = process\.platform === 'win32' \? 20 : 5;/.test(hivePerformance) &&
      /run <= HIVE_COLD_SAMPLES/.test(hivePerformance) &&
      /run === HIVE_COLD_SAMPLES/.test(hivePerformance) &&
      /const SAMPLES = 30;/.test(hiveIncremental) &&
      /buildCanonicalHiveCorpus\(dataDir, 200_000, 'none', 'CURRENT'\)/.test(hiveIncremental) &&
      /await core\.close\(\);\s*core = null;/.test(hiveIncremental) &&
      /coreRuntimePlatformPolicyFor\(process\.platform === 'win32' \? 'windows' : process\.platform\)\.readModelPublication/.test(hiveIncremental) &&
      /new CognitionHiveReadModel\(database, publication\.hiveCellWrite\)/.test(hiveIncremental) &&
      /receiptBatchLimits: publication\.receiptBatchLimits/.test(hiveIncremental) &&
      hiveIncremental.includes('const baselineRssBytes = readCurrentResidentTree().totalResidentBytes;') &&
      hiveIncremental.includes('rssBytes = Math.max(rssBytes, sample.totalResidentBytes);') &&
      hiveIncremental.includes('const sample = readCurrentResidentTree();') &&
      hiveIncremental.includes('const rssTimer = setInterval(observeRss, 10);') &&
      hiveIncremental.includes("expect(metrics.ownedProcessCount, 'incremental checkpoint child included in memory sampling').toBeGreaterThanOrEqual(2)") &&
      /const metrics = \{[^}]*\brssBytes,/u.test(hiveIncremental) &&
      incrementalRssMeasurementIndex >= 0 &&
      incrementalOwnerReferenceIndex > incrementalRssMeasurementIndex &&
      /elapsedMs = performance\.now\(\) - core\.startedAtMs;\s*} finally \{\s*sampling = false;/.test(hivePerformance) &&
      sourceSamplingSettlement.test(sourcePerformance) &&
      /coreRuntimePlatformPolicyFor\(process\.platform === 'win32' \? 'windows' : process\.platform\)/.test(sourceCoreProcess) &&
      /startCore\(\{ dataDir, port, platform, runtimePlatformPolicy, autoOpen: false/.test(sourceCoreProcess) &&
      bindSocketSettlement.test(performanceRuntime) &&
      /if \(settled\) return;\s*if \(signal\.aborted\)/.test(performanceRuntime) &&
      /child\.off\('message', onMessage\)/.test(performanceRuntime) &&
      ownersSettledBeforeDigest.test(hiveFixture) &&
      hiveFixture.match(/await convergeQualityOwner\(database\)/gu)?.length === 1 &&
      /if \(!executed\)/.test(hivePerformance),
    budgets:
      /exactIndex:\s*\{\s*p95:\s*45_000/.test(sourcePerformance) &&
      /sources:\s*\{\s*p95:\s*45_000/.test(sourcePerformance) &&
      /joint:\s*\{\s*p95:\s*60_000/.test(sourcePerformance) &&
      /expectSourceConvergence\('300k exact-quote index owner regression ceiling', exactIndexRuns, SOURCE_PERFORMANCE_BUDGETS\.exactIndex\)/.test(
        sourcePerformance,
      ) &&
      /expectSourceConvergence\('300k Source owner-receipt to Sources CURRENT', sourceProjectionRuns, SOURCE_PERFORMANCE_BUDGETS\.sources\)/.test(
        sourcePerformance,
      ) &&
      /expectSourceConvergence\('300k Source exact-index and projection linkage', \[joint\], SOURCE_PERFORMANCE_BUDGETS\.joint\)/.test(sourcePerformance) &&
      /p95Ms:\s*5,/.test(projectionPerformance) &&
      /p99Ms:\s*10,/.test(projectionPerformance) &&
      /maxMs:\s*25,/.test(projectionPerformance) &&
      /throughputPerSecond:\s*2_000,/.test(projectionPerformance) &&
      /rssDeltaBytes:\s*128 \* 1024 \* 1024,/.test(projectionPerformance) &&
      /lagP99Ms:\s*25,/.test(projectionPerformance) &&
      /\.\.\.BASELINE_PROJECTION_PERFORMANCE_BUDGETS,[\s\S]{0,80}lagP99Ms:\s*35,/.test(projectionPerformance) &&
      /expect\.soft\(claimResult\.p95[^\n]*PROJECTION_PERFORMANCE_BUDGETS\.p95Ms\)/.test(projectionPerformance) &&
      /expect\.soft\(claimResult\.p99[^\n]*PROJECTION_PERFORMANCE_BUDGETS\.p99Ms\)/.test(projectionPerformance) &&
      /expect\.soft\(claimResult\.max[^\n]*PROJECTION_PERFORMANCE_BUDGETS\.maxMs\)/.test(projectionPerformance) &&
      /expect[\s\S]{0,100}\.soft\(claimResult\.throughputPerSecond[^\n]*PROJECTION_PERFORMANCE_BUDGETS\.throughputPerSecond\)/.test(projectionPerformance) &&
      /expect\.soft\(claimResult\.rssDeltaBytes[^\n]*PROJECTION_PERFORMANCE_BUDGETS\.rssDeltaBytes\)/.test(projectionPerformance) &&
      /expect\.soft\(claimResult\.lagP99Ms[^\n]*PROJECTION_PERFORMANCE_BUDGETS\.lagP99Ms\)/.test(projectionPerformance) &&
      /p95Ms: process\.platform === 'win32' \? 6_000 : 5_000,/.test(hivePerformance) &&
      /lagP99Ms: process\.platform === 'win32' \? 250 : 50,/.test(hivePerformance) &&
      /bindMaxMs: process\.platform === 'win32' \? 3_000 : 1_000/.test(hivePerformance) &&
      /lag: process\.platform === 'win32' \? 100 : 30,/.test(hivePerformance) &&
      /expectLatency\(measurement\.label, measurement\.metrics, HIVE_TILE_BUDGETS\)/.test(hivePerformance) &&
      /expectLatency\('Hive 1-to-100k star tile', starMetrics, HIVE_TILE_BUDGETS\)/.test(hivePerformance) &&
      /maxBindMs: Math\.max\(\.\.\.convergence\.map\(\(metric\) => metric\.bindMs\)\)/.test(hivePerformance) &&
      /expect\.soft\(cold\.p95[^\n]*HIVE_COLD_BUDGETS\.p95Ms\)/.test(hivePerformance) &&
      /expect\.soft\(cold\.maxBindMs[^\n]*HIVE_COLD_BUDGETS\.bindMaxMs\)/.test(hivePerformance) &&
      /expect\.soft\(starConvergence\.bindMs[^\n]*HIVE_COLD_BUDGETS\.bindMaxMs\)/.test(hivePerformance) &&
      /expect\.soft\(metrics\.p95[^\n]*100\)/.test(hiveIncremental) &&
      /expect\.soft\(metrics\.rssBytes[^\n]*512 \* 1024 \* 1024\)/.test(hiveIncremental) &&
      !/expect(?:\.soft)?\(core\.bindMs/.test(hivePerformance) &&
      /response: 2 \* 1024 \* 1024/.test(hivePerformance),
    mutationProof:
      /DROP INDEX app_projection_work_space_due/.test(projectionPerformance) &&
      /canonicalSourceOwnerDigest/.test(sourcePerformance) &&
      /DROP INDEX app_cognition_hive_edges_from/.test(hivePerformance) &&
      /canonicalHiveOwnerDigest\(database\)[\s\S]{0,240}expectedDigest/.test(hiveIncremental),
    production:
      exactProjectionOwner(files) &&
      /forward AS \([\s\S]*ORDER BY edge\.relation_id[\s\S]*reverse AS \([\s\S]*ORDER BY edge\.relation_id/.test(hiveProjection) &&
      /const encode = [\s\S]{0,180}JSON\.stringify\(responseFor\(edgeCount, byteTrimmed\)\)/.test(hiveRoutes) &&
      (hiveRoutes.match(/JSON\.stringify\(/g)?.length ?? 0) === 1 &&
      !/HiveTileResponseSchema\.parse/.test(hiveRoutes) &&
      /export const COGNITION_HIVE_TILE_ROUTE = '\/api\/v1\/cognition-hive\/tiles'/.test(hiveContract) &&
      /return this\.transport\.read\(HiveTileResponseSchema, COGNITION_HIVE_TILE_ROUTE, queryOf\(input\), signal\)/.test(hiveClient) &&
      /permissionGeneration/.test(displayCache) &&
      /deletionGeneration/.test(displayCache) &&
      /async write<T>\(key: DisplayCacheKey, value: T, expectedVersion: number, signal\?: AbortSignal\): Promise<boolean>/.test(displayCache) &&
      /return stored;/.test(displayCache) &&
      /export function sessionCacheRevision[\s\S]{0,240}return \[\s*sessionIdentity\(session\),[\s\S]{0,240}descriptor\.ownerWatermark/.test(sessionState) &&
      /response\.readModel\.readiness !== 'CURRENT'/.test(readModelCache) &&
      new RegExp(
        String.raw`const initialVersion = await displayCache\.version\(signal\);\s*signal\?\.throwIfAborted\(\);` +
          String.raw`\s*if \(await displayCache\.write\(key, response, initialVersion, signal\)\) return;`,
      ).test(readModelCache) &&
      new RegExp(
        String.raw`const version = await displayCache\.version\(signal\);\s*signal\?\.throwIfAborted\(\);` +
          String.raw`\s*const confirmed = await systemClient\.loadSession\(\);\s*signal\?\.throwIfAborted\(\);`,
      ).test(readModelCache) &&
      /const adoptedVersion = await reconcileSessionCache\(confirmed, version, signal\);\s*signal\?\.throwIfAborted\(\);/.test(readModelCache) &&
      /if \(adoptedVersion === null\) return;/.test(readModelCache) &&
      /sessionIdentity\(confirmed\) !== sessionIdentity\(session\)/.test(readModelCache) &&
      /await displayCache\.write\(key, response, adoptedVersion, signal\);/.test(readModelCache) &&
      /sameReadModelDescriptor\(confirmed\.readModels\[space\], response\.readModel\)/.test(readModelCache),
  };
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
  const readModelStore = files['apps/core/src/support/read-models/read-model-store.ts'] ?? '';
  const webRunner = definition.scripts?.['test:performance:p1-global:web'] ?? '';
  const webPerformance = files['tests/performance/p1-global-web.spec.ts'] ?? '';
  const webPerformanceConfig = files['playwright.performance.config.ts'] ?? '';
  const performanceRuntime = files['apps/core/performance/read-model-performance-runtime.ts'] ?? '';
  const sourceCoreProcess = files['apps/core/performance/source-core-process.mjs'] ?? '';
  const platformPerformanceOwner = files['scripts/p2-platform-reliability-gate.mjs'] ?? '';
  const platformPerformancePlan = files['scripts/p2-performance-command-plan.mjs'] ?? '';
  const platformChildren = ['portable', 'lifecycle', 'restore', 'package', 'diagnostics'];
  const nestedPerformanceChildren =
    definition.scripts?.['test:performance:p2-platform-reliability'] === 'node scripts/p2-platform-reliability-gate.mjs performance' &&
    platformPerformanceOwner.includes('P2_PLATFORM_PERFORMANCE_GATE_PLAN') &&
    platformChildren.every((child) => platformPerformancePlan.includes(`gateFile: 'p2-${child}-gate.mjs'`))
      ? platformChildren.map((child) => `test:performance:p2-${child}`)
      : [];
  const browserTransport = files['apps/control-center/src/api/transport.ts'] ?? '';
  const globalReadState = files['apps/control-center/src/display-cache/global-read-state.ts'] ?? '';
  const virtualWindow = files['apps/control-center/src/components/VirtualWindow.tsx'] ?? '';
  const commandResume = files['apps/control-center/src/api/cognition-command-resume.ts'] ?? '';
  const commandError = files['apps/control-center/src/api/command-error.ts'] ?? '';
  const workshopClient = files['apps/control-center/src/api/workshop-client.ts'] ?? '';
  const cognitionInspector = files['apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'] ?? '';
  const sourceInspector = files['apps/control-center/src/features/sources/SourceInspectorContent.tsx'] ?? '';
  const cognitionCommandObservation = files['apps/control-center/src/features/durable-operation-observation.ts'] ?? '';
  const workshopRoutes = files['apps/core/src/adapters/loopback-http/workshop-routes.ts'] ?? '';
  const commandRouter = files['apps/core/src/application/application-command-router.ts'] ?? '';
  const appShell = files['apps/control-center/src/app/AppShell.tsx'] ?? '';
  const hiveCanvas = files['apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'] ?? '';
  const gardenReadModel = files['apps/core/src/support/read-models/garden-summary-read-model.ts'] ?? '';
  const globalDiscovery = files['apps/core/src/support/read-models/global-discovery-read-model.ts'] ?? '';
  const receiptPublication = files['apps/core/src/support/read-models/read-model-maintenance.ts'] ?? '';
  const gardenMigration = files['db/global-migrations/0006_garden_summary_contract.sql'] ?? '';
  const discoveryRoutes = files['apps/core/src/adapters/loopback-http/discovery-routes.ts'] ?? '';
  const gardenExperience = files['apps/control-center/src/features/garden/GardenExperience.tsx'] ?? '';
  const readModelStatus = files['apps/core/src/support/read-models/read-model-status.ts'] ?? '';
  const cognitionOperationStore = files['apps/core/src/adapters/sqlite/cognition-operation-store.ts'] ?? '';
  const cognitionRepository = files['apps/core/src/adapters/sqlite/cognition-repository.ts'] ?? '';
  const cognitionSourceDeletion = files['apps/core/src/adapters/sqlite/cognition-source-deletion-repository.ts'] ?? '';
  const cognitionOrganization = files['apps/core/src/adapters/sqlite/cognition-organization-store.ts'] ?? '';
  const dataUseGrants = files['apps/core/src/adapters/sqlite/data-use-grant-repository.ts'] ?? '';
  const backupRestore = files['apps/core/src/adapters/sqlite/backup-restore-support.ts'] ?? '';
  return {
    p1r07Contract: analyzeP1R07Contract(files, definition, sourcePerformance),
    p1r08Contract: {
      runner:
        webRunner === 'pnpm build && pnpm build:stable-runtime && playwright test --config playwright.performance.config.ts' &&
        /testDir: '\.\/tests\/performance'/.test(webPerformanceConfig) &&
        /workers: 1/.test(webPerformanceConfig),
      denominator:
        /const CORPUS_SIZE = 1_000;/.test(webPerformance) &&
        /const WARMUPS = 3;/.test(webPerformance) &&
        /const SAMPLES = 30;/.test(webPerformance) &&
        /const COLD_STARTUP_SAMPLES = process\.platform === 'win32' \? 20 : 5;/.test(webPerformance) &&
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
        performanceBrowserCoreScope(webPerformance, performanceRuntime) &&
        /waitForDisplayCache/.test(webPerformance) &&
        /new AxeBuilder/.test(webPerformance) &&
        /data-hive-requested-tile/.test(webPerformance) &&
        /data-hive-rendered-tile/.test(webPerformance) &&
        /httpRequest/.test(performanceRuntime) &&
        /hostname: '127\.0\.0\.1'/.test(performanceRuntime) &&
        /host: canonicalHost/.test(performanceRuntime) &&
        performanceStartupCleanup(performanceRuntime) &&
        /EVENT_LOOP_DELAY_RESOLUTION_MS = 10/.test(sourceCoreProcess) &&
        /monitorEventLoopDelay\(\{ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS \}\)/.test(sourceCoreProcess) &&
        /percentile\(99\) \/ 1_000_000 - EVENT_LOOP_DELAY_RESOLUTION_MS/.test(sourceCoreProcess) &&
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
        /return error instanceof ApiCommandError && error\.status >= 400 && error\.status < 500/.test(commandError) &&
        /error instanceof ApiCommandOutcomeUnknown/.test(commandError) &&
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
        completePerformanceChain(defaultPerformanceRunner, definition.scripts ?? {}, nestedPerformanceChildren) &&
        aggregateRunner ===
          [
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
        new RegExp(
          [
            'FROM app_garden_summary AS garden[\\s\\S]*JOIN app_projection_watermarks AS sources',
            " ON sources\\.projection_kind = 'SOURCES'[\\s\\S]*WHERE garden\\.summary_id = 1",
          ].join(''),
        ).test(gardenReadModel) &&
        /return this\.garden\.read\(\)/.test(globalDiscovery) &&
        /receipt\.space === 'garden'/.test(receiptPublication) &&
        /CREATE TABLE app_garden_summary/.test(gardenMigration) &&
        /projection_kind IN \('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN'\)/.test(gardenMigration),
      gardenInterfaceState:
        /readModelStatus\.status\('garden'\)/.test(discoveryRoutes) &&
        /globalReadState/.test(gardenExperience) &&
        /data-read-state=\{readState\.kind\}/.test(gardenExperience) &&
        /displayCacheGeneration:[\s\S]{0,120}own\.displayCacheGeneration \+ sources\.displayCacheGeneration/.test(readModelStatus),
      gardenOwnerFacts:
        /protected recordOperationProjectionChange[\s\S]{0,800}space: 'workshop'[\s\S]{0,500}space: 'garden'/.test(cognitionOperationStore) &&
        /private recordHiveChange[\s\S]{0,900}space: 'hive'[\s\S]{0,600}space: 'garden'/.test(cognitionRepository) &&
        /UPDATE cg_proposals[\s\S]{0,300}RETURNING operation_id[\s\S]{0,300}recordOperationProjectionChange\(changed\.operation_id, changedAtMs\)/.test(
          cognitionRepository,
        ) &&
        /ownerKind: 'COGNITION_OPERATION'[\s\S]{0,350}space: 'garden'[\s\S]{0,120}ownerKind: 'COGNITION_OPERATION'/.test(cognitionSourceDeletion) &&
        /space: 'garden'/.test(cognitionOrganization) &&
        /useKind === 'CONTEXT_DELIVERY'[\s\S]{0,300}space: 'garden'/.test(dataUseGrants) &&
        /else if \(space === 'garden'\)[\s\S]{0,400}garden\.applyOperations[\s\S]{0,300}garden\.applyCognitions/.test(receiptPublication) &&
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
