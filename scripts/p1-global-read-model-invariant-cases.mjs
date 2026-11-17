import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyzeRepository, failures, p1r07Fixture, p1r08Fixture, p1r09Fixture } from './p1-global-invariants-test-support.mjs';

test('P1R-08 binds the actual browser consumer to its current Core lifetime owner', () => {
  const files = p1r08Fixture();
  for (const path of ['tests/performance/p1-global-web.spec.ts', 'apps/core/performance/read-model-performance-runtime.ts']) {
    files[path] = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  }
  assert.deepEqual(failures(files), []);
});

test('P1R-08 rejects bypassed or unawaited scope owners even when old starter tokens remain', () => {
  const browserPath = 'tests/performance/p1-global-web.spec.ts';
  const runtimePath = 'apps/core/performance/read-model-performance-runtime.ts';
  const files = p1r08Fixture();
  for (const path of [browserPath, runtimePath]) files[path] = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const cases = [
    [browserPath, '../../apps/core/performance/read-model-performance-runtime.js', './unrelated-runtime.js'],
    [browserPath, 'new IsolatedCoreScope()', 'new IsolatedCoreScope(fakeStarter)'],
    [browserPath, 'await sampleCores.start(sampleDir)', 'sampleCores.start(sampleDir)'],
    [browserPath, 'await sampleCores.start(sampleDir)', 'await startIsolatedCore(sampleDir)'],
    [browserPath, 'await sampleCores.close(core)', 'sampleCores.close(core)'],
    [browserPath, 'await sampleCores.drain();', '/* await sampleCores.drain(); */'],
    [runtimePath, '= startIsolatedCore) {}', '= unrelatedStarter) {}'],
    [runtimePath, 'const starting = this.startCore(dataDir);', 'const starting = unrelatedStarter(dataDir);'],
    [runtimePath, 'core = await starting;', 'core = fakeCore;'],
    [runtimePath, 'export class IsolatedCoreScope {', 'export class UnrelatedCoreScope {'],
  ];
  for (const [path, before, after] of cases) {
    assert.ok(files[path].includes(before), before);
    const changed = { ...files, [path]: files[path].replace(before, after) + '\n// startIsolatedCore(sampleDir)\n' };
    assert.match(failures(changed).join('\n'), /canonical browser proof/, after);
  }
  const spaced = { ...files, [browserPath]: files[browserPath].replaceAll('await sampleCores.start', 'await /* lifetime owner */\n sampleCores.start') };
  assert.deepEqual(failures(spaced), []);
});

test('P1R-07 mutations fail for runner drift, weakened budgets, missing owner proof and unbounded paths', () => {
  assert.deepEqual(failures(p1r07Fixture()), []);

  const filtered = p1r07Fixture();
  const definition = JSON.parse(filtered['package.json']);
  definition.scripts['test:performance:p1-global:hive'] += ' -t missing';
  filtered['package.json'] = JSON.stringify(definition);
  assert.match(failures(filtered).join('\n'), /runner denominator/);

  const smaller = p1r07Fixture();
  smaller['apps/core/performance/p1-global-hive.test.ts'] = smaller['apps/core/performance/p1-global-hive.test.ts'].replace('200_000', '20_000');
  assert.match(failures(smaller).join('\n'), /runner denominator/);

  const reducedSourceConvergence = p1r07Fixture();
  reducedSourceConvergence['apps/core/performance/p1-global-source.test.ts'] = reducedSourceConvergence[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace("process.platform === 'win32' ? 20 : 5", "process.platform === 'win32' ? 5 : 5");
  assert.match(failures(reducedSourceConvergence).join('\n'), /runner denominator/);

  const reducedHiveCold = p1r07Fixture();
  reducedHiveCold['apps/core/performance/p1-global-hive.test.ts'] = reducedHiveCold['apps/core/performance/p1-global-hive.test.ts'].replace(
    "process.platform === 'win32' ? 20 : 5",
    "process.platform === 'win32' ? 5 : 5",
  );
  assert.match(failures(reducedHiveCold).join('\n'), /runner denominator/);

  const wider = p1r07Fixture();
  wider['apps/core/performance/p1-global-projection.test.ts'] = wider['apps/core/performance/p1-global-projection.test.ts'].replace('p95Ms: 5', 'p95Ms: 50');
  assert.match(failures(wider).join('\n'), /budgets/);

  const widerWindowsLag = p1r07Fixture();
  widerWindowsLag['apps/core/performance/p1-global-projection.test.ts'] = widerWindowsLag['apps/core/performance/p1-global-projection.test.ts'].replace(
    'lagP99Ms: 35',
    'lagP99Ms: 350',
  );
  assert.match(failures(widerWindowsLag).join('\n'), /budgets/);

  const widerWindowsHiveBind = p1r07Fixture();
  widerWindowsHiveBind['apps/core/performance/p1-global-hive.test.ts'] = widerWindowsHiveBind['apps/core/performance/p1-global-hive.test.ts'].replace(
    "bindMaxMs: process.platform === 'win32' ? 3_000 : 1_000",
    "bindMaxMs: process.platform === 'win32' ? 20_000 : 1_000",
  );
  assert.match(failures(widerWindowsHiveBind).join('\n'), /budgets/);

  const widerWindowsHiveColdP95 = p1r07Fixture();
  widerWindowsHiveColdP95['apps/core/performance/p1-global-hive.test.ts'] = widerWindowsHiveColdP95['apps/core/performance/p1-global-hive.test.ts'].replace(
    "p95Ms: process.platform === 'win32' ? 6_000 : 5_000",
    "p95Ms: process.platform === 'win32' ? 60_000 : 5_000",
  );
  assert.match(failures(widerWindowsHiveColdP95).join('\n'), /budgets/);

  const widerBaselineHiveColdP95 = p1r07Fixture();
  widerBaselineHiveColdP95['apps/core/performance/p1-global-hive.test.ts'] = widerBaselineHiveColdP95['apps/core/performance/p1-global-hive.test.ts'].replace(
    "p95Ms: process.platform === 'win32' ? 6_000 : 5_000",
    "p95Ms: process.platform === 'win32' ? 6_000 : 50_000",
  );
  assert.match(failures(widerBaselineHiveColdP95).join('\n'), /budgets/);

  const widerWindowsHiveColdLag = p1r07Fixture();
  widerWindowsHiveColdLag['apps/core/performance/p1-global-hive.test.ts'] = widerWindowsHiveColdLag['apps/core/performance/p1-global-hive.test.ts'].replace(
    "lagP99Ms: process.platform === 'win32' ? 250 : 50",
    "lagP99Ms: process.platform === 'win32' ? 2_000 : 50",
  );
  assert.match(failures(widerWindowsHiveColdLag).join('\n'), /budgets/);

  const widerBaselineHiveColdLag = p1r07Fixture();
  widerBaselineHiveColdLag['apps/core/performance/p1-global-hive.test.ts'] = widerBaselineHiveColdLag['apps/core/performance/p1-global-hive.test.ts'].replace(
    "lagP99Ms: process.platform === 'win32' ? 250 : 50",
    "lagP99Ms: process.platform === 'win32' ? 250 : 500",
  );
  assert.match(failures(widerBaselineHiveColdLag).join('\n'), /budgets/);

  const widerWindowsHiveTileLag = p1r07Fixture();
  widerWindowsHiveTileLag['apps/core/performance/p1-global-hive.test.ts'] = widerWindowsHiveTileLag['apps/core/performance/p1-global-hive.test.ts'].replace(
    "lag: process.platform === 'win32' ? 100 : 30",
    "lag: process.platform === 'win32' ? 1_000 : 30",
  );
  assert.match(failures(widerWindowsHiveTileLag).join('\n'), /budgets/);

  const widerBaselineHiveTileLag = p1r07Fixture();
  widerBaselineHiveTileLag['apps/core/performance/p1-global-hive.test.ts'] = widerBaselineHiveTileLag['apps/core/performance/p1-global-hive.test.ts'].replace(
    "lag: process.platform === 'win32' ? 100 : 30",
    "lag: process.platform === 'win32' ? 100 : 300",
  );
  assert.match(failures(widerBaselineHiveTileLag).join('\n'), /budgets/);

  const perRunHiveBindAssertion = p1r07Fixture();
  perRunHiveBindAssertion['apps/core/performance/p1-global-hive.test.ts'] += '\nexpect.soft(core.bindMs).toBeLessThanOrEqual(2_000);\n';
  assert.match(failures(perRunHiveBindAssertion).join('\n'), /budgets/);

  const missingHiveBindAggregate = p1r07Fixture();
  missingHiveBindAggregate['apps/core/performance/p1-global-hive.test.ts'] = missingHiveBindAggregate['apps/core/performance/p1-global-hive.test.ts'].replace(
    'expect.soft(cold.maxBindMs).toBeLessThanOrEqual(HIVE_COLD_BUDGETS.bindMaxMs);\n',
    '',
  );
  assert.match(failures(missingHiveBindAggregate).join('\n'), /budgets/);

  const bypassedWindowsDatabaseOwner = p1r07Fixture();
  bypassedWindowsDatabaseOwner['apps/core/performance/p1-global-projection.test.ts'] = bypassedWindowsDatabaseOwner[
    'apps/core/performance/p1-global-projection.test.ts'
  ].replace('runtimePlatformPolicy.database.openDatabase', 'openBaselineDatabase');
  assert.match(failures(bypassedWindowsDatabaseOwner).join('\n'), /runner denominator/);

  const shrunkSample = p1r07Fixture();
  shrunkSample['apps/core/performance/p1-global-projection.test.ts'] = shrunkSample['apps/core/performance/p1-global-projection.test.ts'].replace(
    'SERIAL_CLAIM_SAMPLE_TARGET = 400',
    'SERIAL_CLAIM_SAMPLE_TARGET = 40',
  );
  assert.match(failures(shrunkSample).join('\n'), /runner denominator/);

  for (const invalidDenominator of ['25_000', '2_500', "process.platform === 'win32' ? 2_500 : 2_500", "process.platform === 'win32' ? 25_000 : 25_000"]) {
    const changedClaimDenominator = p1r07Fixture();
    changedClaimDenominator['apps/core/performance/p1-global-projection.test.ts'] = changedClaimDenominator[
      'apps/core/performance/p1-global-projection.test.ts'
    ].replace("CONCURRENT_CLAIM_TARGET_PER_LOOP = process.platform === 'win32' ? 25_000 : 2_500", `CONCURRENT_CLAIM_TARGET_PER_LOOP = ${invalidDenominator}`);
    assert.match(failures(changedClaimDenominator).join('\n'), /runner denominator/);
  }

  const desynchronizedProcessingTotal = p1r07Fixture();
  desynchronizedProcessingTotal['apps/core/performance/p1-global-projection.test.ts'] = desynchronizedProcessingTotal[
    'apps/core/performance/p1-global-projection.test.ts'
  ].replace('count: CONCURRENT_CLAIM_TOTAL', 'count: 10_000');
  assert.match(failures(desynchronizedProcessingTotal).join('\n'), /runner denominator/);

  const desynchronizedThroughputTotal = p1r07Fixture();
  desynchronizedThroughputTotal['apps/core/performance/p1-global-projection.test.ts'] = desynchronizedThroughputTotal[
    'apps/core/performance/p1-global-projection.test.ts'
  ].replace('throughputPerSecond: CONCURRENT_CLAIM_TOTAL', 'throughputPerSecond: 10_000');
  assert.match(failures(desynchronizedThroughputTotal).join('\n'), /runner denominator/);

  const droppedConcurrencyProof = p1r07Fixture();
  droppedConcurrencyProof['apps/core/performance/p1-global-projection.test.ts'] = droppedConcurrencyProof[
    'apps/core/performance/p1-global-projection.test.ts'
  ].replace(
    'expect(claimMetrics.map((metric) => metric.count)).toEqual(Array.from({ length: CONCURRENT_CLAIM_LOOP_COUNT }, () => CONCURRENT_CLAIM_TARGET_PER_LOOP));\n',
    '',
  );
  assert.match(failures(droppedConcurrencyProof).join('\n'), /runner denominator/);

  const slowerSources = p1r07Fixture();
  slowerSources['apps/core/performance/p1-global-source.test.ts'] = slowerSources['apps/core/performance/p1-global-source.test.ts'].replace(
    'exactIndex: { p95: 45_000',
    'exactIndex: { p95: 46_000',
  );
  assert.match(failures(slowerSources).join('\n'), /budgets/);

  for (const [before, after] of [
    [
      'runtimePlatformPolicy.startDatabasePublication(claimDatabase);',
      "if (process.platform === 'win32') runtimePlatformPolicy.startDatabasePublication(claimDatabase);",
    ],
    ['await requireSqliteCheckpointPort(database).drainWriteAheadLogCheckpoint();', 'database.close();'],
    ['failures.push(...retirement.failures);', 'database.close();'],
  ]) {
    const incomplete = p1r07Fixture();
    const path = 'apps/core/performance/p1-global-projection.test.ts';
    incomplete[path] = incomplete[path].replace(before, after);
    assert.match(failures(incomplete).join('\n'), /runner denominator/);
  }

  const duplicateSourceCorpus = p1r07Fixture();
  duplicateSourceCorpus['apps/core/performance/p1-global-projection.test.ts'] += '\nawait buildCanonicalSourceCorpus(dataDir, 300_000);\n';
  assert.match(failures(duplicateSourceCorpus).join('\n'), /runner denominator/);

  const ownerFalseGreen = p1r07Fixture();
  ownerFalseGreen['apps/core/performance/p1-global-hive-incremental.test.ts'] = ownerFalseGreen[
    'apps/core/performance/p1-global-hive-incremental.test.ts'
  ].replace('canonicalHiveOwnerDigest(database)', 'canonicalHiveProjectionDigest(database)');
  assert.match(failures(ownerFalseGreen).join('\n'), /owner-integrity proof/);

  const oraclePollutesIncrementalRss = p1r07Fixture();
  oraclePollutesIncrementalRss['apps/core/performance/p1-global-hive-incremental.test.ts'] = oraclePollutesIncrementalRss[
    'apps/core/performance/p1-global-hive-incremental.test.ts'
  ].replace('const reference = openDatabase(referencePath, 5_000);', '');
  oraclePollutesIncrementalRss['apps/core/performance/p1-global-hive-incremental.test.ts'] =
    'const reference = openDatabase(referencePath, 5_000);\n' + oraclePollutesIncrementalRss['apps/core/performance/p1-global-hive-incremental.test.ts'];
  const parentOnly = p1r07Fixture();
  parentOnly['apps/core/performance/p1-global-hive-incremental.test.ts'] = parentOnly['apps/core/performance/p1-global-hive-incremental.test.ts'].replace(
    'rssBytes = Math.max(rssBytes, sample.totalResidentBytes);',
    'rssBytes = Math.max(rssBytes, process.memoryUsage.rss());',
  );
  assert.match(failures(parentOnly).join('\n'), /runner denominator/);
  assert.match(failures(oraclePollutesIncrementalRss).join('\n'), /runner denominator/);

  const crossOwner = p1r07Fixture();
  crossOwner['apps/core/src/support/read-models/read-model-store.ts'] += '\nconst generation = db.get("SELECT * FROM dl_owner_generation_watermarks");\n';
  assert.match(failures(crossOwner).join('\n'), /bounded owner\/cache production path/);

  const missingCanonicalStore = p1r07Fixture();
  missingCanonicalStore['apps/core/src/support/read-models/read-model-store.ts'] = '';
  assert.match(failures(missingCanonicalStore).join('\n'), /bounded owner\/cache production path/);

  const duplicateCanonicalStore = p1r07Fixture();
  duplicateCanonicalStore['apps/core/src/support/read-models/orphan-second-store.ts'] = 'export class ReadModelStore {}\n';
  assert.match(failures(duplicateCanonicalStore).join('\n'), /bounded owner\/cache production path/);

  const orphanWindowsStore = p1r07Fixture();
  orphanWindowsStore['apps/core/src/support/read-models/orphan-windows-store.ts'] = 'export class WindowsReadModelStore {}\n';
  assert.match(failures(orphanWindowsStore).join('\n'), /bounded owner\/cache production path/);

  const duplicateMaintenance = p1r07Fixture();
  duplicateMaintenance['apps/core/src/support/read-models/orphan-maintenance.ts'] = 'export class ReadModelMaintenance {}\n';
  assert.match(failures(duplicateMaintenance).join('\n'), /bounded owner\/cache production path/);

  const revivedEpochOwner = p1r07Fixture();
  revivedEpochOwner['apps/core/src/support/read-models/windows-read-model-projection-epoch-store.ts'] = 'export class ReadModelProjectionEpochStore {}\n';
  assert.match(failures(revivedEpochOwner).join('\n'), /bounded owner\/cache production path/);

  const splitOwnerReceipt = p1r07Fixture();
  splitOwnerReceipt['apps/core/src/support/read-models/read-model-store.ts'] = splitOwnerReceipt[
    'apps/core/src/support/read-models/read-model-store.ts'
  ].replace('return this.db.transaction(() => {', 'return (() => {');
  assert.match(failures(splitOwnerReceipt).join('\n'), /bounded owner\/cache production path/);

  const baselineWatermarkDrift = p1r07Fixture();
  baselineWatermarkDrift['apps/core/src/support/read-models/read-model-store.ts'] = baselineWatermarkDrift[
    'apps/core/src/support/read-models/read-model-store.ts'
  ].replace('this.advanceAppliedWatermark(space);', '');
  assert.match(failures(baselineWatermarkDrift).join('\n'), /bounded owner\/cache production path/);

  const sharedStorePort = p1r07Fixture();
  sharedStorePort['apps/core/src/support/read-models/read-model-owner-store.ts'] = 'export interface ReadModelOwnerStore {}\n';
  assert.match(failures(sharedStorePort).join('\n'), /bounded owner\/cache production path/);

  const widenedWindowsBatch = p1r07Fixture();
  widenedWindowsBatch['apps/core/src/composition/windows-read-model-publication.ts'] = widenedWindowsBatch[
    'apps/core/src/composition/windows-read-model-publication.ts'
  ].replace('sources: 192', 'sources: 256');
  assert.match(failures(widenedWindowsBatch).join('\n'), /bounded owner\/cache production path/);

  const rowByRowCanonicalWriter = p1r07Fixture();
  rowByRowCanonicalWriter['apps/core/src/composition/windows-read-model-publication.ts'] = rowByRowCanonicalWriter[
    'apps/core/src/composition/windows-read-model-publication.ts'
  ].replace('batchSize: 1_500', 'batchSize: 1');
  assert.match(failures(rowByRowCanonicalWriter).join('\n'), /bounded owner\/cache production path/);

  const nonProgressingHiveWriter = p1r07Fixture();
  nonProgressingHiveWriter['apps/core/src/support/read-models/cognition-hive-read-model.ts'] = nonProgressingHiveWriter[
    'apps/core/src/support/read-models/cognition-hive-read-model.ts'
  ].replace('!Number.isSafeInteger(cellWrite.batchSize)', 'false');
  assert.match(failures(nonProgressingHiveWriter).join('\n'), /bounded owner\/cache production path/);

  const samplerCleanupInColdClock = p1r07Fixture();
  samplerCleanupInColdClock['apps/core/performance/p1-global-hive.test.ts'] = samplerCleanupInColdClock['apps/core/performance/p1-global-hive.test.ts'].replace(
    'elapsedMs = performance.now() - core.startedAtMs;',
    '',
  );
  assert.match(failures(samplerCleanupInColdClock).join('\n'), /denominator/);

  const sourceSamplerDropsPrimaryFailure = p1r07Fixture();
  sourceSamplerDropsPrimaryFailure['apps/core/performance/p1-global-source.test.ts'] = sourceSamplerDropsPrimaryFailure[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace("throw new AggregateError([...failures, error], 'source convergence and RSS sampler both failed');", 'throw error;');
  assert.match(failures(sourceSamplerDropsPrimaryFailure).join('\n'), /denominator/);

  const sourceSamplerDropsNonWindowsFailure = p1r07Fixture();
  sourceSamplerDropsNonWindowsFailure['apps/core/performance/p1-global-source.test.ts'] = sourceSamplerDropsNonWindowsFailure[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace('if (failures.length > 0) {', "if (process.platform === 'win32' && failures.length > 0) {");
  assert.match(failures(sourceSamplerDropsNonWindowsFailure).join('\n'), /denominator/);

  const unboundedBindProbe = p1r07Fixture();
  unboundedBindProbe['apps/core/performance/read-model-performance-runtime.ts'] = unboundedBindProbe[
    'apps/core/performance/read-model-performance-runtime.ts'
  ].replace('if (settled) return;', '');
  assert.match(failures(unboundedBindProbe).join('\n'), /denominator/);

  const bindPublishesBeforeSocketClose = p1r07Fixture();
  bindPublishesBeforeSocketClose['apps/core/performance/read-model-performance-runtime.ts'] = bindPublishesBeforeSocketClose[
    'apps/core/performance/read-model-performance-runtime.ts'
  ].replace("activeSocket.once('close', () => { clearTimeout(closeTimeout); });", 'clearTimeout(closeTimeout);');
  assert.match(failures(bindPublishesBeforeSocketClose).join('\n'), /denominator/);

  const baselineIncrementalHivePublication = p1r07Fixture();
  baselineIncrementalHivePublication['apps/core/performance/p1-global-hive-incremental.test.ts'] = baselineIncrementalHivePublication[
    'apps/core/performance/p1-global-hive-incremental.test.ts'
  ].replace(
    "const publication = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform).readModelPublication;",
    'const publication = baselineReadModelPublication;',
  );
  assert.match(failures(baselineIncrementalHivePublication).join('\n'), /denominator/);

  const baselineIsolatedCorePublication = p1r07Fixture();
  baselineIsolatedCorePublication['apps/core/performance/source-core-process.mjs'] = baselineIsolatedCorePublication[
    'apps/core/performance/source-core-process.mjs'
  ].replace(', runtimePlatformPolicy, autoOpen: false', ', autoOpen: false');
  assert.match(failures(baselineIsolatedCorePublication).join('\n'), /denominator/);

  const staleHiveQualityFixture = p1r07Fixture();
  staleHiveQualityFixture['apps/core/performance/hive-performance-fixture.ts'] = staleHiveQualityFixture[
    'apps/core/performance/hive-performance-fixture.ts'
  ].replace("if (qualityState === 'CURRENT') await convergeQualityOwner(database);\n", '');
  assert.match(failures(staleHiveQualityFixture).join('\n'), /denominator/);

  const staleHiveHistoryFixture = p1r07Fixture();
  staleHiveHistoryFixture['apps/core/performance/hive-performance-fixture.ts'] = staleHiveHistoryFixture[
    'apps/core/performance/hive-performance-fixture.ts'
  ].replace('history.advance(page.after, page.rows);\n', '');
  assert.match(failures(staleHiveHistoryFixture).join('\n'), /denominator/);

  const secondWindowsHiveWriter = p1r07Fixture();
  secondWindowsHiveWriter['apps/core/src/composition/windows-read-model-publication.ts'] +=
    '\nconst duplicate = `INSERT INTO app_cognition_hive_cells VALUES (?)`;\n';
  assert.match(failures(secondWindowsHiveWriter).join('\n'), /bounded owner\/cache production path/);

  const expandedSharedStrategy = p1r07Fixture();
  expandedSharedStrategy['apps/core/src/composition/read-model-publication.ts'] += '\nconst createStore = () => new ReadModelStore(database);\n';
  assert.match(failures(expandedSharedStrategy).join('\n'), /bounded owner\/cache production path/);

  const platformBranchInStrategy = p1r07Fixture();
  platformBranchInStrategy['apps/core/src/composition/windows-read-model-publication.ts'] += '\nif (process.platform === "win32") {}\n';
  assert.match(failures(platformBranchInStrategy).join('\n'), /bounded owner\/cache production path/);

  const splitReceiptDispatcher = p1r07Fixture();
  splitReceiptDispatcher['apps/core/src/support/read-models/read-model-receipt-publication.ts'] = 'export function publishReadModelReceipts() {}\n';
  assert.match(failures(splitReceiptDispatcher).join('\n'), /bounded owner\/cache production path/);

  const secondProjectionWriter = p1r07Fixture();
  secondProjectionWriter['apps/core/src/support/read-models/orphan-projection-writer.ts'] =
    "db.run(\`UPDATE app_projection_work_receipts SET status = 'pending'\`);\n";
  assert.match(failures(secondProjectionWriter).join('\n'), /bounded owner\/cache production path/);

  const orphanCompletionPolicy = p1r07Fixture();
  orphanCompletionPolicy['apps/core/src/composition/orphan-read-model-publication.ts'] =
    "const completion = \`UPDATE app_projection_watermarks SET readiness = 'CURRENT'\`;\n";
  assert.match(failures(orphanCompletionPolicy).join('\n'), /bounded owner\/cache production path/);

  const duplicateRunner = p1r07Fixture();
  duplicateRunner['apps/core/src/composition/orphan-durable-runner.ts'] = 'const duplicate = new DurableWorkRunner({});\n';
  assert.match(failures(duplicateRunner).join('\n'), /bounded owner\/cache production path/);

  const revivedWindowsRunner = p1r07Fixture();
  revivedWindowsRunner['apps/core/src/composition/windows-durable-work-runner.ts'] = 'export class WindowsDurableWorkRunner {}\n';
  assert.match(failures(revivedWindowsRunner).join('\n'), /bounded owner\/cache production path/);

  const subclassHook = p1r07Fixture();
  subclassHook['apps/core/src/support/durable-work/durable-work-runner.ts'] += '\nprotected yieldMaintenanceParticipant() { return false; }\n';
  assert.match(failures(subclassHook).join('\n'), /bounded owner\/cache production path/);

  const staleGenericEpochOwner = p1r07Fixture();
  staleGenericEpochOwner['apps/core/src/support/read-models/read-model-projection-epoch-store.ts'] = 'export class ReadModelProjectionEpochStore {}\n';
  assert.match(failures(staleGenericEpochOwner).join('\n'), /bounded owner\/cache production path/);

  const cachesUpdating = p1r07Fixture();
  cachesUpdating['apps/control-center/src/display-cache/read-model-cache.ts'] = cachesUpdating[
    'apps/control-center/src/display-cache/read-model-cache.ts'
  ].replace("!== 'CURRENT'", "!== 'FAILED'");
  assert.match(failures(cachesUpdating).join('\n'), /bounded owner\/cache production path/);

  const cacheRevisionOmitsSessionIdentity = p1r07Fixture();
  cacheRevisionOmitsSessionIdentity['apps/control-center/src/session/session-state.ts'] = cacheRevisionOmitsSessionIdentity[
    'apps/control-center/src/session/session-state.ts'
  ].replace('return [sessionIdentity(session),', 'return [session.installationId,');
  assert.match(failures(cacheRevisionOmitsSessionIdentity).join('\n'), /bounded owner\/cache production path/);

  const abandonsStaleConditionRecovery = p1r07Fixture();
  abandonsStaleConditionRecovery['apps/control-center/src/display-cache/read-model-cache.ts'] = abandonsStaleConditionRecovery[
    'apps/control-center/src/display-cache/read-model-cache.ts'
  ].replace(
    'if (await displayCache.write(key, response, initialVersion, signal)) return;',
    'if (!(await displayCache.write(key, response, initialVersion, signal))) return;',
  );
  assert.match(failures(abandonsStaleConditionRecovery).join('\n'), /bounded owner\/cache production path/);

  const discardsStoredOutcome = p1r07Fixture();
  discardsStoredOutcome['apps/control-center/src/display-cache/indexed-display-cache.ts'] = discardsStoredOutcome[
    'apps/control-center/src/display-cache/indexed-display-cache.ts'
  ].replace('Promise<boolean>', 'Promise<void>');
  assert.match(failures(discardsStoredOutcome).join('\n'), /bounded owner\/cache production path/);

  const fabricatesStoredOutcome = p1r07Fixture();
  fabricatesStoredOutcome['apps/control-center/src/display-cache/indexed-display-cache.ts'] = fabricatesStoredOutcome[
    'apps/control-center/src/display-cache/indexed-display-cache.ts'
  ].replace('return stored;', 'return true;');
  assert.match(failures(fabricatesStoredOutcome).join('\n'), /bounded owner\/cache production path/);

  const crossesSessionIdentity = p1r07Fixture();
  crossesSessionIdentity['apps/control-center/src/display-cache/read-model-cache.ts'] = crossesSessionIdentity[
    'apps/control-center/src/display-cache/read-model-cache.ts'
  ].replace('sessionIdentity(confirmed) !== sessionIdentity(session) ||', 'false ||');
  assert.match(failures(crossesSessionIdentity).join('\n'), /bounded owner\/cache production path/);

  const capturesVersionAfterResponse = p1r07Fixture();
  capturesVersionAfterResponse['apps/control-center/src/display-cache/read-model-cache.ts'] = capturesVersionAfterResponse[
    'apps/control-center/src/display-cache/read-model-cache.ts'
  ].replace(
    'const version = await displayCache.version(signal);\nsignal?.throwIfAborted();\nconst confirmed = await systemClient.loadSession();',
    'const confirmed = await systemClient.loadSession();\nsignal?.throwIfAborted();\nconst version = await displayCache.version(signal);',
  );
  assert.match(failures(capturesVersionAfterResponse).join('\n'), /bounded owner\/cache production path/);

  for (const [search, replacement] of [
    ['reconcileSessionCache(confirmed, version, signal)', 'reconcileSessionCache(confirmed, await displayCache.version(signal), signal)'],
    ['if (adoptedVersion === null) return;', ''],
    ['await displayCache.write(key, response, adoptedVersion, signal);', 'await displayCache.write(key, response, version, signal);'],
  ]) {
    const unboundAdoption = p1r07Fixture();
    unboundAdoption['apps/control-center/src/display-cache/read-model-cache.ts'] = unboundAdoption[
      'apps/control-center/src/display-cache/read-model-cache.ts'
    ].replace(search, replacement);
    assert.match(failures(unboundAdoption).join('\n'), /bounded owner\/cache production path/);
  }

  const obsoleteMaintenanceBinding = p1r07Fixture();
  obsoleteMaintenanceBinding['apps/core/src/composition/read-model-stack.ts'] = obsoleteMaintenanceBinding[
    'apps/core/src/composition/read-model-stack.ts'
  ].replace('readModelMaintenance: new ReadModelMaintenance({', 'maintenance: new ReadModelMaintenance({');
  assert.match(failures(obsoleteMaintenanceBinding).join('\n'), /bounded owner\/cache production path/);

  const nonCancellableCacheFacade = p1r07Fixture();
  nonCancellableCacheFacade['apps/control-center/src/display-cache/indexed-display-cache.ts'] = nonCancellableCacheFacade[
    'apps/control-center/src/display-cache/indexed-display-cache.ts'
  ].replace('expectedVersion: number, signal?: AbortSignal', 'expectedVersion: number');
  assert.match(failures(nonCancellableCacheFacade).join('\n'), /bounded owner\/cache production path/);

  for (const [search, replacement] of [
    ['await displayCache.version(signal);\nsignal?.throwIfAborted();', 'await displayCache.version(signal);'],
    ['const confirmed = await systemClient.loadSession();\nsignal?.throwIfAborted();', 'const confirmed = await systemClient.loadSession();'],
    ['reconcileSessionCache(confirmed, version, signal)', 'reconcileSessionCache(confirmed, version)'],
    [
      'const adoptedVersion = await reconcileSessionCache(confirmed, version, signal);\nsignal?.throwIfAborted();',
      'const adoptedVersion = await reconcileSessionCache(confirmed, version, signal);',
    ],
    ['displayCache.write(key, response, initialVersion, signal)', 'displayCache.write(key, response, initialVersion)'],
    ['displayCache.write(key, response, adoptedVersion, signal)', 'displayCache.write(key, response, adoptedVersion)'],
  ]) {
    const lostCancellation = p1r07Fixture();
    lostCancellation['apps/control-center/src/display-cache/read-model-cache.ts'] = lostCancellation[
      'apps/control-center/src/display-cache/read-model-cache.ts'
    ].replace(search, replacement);
    assert.match(failures(lostCancellation).join('\n'), /bounded owner\/cache production path/);
  }

  const duplicateWireOwner = p1r07Fixture();
  duplicateWireOwner['apps/core/src/adapters/loopback-http/hive-routes.ts'] =
    'const encoded = JSON.stringify(HiveTileResponseSchema.parse(responseFor(edgeCount, byteTrimmed)));\n';
  assert.match(failures(duplicateWireOwner).join('\n'), /bounded owner\/cache production path/);

  const unvalidatedHiveConsumer = p1r07Fixture();
  unvalidatedHiveConsumer['apps/control-center/src/api/hive-client.ts'] = "return this.transport.read(z.unknown(), '/api/v1/cognition-hive/tiles');\n";
  assert.match(failures(unvalidatedHiveConsumer).join('\n'), /bounded owner\/cache production path/);

  const driftedHiveRoute = p1r07Fixture();
  driftedHiveRoute['apps/core/src/adapters/loopback-http/contracts/hive.ts'] = driftedHiveRoute[
    'apps/core/src/adapters/loopback-http/contracts/hive.ts'
  ].replace('/api/v1/cognition-hive/tiles', '/api/v1/cognition-hive/drifted');
  assert.match(failures(driftedHiveRoute).join('\n'), /bounded owner\/cache production path/);
});

test('P1R-08 mutations fail for false browser denominators, wider budgets and duplicate owners', () => {
  assert.deepEqual(failures(p1r08Fixture()), []);

  const filtered = p1r08Fixture();
  const definition = JSON.parse(filtered['package.json']);
  definition.scripts['test:performance:p1-global:web'] += ' --grep smoke';
  filtered['package.json'] = JSON.stringify(definition);
  assert.match(failures(filtered).join('\n'), /Web runner or denominator/);

  const smaller = p1r08Fixture();
  smaller['tests/performance/p1-global-web.spec.ts'] = smaller['tests/performance/p1-global-web.spec.ts'].replace(
    'const CORPUS_SIZE = 1_000;',
    'const CORPUS_SIZE = 100;',
  );
  assert.match(failures(smaller).join('\n'), /Web runner or denominator/);

  const reducedColdStartup = p1r08Fixture();
  reducedColdStartup['tests/performance/p1-global-web.spec.ts'] = reducedColdStartup['tests/performance/p1-global-web.spec.ts'].replace(
    "process.platform === 'win32' ? 20 : 5",
    "process.platform === 'win32' ? 5 : 5",
  );
  assert.match(failures(reducedColdStartup).join('\n'), /Web runner or denominator/);

  const wider = p1r08Fixture();
  wider['tests/performance/p1-global-web.spec.ts'] = wider['tests/performance/p1-global-web.spec.ts'].replace('p95: 1_500', 'p95: 15_000');
  assert.match(failures(wider).join('\n'), /Web budgets/);

  const seeded = p1r08Fixture();
  seeded['tests/performance/p1-global-web.spec.ts'] = seeded['tests/performance/p1-global-web.spec.ts'].replace(
    'buildCanonicalWebCorpus',
    'seedFinalBrowserRows',
  );
  assert.match(failures(seeded).join('\n'), /canonical browser proof/);

  const wildcardDns = p1r08Fixture();
  wildcardDns['apps/core/performance/read-model-performance-runtime.ts'] = 'await fetch(`${origin}/api/v1/session/bootstrap`);\n';
  assert.match(failures(wildcardDns).join('\n'), /canonical browser proof/);

  const leakingStartup = p1r08Fixture();
  leakingStartup['apps/core/performance/read-model-performance-runtime.ts'] = leakingStartup['apps/core/performance/read-model-performance-runtime.ts'].replace(
    'await terminateFailedStartup(child);',
    'throw error;',
  );
  assert.match(failures(leakingStartup).join('\n'), /canonical browser proof/);

  const runtimePath = 'apps/core/performance/read-model-performance-runtime.ts';
  const realRuntime = readFileSync(new URL(`../${runtimePath}`, import.meta.url), 'utf8');
  const realCleanup = { ...p1r08Fixture(), [runtimePath]: realRuntime };
  assert.deepEqual(failures(realCleanup), []);
  assert.deepEqual(
    failures({ ...realCleanup, [runtimePath]: realRuntime.replace('startupAbort.abort();', `/* ${'padding '.repeat(40)} */\nstartupAbort.abort();`) }),
    [],
  );
  for (const [before, after] of [
    ['await terminateFailedStartup(child);', 'void child;'],
    ['await closeWindowsChild(true);', 'void child;'],
    ['await closeWindowsChild(true);', 'closeWindowsChild(true);'],
    ['await closeWindowsChild(true);', 'await closeWindowsChild(false);'],
    ['if (closeWindowsChild === undefined) await terminateFailedStartup(child);', 'if (closeWindowsChild !== undefined) await terminateFailedStartup(child);'],
    ['await terminateFailedStartup(child);', '/* await terminateFailedStartup(child); */ void child;'],
    ['await terminateFailedStartup(child);', 'if (false) await terminateFailedStartup(child);'],
    ['export async function startIsolatedCore(', 'export async function unrelatedOwner('],
    ['return await finishIsolatedCoreStartup(', 'return finishIsolatedCoreStartup('],
    ['startupAbort.abort();', 'return undefined;'],
    ['startupAbort.abort();', 'await Promise.reject(error);'],
    ['await bindMs.catch(() => undefined);', 'await bindMs;'],
    [
      '  try {\n    return await finishIsolatedCoreStartup(',
      '  return finishIsolatedCoreStartup(child, stderr, dataDir, port, startedAtMs, bindMs, closeWindowsChild);\n  try {\n    return await finishIsolatedCoreStartup(',
    ],
    [
      '  try {\n    return await finishIsolatedCoreStartup(',
      '  await finishIsolatedCoreStartup(child, stderr, dataDir, port, startedAtMs, bindMs, closeWindowsChild);\n  try {\n    return await finishIsolatedCoreStartup(',
    ],
  ]) {
    assert.ok(realRuntime.includes(before), before);
    assert.equal(realRuntime.indexOf(before), realRuntime.lastIndexOf(before), before);
    assert.match(failures({ ...realCleanup, [runtimePath]: realRuntime.replace(before, after) }).join('\n'), /canonical browser proof/, after);
  }

  const unadjustedEventLoopMeasurement = p1r08Fixture();
  unadjustedEventLoopMeasurement['apps/core/performance/source-core-process.mjs'] = 'const lag = monitorEventLoopDelay({ resolution: 10 });\n';
  assert.match(failures(unadjustedEventLoopMeasurement).join('\n'), /canonical browser proof/);

  const globalTail = p1r08Fixture();
  globalTail['apps/control-center/src/api/transport.ts'] += '\nconst operationTail = Promise.resolve();\n';
  assert.match(failures(globalTail).join('\n'), /honest state, recovery or navigation owner/);

  const genericInspectorId = p1r08Fixture();
  genericInspectorId['apps/control-center/src/app/AppShell.tsx'] =
    'new URLSearchParams({ inspect: descriptor.kind, id: descriptor.id }); discoveryClient.search(query);\n';
  assert.match(failures(genericInspectorId).join('\n'), /navigation owner/);

  const loadedOnly = p1r08Fixture();
  loadedOnly['apps/control-center/src/components/VirtualWindow.tsx'] = 'const list = { itemCount: items.length, row: <div aria-setsize={items.length} /> };\n';
  assert.match(failures(loadedOnly).join('\n'), /honest state, recovery or navigation owner/);

  const oldBrowserStatus = p1r08Fixture();
  oldBrowserStatus['apps/control-center/src/api/workshop-client.ts'] += '\ncognitionCommandStatus(operationId) {}\n';
  oldBrowserStatus['apps/core/src/adapters/loopback-http/workshop-routes.ts'] +=
    "\napp.get('/api/v1/cognition-commands/:operationId', browserCommandStatus);\n";
  oldBrowserStatus['apps/core/src/application/application-command-router.ts'] += '\nbrowserCommandStatus(operationId) {}\n';
  assert.match(failures(oldBrowserStatus).join('\n'), /honest state, recovery or navigation owner/);

  const bypassedRejectionClassifier = p1r08Fixture();
  bypassedRejectionClassifier['apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'] = bypassedRejectionClassifier[
    'apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'
  ].replace('commandWasDefinitelyRejected(error)', 'error.status < 500');
  assert.match(failures(bypassedRejectionClassifier).join('\n'), /honest state, recovery or navigation owner/);

  const misclassifiedServerFailure = p1r08Fixture();
  misclassifiedServerFailure['apps/control-center/src/api/command-error.ts'] = misclassifiedServerFailure[
    'apps/control-center/src/api/command-error.ts'
  ].replace('error.status < 500', 'error.status < 600');
  assert.match(failures(misclassifiedServerFailure).join('\n'), /honest state, recovery or navigation owner/);

  for (const removedBoundary of ['DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS = 60_000', "reason: 'PAGE_HIDDEN'", "reason: 'AUTOMATIC_WINDOW_EXHAUSTED'"]) {
    const unbounded = p1r08Fixture();
    unbounded['apps/control-center/src/features/durable-operation-observation.ts'] = unbounded[
      'apps/control-center/src/features/durable-operation-observation.ts'
    ].replace(removedBoundary, 'removed');
    assert.match(failures(unbounded).join('\n'), /honest state, recovery or navigation owner/);
  }

  const inventedHivePath = p1r08Fixture();
  inventedHivePath['apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'] = 'const path = edge.path ?? [from, to];\n';
  assert.match(failures(inventedHivePath).join('\n'), /honest state, recovery or navigation owner/);

  const unboundedSourceDelete = p1r08Fixture();
  unboundedSourceDelete['apps/control-center/src/features/sources/SourceInspectorContent.tsx'] = 'setInterval(() => sourceDeleteStatus(), 1200);';
  assert.match(failures(unboundedSourceDelete).join('\n'), /honest state, recovery or navigation owner/);
});

test('P1R-09 mutations fail for incomplete aggregate performance or a missing Garden summary owner', () => {
  const baseline = p1r09Fixture();
  baseline['apps/core/performance/p1-global-hive.test.ts'] += '\nclaimDue(Number.MAX_SAFE_INTEGER, 1);\n';
  baseline['apps/core/performance/p1-global-source.test.ts'] += "\ndatabase.run('INSERT INTO se_sources VALUES (?)');\n";
  assert.deepEqual(failures(baseline), []);
  assert.deepEqual(analyzeRepository(baseline).performance.limitations, {
    hiveHasNoLatencyAssertion: false,
    contextBypassesDeadline: false,
    seedsFinalTables: false,
  });

  const missingPreflight = p1r09Fixture();
  const missingPreflightDefinition = JSON.parse(missingPreflight['package.json']);
  missingPreflightDefinition.scripts['test:performance'] = missingPreflightDefinition.scripts['test:performance'].replace(
    'node scripts/check-root-test-prerequisites.mjs performance && ',
    '',
  );
  missingPreflight['package.json'] = JSON.stringify(missingPreflightDefinition);
  assert.match(failures(missingPreflight).join('\n'), /aggregate runner/);

  const wrongPreflight = p1r09Fixture();
  const wrongPreflightDefinition = JSON.parse(wrongPreflight['package.json']);
  wrongPreflightDefinition.scripts['test:performance'] = wrongPreflightDefinition.scripts['test:performance'].replace(
    'node scripts/check-root-test-prerequisites.mjs performance',
    'node scripts/check-root-test-prerequisites.mjs test',
  );
  wrongPreflight['package.json'] = JSON.stringify(wrongPreflightDefinition);
  assert.match(failures(wrongPreflight).join('\n'), /aggregate runner/);

  const latePreflight = p1r09Fixture();
  const latePreflightDefinition = JSON.parse(latePreflight['package.json']);
  latePreflightDefinition.scripts['test:performance'] = latePreflightDefinition.scripts['test:performance'].replace(
    'node scripts/check-root-test-prerequisites.mjs performance && pnpm test:performance:p1-global',
    'pnpm test:performance:p1-global && node scripts/check-root-test-prerequisites.mjs performance',
  );
  latePreflight['package.json'] = JSON.stringify(latePreflightDefinition);
  assert.match(failures(latePreflight).join('\n'), /aggregate runner/);

  const missingChild = p1r09Fixture();
  const missingDefinition = JSON.parse(missingChild['package.json']);
  missingDefinition.scripts['test:performance:p1-global'] = missingDefinition.scripts['test:performance:p1-global'].replace(
    ' && pnpm test:performance:p1-global:context',
    '',
  );
  missingChild['package.json'] = JSON.stringify(missingDefinition);
  assert.match(failures(missingChild).join('\n'), /aggregate runner/);

  const missingQuality = p1r09Fixture();
  const missingQualityDefinition = JSON.parse(missingQuality['package.json']);
  missingQualityDefinition.scripts['test:performance'] = missingQualityDefinition.scripts['test:performance'].replace(
    ' && pnpm test:performance:p2-quality',
    '',
  );
  missingQuality['package.json'] = JSON.stringify(missingQualityDefinition);
  assert.match(failures(missingQuality).join('\n'), /aggregate runner/);

  const missingEvidenceAnswer = p1r09Fixture();
  const missingEvidenceAnswerDefinition = JSON.parse(missingEvidenceAnswer['package.json']);
  missingEvidenceAnswerDefinition.scripts['test:performance'] = missingEvidenceAnswerDefinition.scripts['test:performance'].replace(
    ' && pnpm test:performance:p2-evidence-answer',
    '',
  );
  missingEvidenceAnswer['package.json'] = JSON.stringify(missingEvidenceAnswerDefinition);
  assert.match(failures(missingEvidenceAnswer).join('\n'), /aggregate runner/);

  const extended = p1r09Fixture();
  const extendedDefinition = JSON.parse(extended['package.json']);
  extendedDefinition.scripts['test:performance:p2-future'] = 'future';
  extendedDefinition.scripts['test:performance'] += ' && pnpm test:performance:p2-future';
  extended['package.json'] = JSON.stringify(extendedDefinition);
  assert.deepEqual(failures(extended), []);

  const p3Leaf = p1r09Fixture();
  const p3LeafDefinition = JSON.parse(p3Leaf['package.json']);
  p3LeafDefinition.scripts['test:performance:p3-run'] = 'p3-run';
  p3LeafDefinition.scripts['test:performance'] += ' && pnpm test:performance:p3-run';
  p3Leaf['package.json'] = JSON.stringify(p3LeafDefinition);
  assert.deepEqual(failures(p3Leaf), []);

  const omittedP3Leaf = structuredClone(p3Leaf);
  const omittedP3LeafDefinition = JSON.parse(omittedP3Leaf['package.json']);
  omittedP3LeafDefinition.scripts['test:performance'] = omittedP3LeafDefinition.scripts['test:performance'].replace(' && pnpm test:performance:p3-run', '');
  omittedP3Leaf['package.json'] = JSON.stringify(omittedP3LeafDefinition);
  assert.match(failures(omittedP3Leaf).join('\n'), /aggregate runner/);

  const nestedPlatform = p1r09Fixture();
  const nestedPlatformDefinition = JSON.parse(nestedPlatform['package.json']);
  for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
    nestedPlatformDefinition.scripts[`test:performance:p2-${child}`] = child;
  }
  nestedPlatformDefinition.scripts['test:performance:p2-platform-reliability'] = 'node scripts/p2-platform-reliability-gate.mjs performance';
  nestedPlatformDefinition.scripts['test:performance'] += ' && pnpm test:performance:p2-platform-reliability';
  nestedPlatform['package.json'] = JSON.stringify(nestedPlatformDefinition);
  nestedPlatform['scripts/p2-platform-reliability-gate.mjs'] = 'P2_PLATFORM_PERFORMANCE_GATE_PLAN';
  nestedPlatform['scripts/p2-performance-command-plan.mjs'] = ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']
    .map((child) => `gateFile: 'p2-${child}-gate.mjs'`)
    .join('\n');
  assert.deepEqual(failures(nestedPlatform), []);

  const incompleteNestedPlatform = structuredClone(nestedPlatform);
  incompleteNestedPlatform['scripts/p2-performance-command-plan.mjs'] = incompleteNestedPlatform['scripts/p2-performance-command-plan.mjs'].replace(
    "gateFile: 'p2-diagnostics-gate.mjs'",
    "gateFile: 'missing'",
  );
  assert.match(failures(incompleteNestedPlatform).join('\n'), /aggregate runner/);

  const pairedComparison = p1r09Fixture();
  const pairedDefinition = JSON.parse(pairedComparison['package.json']);
  pairedDefinition.scripts['test:performance:core-chain'] = 'node scripts/benchmark-core-chain.mjs';
  pairedComparison['package.json'] = JSON.stringify(pairedDefinition);
  assert.equal(analyzeRepository(pairedComparison).performance.p1r09Contract.aggregateRunner, true);
  pairedDefinition.scripts['test:performance'] += ' && pnpm test:performance:core-chain';
  pairedComparison['package.json'] = JSON.stringify(pairedDefinition);
  assert.match(failures(pairedComparison).join('\n'), /aggregate runner/);
  pairedDefinition.scripts['test:performance'] = JSON.parse(p1r09Fixture()['package.json']).scripts['test:performance'];
  pairedDefinition.scripts['test:performance:core-chain'] = 'unregistered replacement';
  pairedComparison['package.json'] = JSON.stringify(pairedDefinition);
  assert.match(failures(pairedComparison).join('\n'), /aggregate runner/);

  const omittedDefinedChild = p1r09Fixture();
  const omittedDefinedChildDefinition = JSON.parse(omittedDefinedChild['package.json']);
  omittedDefinedChildDefinition.scripts['test:performance:p2-future'] = 'future';
  omittedDefinedChild['package.json'] = JSON.stringify(omittedDefinedChildDefinition);
  assert.match(failures(omittedDefinedChild).join('\n'), /aggregate runner/);

  const unknownChild = p1r09Fixture();
  const unknownChildDefinition = JSON.parse(unknownChild['package.json']);
  unknownChildDefinition.scripts['test:performance'] += ' && pnpm test:performance:p2-missing';
  unknownChild['package.json'] = JSON.stringify(unknownChildDefinition);
  assert.match(failures(unknownChild).join('\n'), /aggregate runner/);

  const oldDefault = p1r09Fixture();
  const oldDefinition = JSON.parse(oldDefault['package.json']);
  oldDefinition.scripts['test:performance'] = 'pnpm test:performance:p1-global:backup-large';
  oldDefault['package.json'] = JSON.stringify(oldDefinition);
  assert.match(failures(oldDefault).join('\n'), /aggregate runner/);

  const scanningGarden = p1r09Fixture();
  scanningGarden['apps/core/src/support/read-models/garden-summary-read-model.ts'] = 'return db.get(`SELECT count(*) FROM se_sources`);\n';
  assert.match(failures(scanningGarden).join('\n'), /Garden summary path/);

  const missingGardenReadiness = p1r09Fixture();
  missingGardenReadiness['apps/core/src/adapters/loopback-http/discovery-routes.ts'] = '';
  assert.match(failures(missingGardenReadiness).join('\n'), /Garden readiness UI contract/);

  const staleGardenCache = p1r09Fixture();
  staleGardenCache['apps/core/src/support/read-models/read-model-status.ts'] = '';
  assert.match(failures(staleGardenCache).join('\n'), /Garden readiness UI contract/);

  const missingGardenMutation = p1r09Fixture();
  missingGardenMutation['apps/core/src/adapters/sqlite/cognition-repository.ts'] = "private recordHiveChange() { space: 'hive'; space: 'garden'; }";
  assert.match(failures(missingGardenMutation).join('\n'), /Garden canonical mutation facts/);

  const duplicateGardenAdapter = p1r09Fixture();
  duplicateGardenAdapter['apps/core/src/support/read-models/global-discovery-read-model.ts'] += '\nconst duplicate = new GardenSummaryReadModel(database);\n';
  assert.match(failures(duplicateGardenAdapter).join('\n'), /Garden canonical mutation facts/);

  const missingGardenRestore = p1r09Fixture();
  missingGardenRestore['apps/core/src/adapters/sqlite/backup-restore-support.ts'] = '';
  assert.match(failures(missingGardenRestore).join('\n'), /Garden migration or restore rebuild/);

  const synchronousGardenMigration = p1r09Fixture();
  synchronousGardenMigration['db/global-migrations/0006_garden_summary_contract.sql'] +=
    '\nINSERT INTO app_garden_operation_contributions SELECT operation_id, 0, 0 FROM cg_operations;\n';
  assert.match(failures(synchronousGardenMigration).join('\n'), /Garden migration or restore rebuild/);

  const seededProjection = p1r09Fixture();
  seededProjection['apps/core/performance/p1-global-source.test.ts'] += "\ndatabase.run('INSERT INTO app_garden_summary VALUES (?)');\n";
  assert.match(failures(seededProjection).join('\n'), /final read-model tables must be populated through their production owners/u);
});

test('Source budget policy locks the authorized 120 percent scope without changing bytes or denominators', () => {
  const path = 'apps/core/performance/p1-global-source.test.ts';
  assert.deepEqual(failures(p1r07Fixture()), []);
  for (const [before, after] of [
    ['45_000 * 1.2', '45_000 * 1.21'],
    ['512 * 1024 * 1024 * 1.2', '512 * 1024 * 1024 * 1.3'],
    ['response: 16 * 1024', 'response: 16 * 1024 * 1.2'],
    ['import: { p95: 1_500', 'import: { p95: 1_500 * 1.2'],
    ['sourceCount = 300_000', 'sourceCount = 250_000'],
    ['measureConcurrentHttp(core, 3, 30, 32,', 'measureConcurrentHttp(core, 3, 30, 16,'],
  ]) {
    const changed = p1r07Fixture();
    assert.ok(changed[path].includes(before), before);
    changed[path] = changed[path].replace(before, after);
    assert.match(failures(changed).join('\n'), /Source|source|corpus|budget/);
  }
});
