import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeRepository, failures, p1r07Fixture, p1r08Fixture, p1r09Fixture } from './p1-global-invariants-test-support.mjs';

test('P1R-07 mutations fail for runner drift, weakened budgets, missing owner proof and unbounded paths', () => {
  assert.deepEqual(failures(p1r07Fixture()), []);

  const filtered = p1r07Fixture();
  const definition = JSON.parse(filtered['package.json']);
  definition.scripts['test:performance:p1-global:hive'] += ' -t missing';
  filtered['package.json'] = JSON.stringify(definition);
  assert.match(failures(filtered).join('\n'), /runner denominator/);

  const smaller = p1r07Fixture();
  smaller['apps/core/performance/p1-global-hive.test.ts'] = smaller[
    'apps/core/performance/p1-global-hive.test.ts'
  ].replace('200_000', '20_000');
  assert.match(failures(smaller).join('\n'), /runner denominator/);

  const wider = p1r07Fixture();
  wider['apps/core/performance/p1-global-projection.test.ts'] = wider[
    'apps/core/performance/p1-global-projection.test.ts'
  ].replace('toBeLessThanOrEqual(5)', 'toBeLessThanOrEqual(50)');
  assert.match(failures(wider).join('\n'), /budgets/);

  const shrunkSample = p1r07Fixture();
  shrunkSample['apps/core/performance/p1-global-projection.test.ts'] = shrunkSample[
    'apps/core/performance/p1-global-projection.test.ts'
  ].replace('SERIAL_CLAIM_SAMPLE_TARGET = 400', 'SERIAL_CLAIM_SAMPLE_TARGET = 40');
  assert.match(failures(shrunkSample).join('\n'), /runner denominator/);

  const droppedConcurrencyProof = p1r07Fixture();
  droppedConcurrencyProof['apps/core/performance/p1-global-projection.test.ts'] = droppedConcurrencyProof[
    'apps/core/performance/p1-global-projection.test.ts'
  ].replace('expect(claimMetrics.map((metric) => metric.count)).toEqual([2_500, 2_500, 2_500, 2_500]);\n', '');
  assert.match(failures(droppedConcurrencyProof).join('\n'), /runner denominator/);

  const slowerSources = p1r07Fixture();
  slowerSources['apps/core/performance/p1-global-source.test.ts'] = slowerSources[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace(
    "expectSourceConvergence('300k exact-quote index owner regression ceiling', exact, { p95: 45_000 });",
    "expectSourceConvergence('300k exact-quote index owner regression ceiling', exact, { p95: 46_000 });",
  );
  assert.match(failures(slowerSources).join('\n'), /budgets/);

  const duplicateSourceCorpus = p1r07Fixture();
  duplicateSourceCorpus['apps/core/performance/p1-global-projection.test.ts'] +=
    '\nawait buildCanonicalSourceCorpus(dataDir, 300_000);\n';
  assert.match(failures(duplicateSourceCorpus).join('\n'), /runner denominator/);

  const ownerFalseGreen = p1r07Fixture();
  ownerFalseGreen['apps/core/performance/p1-global-hive.test.ts'] = ownerFalseGreen[
    'apps/core/performance/p1-global-hive.test.ts'
  ].replace('canonicalHiveOwnerDigest(database)', 'canonicalHiveProjectionDigest(database)');
  assert.match(failures(ownerFalseGreen).join('\n'), /owner-integrity proof/);

  const crossOwner = p1r07Fixture();
  crossOwner['apps/core/src/support/read-models/read-model-store.ts'] +=
    '\nconst generation = db.get("SELECT * FROM dl_owner_generation_watermarks");\n';
  assert.match(failures(crossOwner).join('\n'), /bounded owner\/cache production path/);

  const cachesUpdating = p1r07Fixture();
  cachesUpdating['apps/control-center/src/display-cache/read-model-cache.ts'] = cachesUpdating[
    'apps/control-center/src/display-cache/read-model-cache.ts'
  ].replace("!== 'CURRENT'", "!== 'FAILED'");
  assert.match(failures(cachesUpdating).join('\n'), /bounded owner\/cache production path/);

  const duplicateWireOwner = p1r07Fixture();
  duplicateWireOwner['apps/core/src/adapters/loopback-http/hive-routes.ts'] =
    'const encoded = JSON.stringify(HiveTileResponseSchema.parse(responseFor(edgeCount, byteTrimmed)));\n';
  assert.match(failures(duplicateWireOwner).join('\n'), /bounded owner\/cache production path/);

  const unvalidatedHiveConsumer = p1r07Fixture();
  unvalidatedHiveConsumer['apps/control-center/src/api/hive-client.ts'] =
    "return this.transport.read(z.unknown(), '/api/v1/cognition-hive/tiles');\n";
  assert.match(failures(unvalidatedHiveConsumer).join('\n'), /bounded owner\/cache production path/);
});

test('P1R-08 mutations fail for false browser denominators, wider budgets and duplicate owners', () => {
  assert.deepEqual(failures(p1r08Fixture()), []);

  const filtered = p1r08Fixture();
  const definition = JSON.parse(filtered['package.json']);
  definition.scripts['test:performance:p1-global:web'] += ' --grep smoke';
  filtered['package.json'] = JSON.stringify(definition);
  assert.match(failures(filtered).join('\n'), /Web runner or denominator/);

  const smaller = p1r08Fixture();
  smaller['tests/performance/p1-global-web.spec.ts'] = smaller[
    'tests/performance/p1-global-web.spec.ts'
  ].replace('const CORPUS_SIZE = 1_000;', 'const CORPUS_SIZE = 100;');
  assert.match(failures(smaller).join('\n'), /Web runner or denominator/);

  const wider = p1r08Fixture();
  wider['tests/performance/p1-global-web.spec.ts'] = wider[
    'tests/performance/p1-global-web.spec.ts'
  ].replace('p95: 1_500', 'p95: 15_000');
  assert.match(failures(wider).join('\n'), /Web budgets/);

  const seeded = p1r08Fixture();
  seeded['tests/performance/p1-global-web.spec.ts'] = seeded[
    'tests/performance/p1-global-web.spec.ts'
  ].replace('buildCanonicalWebCorpus', 'seedFinalBrowserRows');
  assert.match(failures(seeded).join('\n'), /canonical browser proof/);

  const wildcardDns = p1r08Fixture();
  wildcardDns['apps/core/performance/read-model-performance-runtime.ts'] =
    'await fetch(`${origin}/api/v1/session/bootstrap`);\n';
  assert.match(failures(wildcardDns).join('\n'), /canonical browser proof/);

  const leakingStartup = p1r08Fixture();
  leakingStartup['apps/core/performance/read-model-performance-runtime.ts'] =
    leakingStartup['apps/core/performance/read-model-performance-runtime.ts']
      .replace('await terminateFailedStartup(child);', 'throw error;');
  assert.match(failures(leakingStartup).join('\n'), /canonical browser proof/);

  const unadjustedEventLoopMeasurement = p1r08Fixture();
  unadjustedEventLoopMeasurement['apps/core/performance/source-core-process.mjs'] =
    'const lag = monitorEventLoopDelay({ resolution: 10 });\n';
  assert.match(failures(unadjustedEventLoopMeasurement).join('\n'), /canonical browser proof/);

  const globalTail = p1r08Fixture();
  globalTail['apps/control-center/src/api/transport.ts'] += '\nconst operationTail = Promise.resolve();\n';
  assert.match(failures(globalTail).join('\n'), /honest state, recovery or navigation owner/);

  const genericInspectorId = p1r08Fixture();
  genericInspectorId['apps/control-center/src/app/AppShell.tsx'] =
    'new URLSearchParams({ inspect: descriptor.kind, id: descriptor.id }); discoveryClient.search(query);\n';
  assert.match(failures(genericInspectorId).join('\n'), /navigation owner/);

  const loadedOnly = p1r08Fixture();
  loadedOnly['apps/control-center/src/components/VirtualWindow.tsx'] =
    'const list = { itemCount: items.length, row: <div aria-setsize={items.length} /> };\n';
  assert.match(failures(loadedOnly).join('\n'), /honest state, recovery or navigation owner/);

  const oldBrowserStatus = p1r08Fixture();
  oldBrowserStatus['apps/control-center/src/api/workshop-client.ts'] +=
    '\ncognitionCommandStatus(operationId) {}\n';
  oldBrowserStatus['apps/core/src/adapters/loopback-http/workshop-routes.ts'] +=
    "\napp.get('/api/v1/cognition-commands/:operationId', browserCommandStatus);\n";
  oldBrowserStatus['apps/core/src/application/application-command-router.ts'] +=
    '\nbrowserCommandStatus(operationId) {}\n';
  assert.match(failures(oldBrowserStatus).join('\n'), /honest state, recovery or navigation owner/);

  const every4xxTerminal = p1r08Fixture();
  every4xxTerminal['apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'] =
    every4xxTerminal['apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx']
      .replace('commandWasDefinitelyRejected(error)', 'error.status < 500');
  assert.match(failures(every4xxTerminal).join('\n'), /honest state, recovery or navigation owner/);

  for (const removedBoundary of [
    'DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS = 60_000',
    "reason: 'PAGE_HIDDEN'",
    "reason: 'AUTOMATIC_WINDOW_EXHAUSTED'",
  ]) {
    const unbounded = p1r08Fixture();
    unbounded['apps/control-center/src/features/durable-operation-observation.ts'] =
      unbounded['apps/control-center/src/features/durable-operation-observation.ts']
        .replace(removedBoundary, 'removed');
    assert.match(failures(unbounded).join('\n'), /honest state, recovery or navigation owner/);
  }

  const inventedHivePath = p1r08Fixture();
  inventedHivePath['apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'] =
    'const path = edge.path ?? [from, to];\n';
  assert.match(failures(inventedHivePath).join('\n'), /honest state, recovery or navigation owner/);

  const unboundedSourceDelete = p1r08Fixture();
  unboundedSourceDelete['apps/control-center/src/features/sources/SourceInspectorContent.tsx'] =
    'setInterval(() => sourceDeleteStatus(), 1200);';
  assert.match(failures(unboundedSourceDelete).join('\n'), /honest state, recovery or navigation owner/);
});

test('P1R-09 mutations fail for incomplete aggregate performance or a missing Garden summary owner', () => {
  const baseline = p1r09Fixture();
  baseline['apps/core/performance/p1-global-hive.test.ts'] += '\nclaimDue(Number.MAX_SAFE_INTEGER, 1);\n';
  baseline['apps/core/performance/p1-global-source.test.ts'] +=
    "\ndatabase.run('INSERT INTO se_sources VALUES (?)');\n";
  assert.deepEqual(failures(baseline), []);
  assert.deepEqual(analyzeRepository(baseline).performance.limitations, {
    hiveHasNoLatencyAssertion: false,
    contextBypassesDeadline: false,
    seedsFinalTables: false,
  });

  const missingChild = p1r09Fixture();
  const missingDefinition = JSON.parse(missingChild['package.json']);
  missingDefinition.scripts['test:performance:p1-global'] = missingDefinition.scripts[
    'test:performance:p1-global'
  ].replace(' && pnpm test:performance:p1-global:context', '');
  missingChild['package.json'] = JSON.stringify(missingDefinition);
  assert.match(failures(missingChild).join('\n'), /aggregate runner/);

  const missingQuality = p1r09Fixture();
  const missingQualityDefinition = JSON.parse(missingQuality['package.json']);
  missingQualityDefinition.scripts['test:performance'] = missingQualityDefinition.scripts[
    'test:performance'
  ].replace(' && pnpm test:performance:p2-quality', '');
  missingQuality['package.json'] = JSON.stringify(missingQualityDefinition);
  assert.match(failures(missingQuality).join('\n'), /aggregate runner/);

  const missingEvidenceAnswer = p1r09Fixture();
  const missingEvidenceAnswerDefinition = JSON.parse(missingEvidenceAnswer['package.json']);
  missingEvidenceAnswerDefinition.scripts['test:performance'] = missingEvidenceAnswerDefinition.scripts[
    'test:performance'
  ].replace(' && pnpm test:performance:p2-evidence-answer', '');
  missingEvidenceAnswer['package.json'] = JSON.stringify(missingEvidenceAnswerDefinition);
  assert.match(failures(missingEvidenceAnswer).join('\n'), /aggregate runner/);

  const extended = p1r09Fixture();
  const extendedDefinition = JSON.parse(extended['package.json']);
  extendedDefinition.scripts['test:performance:p2-future'] = 'future';
  extendedDefinition.scripts['test:performance'] += ' && pnpm test:performance:p2-future';
  extended['package.json'] = JSON.stringify(extendedDefinition);
  assert.deepEqual(failures(extended), []);

  const nestedPlatform = p1r09Fixture();
  const nestedPlatformDefinition = JSON.parse(nestedPlatform['package.json']);
  for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
    nestedPlatformDefinition.scripts[`test:performance:p2-${child}`] = child;
  }
  nestedPlatformDefinition.scripts['test:performance:p2-platform-reliability'] =
    'node scripts/p2-platform-reliability-gate.mjs performance';
  nestedPlatformDefinition.scripts['test:performance'] +=
    ' && pnpm test:performance:p2-platform-reliability';
  nestedPlatform['package.json'] = JSON.stringify(nestedPlatformDefinition);
  nestedPlatform['scripts/p2-platform-reliability-gate.mjs'] =
    ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']
      .map((child) => `p2-${child}-gate.mjs`).join('\n');
  assert.deepEqual(failures(nestedPlatform), []);

  const incompleteNestedPlatform = structuredClone(nestedPlatform);
  incompleteNestedPlatform['scripts/p2-platform-reliability-gate.mjs'] =
    incompleteNestedPlatform['scripts/p2-platform-reliability-gate.mjs']
      .replace('p2-diagnostics-gate.mjs', 'missing');
  assert.match(failures(incompleteNestedPlatform).join('\n'), /aggregate runner/);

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
  scanningGarden['apps/core/src/support/read-models/garden-summary-read-model.ts'] =
    'return db.get(`SELECT count(*) FROM se_sources`);\n';
  assert.match(failures(scanningGarden).join('\n'), /Garden summary path/);

  const missingGardenReadiness = p1r09Fixture();
  missingGardenReadiness['apps/core/src/adapters/loopback-http/discovery-routes.ts'] = '';
  assert.match(failures(missingGardenReadiness).join('\n'), /Garden readiness UI contract/);

  const staleGardenCache = p1r09Fixture();
  staleGardenCache['apps/core/src/support/read-models/read-model-status.ts'] = '';
  assert.match(failures(staleGardenCache).join('\n'), /Garden readiness UI contract/);

  const missingGardenMutation = p1r09Fixture();
  missingGardenMutation['apps/core/src/adapters/sqlite/cognition-repository.ts'] =
    "private recordHiveChange() { space: 'hive'; space: 'garden'; }";
  assert.match(failures(missingGardenMutation).join('\n'), /Garden canonical mutation facts/);

  const duplicateGardenAdapter = p1r09Fixture();
  duplicateGardenAdapter['apps/core/src/support/read-models/global-discovery-read-model.ts'] +=
    '\nconst duplicate = new GardenSummaryReadModel(database);\n';
  assert.match(failures(duplicateGardenAdapter).join('\n'), /Garden canonical mutation facts/);

  const missingGardenRestore = p1r09Fixture();
  missingGardenRestore['apps/core/src/adapters/sqlite/backup-restore-support.ts'] = '';
  assert.match(failures(missingGardenRestore).join('\n'), /Garden migration or restore rebuild/);

  const synchronousGardenMigration = p1r09Fixture();
  synchronousGardenMigration['db/global-migrations/0006_garden_summary_contract.sql'] +=
    '\nINSERT INTO app_garden_operation_contributions SELECT operation_id, 0, 0 FROM cg_operations;\n';
  assert.match(failures(synchronousGardenMigration).join('\n'), /Garden migration or restore rebuild/);

  const seededProjection = p1r09Fixture();
  seededProjection['apps/core/performance/p1-global-source.test.ts'] +=
    "\ndatabase.run('INSERT INTO app_garden_summary VALUES (?)');\n";
  assert.equal(analyzeRepository(seededProjection).performance.limitations.seedsFinalTables, true);
});
