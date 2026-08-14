import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INVARIANT_COMMAND,
  analyzeRepository,
  validateAnalysis,
  validateGovernance,
} from './p1-global-invariants-lib.mjs';

function packageJson(name, exports = undefined) {
  return JSON.stringify({ name, type: 'module', exports });
}

function fixture() {
  const files = {
    'package.json': JSON.stringify({ scripts: {
      'check:p1-global-invariants': INVARIANT_COMMAND,
    } }),
    'README.md': '# Current P1R\n',
    'AGENTS.md': '# Current P1R\n',
    'apps/core/package.json': packageJson('@sapilume/core', {
      './contract': { types: './src/contract.ts', import: './dist/contract.js' },
    }),
    'apps/control-center/package.json': packageJson('@sapilume/control-center'),
    'packages/contracts/package.json': packageJson('@sapilume/contracts'),
    'vitest.workspace-source-aliases.ts': [
      'const aliases = [',
      "  ['@sapilume/core/contract', 'apps/core/src/contract.ts'],",
      '];',
    ].join('\n'),
    'apps/control-center/vitest.config.ts': [
      "import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';",
      'workspaceSourceAliases();',
    ].join('\n'),
    'apps/core/vitest.config.ts': [
      "import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';",
      'workspaceSourceAliases();',
    ].join('\n'),
    'apps/core/src/contract.ts': 'export const value = 1;\n',
    'apps/core/src/a.ts': "import { b } from './b.js';\nexport const a = b;\n",
    'apps/core/src/b.ts': 'export const b = 1;\n',
    'apps/control-center/src/view.ts': "import { value } from '@sapilume/core/contract';\nexport const view = value;\n",
    'apps/core/performance/f1-context-benchmark.test.ts': [
      'const BATCH_COUNT = 10;',
      'const corpus = [300_000, 500_000, 250_000, 200_000];',
      "it('context batch', () => {});",
    ].join('\n'),
    'apps/core/performance/f1-hive-scale.test.ts': "it('hive', () => {});\n",
    'tests/performance/f1-control-center-benchmark.spec.ts': "test('browser', () => {});\n",
  };
  for (let version = 1; version <= 39; version += 1) {
    files[`db/migrations/${String(version).padStart(4, '0')}_fixture.sql`] = 'SELECT 1;\n';
  }
  return files;
}

function failures(files) {
  return validateAnalysis(analyzeRepository(files));
}

function p1r05Fixture() {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = [
    '-- sapilume-global-v1',
    'CREATE TABLE sl_schema_metadata (schema_family TEXT);',
    'CREATE TABLE sl_schema_migrations (version INTEGER);',
  ].join('\n');
  files['db/global-migrations/0002_source_contract.sql'] = 'SELECT 2;\n';
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:source'] = [
    'SAPILUME_SOURCE_PERFORMANCE_CASE=source vitest run performance/p1-global-source.test.ts',
    'SAPILUME_SOURCE_PERFORMANCE_CASE=cascade vitest run performance/p1-global-source.test.ts',
  ].join(' && ');
  files['package.json'] = JSON.stringify(definition);
  files['apps/core/performance/p1-global-source.test.ts'] = [
    "import { afterAll, it } from 'vitest';",
    "const expectedPerformanceCase = process.env['SAPILUME_SOURCE_PERFORMANCE_CASE'];",
    "const executedPerformanceCases = new Set();",
    "afterAll(() => { if (executedPerformanceCases.size !== 1) throw new Error('missing'); });",
    'const importBytes = 10 * 1024 * 1024;',
    'const sourceCount = 300_000;',
    'const overCap = 50_001;',
    "const receiptBytes = '界'.repeat(171);",
    "it.runIf(expectedPerformanceCase === 'source')('source', async () => {",
    "  executedPerformanceCases.add('source');",
    '  await measureConcurrentHttp(core, 3, 30, 32, operation);',
    "  database.run('DELETE FROM se_exact_quote_index');",
    '});',
    "it.runIf(expectedPerformanceCase === 'cascade')('cascade', async () => {",
    "  executedPerformanceCases.add('cascade');",
    "  database.exec('DROP INDEX cg_revision_evidence_source_basis');",
    "  expectLatency('10k cascade confirm (production HTTP)', metrics, {",
    '    p95: 1_300, p99: 1_600, max: 1_800, rss: 192 * 1024 * 1024,',
    '    lag: 800, response: 64 * 1024,',
    '  });',
    '});',
  ].join('\n');
  files['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] = [
    'export function commit(input, prepared) {',
    '  const canonical = input.canonicalBytes;',
    '  return this.repository.insertEvidenceSpans(',
    '    prepared.spans.map((span) => ({ ...span })),',
    '  );',
    '}',
  ].join('\n');
  files['apps/core/src/modules/source-evidence/source-exact-quote-index-work.ts'] = [
    'const SMALL_BATCH_RECEIPTS = 128;',
    'const SMALL_BATCH_PAYLOAD_BYTES = 192 * 1024;',
  ].join('\n');
  return files;
}

function p1r06Fixture() {
  const files = p1r05Fixture();
  files['db/global-migrations/0003_cognition_context_contract.sql'] = [
    'CREATE TABLE ar_context_delivery_results (',
    "  outcome TEXT CHECK (outcome IN ('PREPARED', 'EMPTY', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED'))",
    ');',
  ].join('\n');
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:context'] =
    'pnpm --filter @sapilume/core build && pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p1-global-context.test.ts';
  files['package.json'] = JSON.stringify(definition);
  files['apps/core/performance/p1-global-context.test.ts'] = [
    "import { afterAll, it } from 'vitest';",
    "import { ContextWorkerPool } from '../src/modules/context/context-worker-pool.js';",
    'const NORMAL_WARMUPS = 3;',
    'const NORMAL_SAMPLES = 30;',
    'const CONCURRENCY = 8;',
    'const CONTEXT_CORPUS_SIZE = 5_000;',
    'let executed = false;',
    "afterAll(() => { if (!executed) throw new Error('missing'); });",
    "it('context', async () => {",
    '  executed = true;',
    '  expect(corpus).toBe(CONTEXT_CORPUS_SIZE);',
    "  const pool = new ContextWorkerPool({ workerEntryPath: '../dist/modules/context/worker/context-worker-entry.js' });",
    '  const context = { maxItems: () => 20, outputBudgetChars: () => 2_200 };',
    '  expect(normal.p95).toBeLessThanOrEqual(350);',
    '  expect(normal.p99).toBeLessThanOrEqual(1_000);',
    '  expect(normal.max).toBeLessThanOrEqual(1_500);',
    '  expect(normal.lagP99Ms).toBeLessThanOrEqual(30);',
    '  expect(timeoutMs).toBeLessThanOrEqual(1_750);',
    '  const healthy = worker.rssBytes <= 256 * 1024 * 1024;',
    "  process.kill(worker.pid, 'SIGSTOP');",
    "  expect(outcomes).toEqual(['TIMEOUT', 'TIMEOUT']);",
    '  const rowsBeforeTimeout = { packs: 1, runs: database.get("SELECT COUNT(*) FROM ar_run_coordination_records"), deliveries: database.get("SELECT COUNT(*) FROM ar_context_delivery_results") };',
    '  expect({ packs: 1, runs: 1, deliveries: 1 }).toEqual(rowsBeforeTimeout);',
    '  await waitForExit(stoppedWorkers.map((worker) => worker.pid));',
    '  expect(replacements.some((worker) => !stoppedWorkers.some((old) => old.pid === worker.pid))).toBe(true);',
    '});',
  ].join('\n');
  files['apps/core/src/modules/context/worker/context-worker-protocol.ts'] = [
    'export const CONTEXT_WORKER_IPC_MAX_BYTES = 64 * 1024;',
    'export const CONTEXT_WORKER_POOL_DEFAULT_SIZE = 1;',
    'export const CONTEXT_WORKER_POOL_MAX_SIZE = 2;',
    'export const response = { candidateRefs: z.array(ContextCandidateRefSchema).max(100) };',
  ].join('\n');
  files['apps/core/src/modules/context/worker/context-worker-entry.ts'] =
    'const db = openReadonlyDatabase(databasePath, 250);\n';
  files['apps/core/src/modules/context/worker/context-worker-selection.ts'] =
    'export const select = (db) => db.all("SELECT revision_id, cognition_id");\n';
  files['apps/core/src/modules/context/worker/context-worker-selection.test.ts'] =
    "describe('readonly Context candidate selection', () => {});\n";
  files['apps/core/src/modules/context/context-worker-pool.ts'] = [
    '/** Core-owned bounded child pool; no request ever falls back to the main thread. */',
    'export class ContextWorkerPool {}',
  ].join('\n');
  files['apps/core/src/modules/context/context-worker-pool.test.ts'] =
    "const modes = ['slow', 'stale-first', 'crash']; const unavailable = ContextSelectionUnavailable;\n";
  files['apps/core/src/modules/context/context.ts'] = [
    'repository.transact(() => {',
    '  finalRecheck(prepared, this.dependencies.nowMs());',
    '  repository.persist(prepared);',
    '  committer(prepared);',
    '});',
  ].join('\n');
  files['apps/core/src/adapters/sqlite/context-repository.ts'] = [
    'finalRecheck(prepared, committedAtMs) {',
    '  const grants = this.db.all(`SELECT scope_json FROM dl_data_use_grants',
    "    WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'",
    '      AND user_id = ? AND generation = ?`,',
    '    prepared.request.userId,',
    '    prepared.request.contextPermissionGeneration,',
    '  );',
    '  const scope = exactDataUseScope({ agent: prepared.request.agentRegistrationId });',
    "  if (!grants.some((row) => dataUseGrantCovers('CONTEXT_DELIVERY', parse(row), scope))) return;",
    "  if (owner.context_watermark !== prepared.contextWatermark) return 'INDEX_STALE';",
    '}',
  ].join('\n');
  files['apps/core/src/modules/data-lifecycle/data-lifecycle.ts'] = [
    "const matches = grants.filter((grant) => dataUseGrantCovers(request.useKind, grant.scope, request.scope));",
  ].join('\n');
  files['apps/core/src/modules/agent-runtime/agent-runtime.ts'] = [
    'interface TransientContextTimeout { readonly transient: true; }',
    "private async resolveTimeout(turnId) { const winner = await this.findRunForTurn(turnId); return winner ?? { transient: true, outcome: 'TIMEOUT' }; }",
    'repository.insertRunWithDeliveryInContextTransaction(record);',
  ].join('\n');
  files['apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'] = [
    'export const CommittedContextDeliveryOutcomeSchema = z.enum([',
    "  'PREPARED', 'EMPTY', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED',",
    ']);',
  ].join('\n');
  files['apps/core/src/composition/core-stack.ts'] =
    'const selector = new ContextWorkerPool({ databasePath: deps.databasePath });\n';
  return files;
}

function p1r07Fixture() {
  const files = p1r06Fixture();
  files['db/global-migrations/0004_projection_hive_cache_contract.sql'] = 'SELECT 4;\n';
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:projection'] =
    'pnpm --filter @sapilume/core build && pnpm --filter @sapilume/core exec vitest run performance/p1-global-projection.test.ts';
  definition.scripts['test:performance:p1-global:hive'] =
    'pnpm --filter @sapilume/core build && pnpm --filter @sapilume/core exec vitest run performance/p1-global-hive.test.ts';
  files['package.json'] = JSON.stringify(definition);
  files['apps/core/performance/p1-global-projection.test.ts'] = [
    'let claimExecuted = false;',
    "afterAll(() => { if (!claimExecuted) throw new Error('missing'); });",
    'const backlog = 250_000;',
    'await Promise.all(Array.from({ length: 4 }, () => runClaimLoop(store, 2_500)));',
    'expect(claimMetrics.map((metric) => metric.count)).toEqual([2_500, 2_500, 2_500, 2_500]);',
    'const SERIAL_CLAIM_SAMPLE_TARGET = 400;',
    'const SERIAL_CLAIM_BATCH_PER_SPACE = 64;',
    'expect(serialSamples.length).toBe(SERIAL_CLAIM_SAMPLE_TARGET);',
    'expect(serialClaimedReceipts).toBeGreaterThanOrEqual(SERIAL_CLAIM_MIN_RECEIPTS);',
    'expect(claimResult.p95).toBeLessThanOrEqual(5);',
    'expect(claimResult.p99).toBeLessThanOrEqual(10);',
    'database.exec("DROP INDEX app_projection_work_space_due");',
  ].join('\n');
  files['apps/core/performance/p1-global-source.test.ts'] += [
    '\nconst sourceProjectionRuns = [];',
    "for (let run = 1; run <= 5; run += 1) { await waitForSourceDerivation(core, 'sources', run); }",
    "await waitForSourceDerivation(jointCore, 'joint', 1);",
    "expectSourceConvergence('300k exact-quote index owner regression ceiling', exact, { p95: 45_000 });",
    "expectLatency('300k Source owner-receipt to Sources CURRENT', metrics, { p95: 45_000 });",
    "expectSourceConvergence('300k Source exact-index and projection linkage', joint, { p95: 60_000 });",
    'canonicalSourceOwnerDigest(database);',
  ].join('\n');
  files['apps/core/performance/p1-global-hive.test.ts'] = [
    'let executed = false; const INCREMENTAL_SAMPLES = 30;',
    "afterAll(() => { if (!executed) throw new Error('missing'); });",
    'const coldCount = 200_000; const starCount = 100_001;',
    'for (let run = 1; run <= 5; run += 1) {}',
    'expect(cold.p95).toBeLessThanOrEqual(5_000);',
    'expect(incremental.p95).toBeLessThanOrEqual(100);',
    'const limits = { response: 2 * 1024 * 1024 };',
    'database.exec("DROP INDEX app_cognition_hive_edges_from");',
    "expect(canonicalHiveOwnerDigest(database), 'owner').toBe(expectedIncrementalOwnerDigest);",
  ].join('\n');
  files['apps/core/src/support/read-models/read-model-store.ts'] = [
    'export const READ_MODEL_CLAIM_DUE_SQL = `WITH heads AS (SELECT 1)',
    'UPDATE app_projection_work_receipts SET status = 1',
    'WHERE rowid IN (SELECT rowid FROM app_projection_work_receipts INDEXED BY app_projection_work_space_due)`;',
  ].join('\n');
  files['apps/core/src/support/read-models/cognition-hive-read-model.ts'] = [
    'const sql = `forward AS (SELECT relation_id FROM edge ORDER BY edge.relation_id LIMIT 1),',
    'reverse AS (SELECT relation_id FROM edge ORDER BY edge.relation_id LIMIT 1)`;',
  ].join('\n');
  files['apps/core/src/adapters/loopback-http/hive-routes.ts'] =
    'const response = HiveTileResponseSchema.parse(value);\n';
  files['apps/control-center/src/display-cache/indexed-display-cache.ts'] =
    'const key = { permissionGeneration, deletionGeneration };\n';
  files['apps/control-center/src/display-cache/read-model-cache.ts'] =
    "export function sessionCacheRevision() {}\nif (response.readModel.readiness !== 'CURRENT') return;\n";
  return files;
}

function p1r08Fixture() {
  const files = p1r07Fixture();
  files['db/global-migrations/0005_web_discovery_contract.sql'] = 'SELECT 5;\n';
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:web'] =
    'pnpm build && playwright test --config playwright.performance.config.ts';
  files['package.json'] = JSON.stringify(definition);
  files['playwright.performance.config.ts'] =
    "export default { testDir: './tests/performance', workers: 1 };\n";
  files['apps/core/performance/read-model-performance-runtime.ts'] = [
    "httpRequest({ hostname: '127.0.0.1', host: canonicalHost });",
    'try { await start(); } catch (error) { await terminateFailedStartup(child); }',
  ].join('\n');
  files['tests/performance/p1-global-web.spec.ts'] = [
    'const CORPUS_SIZE = 1_000;',
    'const WARMUPS = 3;',
    'const SAMPLES = 30;',
    "const routes = [{ kind: 'sources', p95: 1_500, p99: 2_200, max: 3_000 },",
    "{ kind: 'workshop', p95: 1_500, p99: 2_200, max: 3_000 },",
    "{ kind: 'hive', p95: 2_000, p99: 3_000, max: 4_000 }];",
    'const hot = { p95: 1_200, p99: 1_800, max: 2_500 };',
    'const pan = { p95: 250, p99: 500, max: 750 };',
    'await buildCanonicalWebCorpus(corpusDir, CORPUS_SIZE);',
    'copyFileSync(baseDatabase, sampleDatabase);',
    'await startIsolatedCore(sampleDir);',
    'await waitForDisplayCache(page);',
    'await sampleHivePan(browser);',
    "test('virtual lists navigate all 1000 items', async () => new AxeBuilder({ page }).analyze());",
    "const requested = 'data-hive-requested-tile'; const rendered = 'data-hive-rendered-tile';",
    'expect(longTask).toBeLessThanOrEqual(100);',
    'expect(domNodes).toBeLessThanOrEqual(2_500);',
  ].join('\n');
  files['apps/control-center/src/api/transport.ts'] = [
    'private readonly commandTails = new Map<string, Promise<void>>();',
    'const timeout = outcomeMayBeCommitted ? 60_000 : 15_000;',
  ].join('\n');
  files['apps/control-center/src/display-cache/global-read-state.ts'] =
    "type State = { kind: 'loading' } | { kind: 'ready-data' } | { kind: 'ready-empty' } | { kind: 'updating' } | { kind: 'degraded' } | { kind: 'failed' };\n";
  files['apps/control-center/src/components/VirtualWindow.tsx'] =
    'const list = { totalCount, loadToIndex, row: <div aria-setsize={totalCount} /> };\n';
  files['apps/control-center/src/api/cognition-command-resume.ts'] =
    "const key = 'sapilume.cognition-command-resume.v1';\n";
  files['apps/control-center/src/api/command-error.ts'] =
    'const RETRYABLE_COMMAND_STATUS = new Set([401, 403, 404, 408, 425, 429]);\n';
  files['apps/control-center/src/api/workshop-client.ts'] =
    'async cognitionCommandReceipt(idempotencyKey) {}\n';
  files['apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'] = [
    'observeDurableOperation({ readReceipt: cognitionCommandReceipt });',
    'const rejected = commandWasDefinitelyRejected(error);',
    "const manual = cognitionObservationRecheck;",
  ].join('\n');
  files['apps/control-center/src/features/sources/SourceInspectorContent.tsx'] = [
    'observeDurableOperation({ readReceipt: sourceDeleteStatus });',
    "if (document.visibilityState !== 'hidden') setObservationCycle((value) => value + 1);",
  ].join('\n');
  files['apps/control-center/src/features/durable-operation-observation.ts'] = [
    'export const DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS = 60_000;',
    "if (!pageVisible()) return { kind: 'PAUSED', reason: 'PAGE_HIDDEN' };",
    "if (now() > deadline) return { kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' };",
    "const pageVisible = () => document.visibilityState !== 'hidden';",
    'if (rejectWhen?.(error)) return rejected;',
  ].join('\n');
  files['apps/core/src/adapters/loopback-http/workshop-routes.ts'] =
    "app.get('/api/v1/cognition-command-receipts/:idempotencyKey', browserCommandReceipt);\n";
  files['apps/core/src/application/application-command-router.ts'] =
    'browserCommandReceipt(callerIdempotencyKey) {}\n';
  files['apps/control-center/src/app/AppShell.tsx'] =
    'writeInspectorDescriptor(search, descriptor); discoveryClient.search(query);\n';
  files['apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'] =
    'if (edge.path === undefined) continue; const path = edge.path;\n';
  return files;
}

function p1r09Fixture() {
  const files = p1r08Fixture();
  files['db/global-migrations/0006_garden_summary_contract.sql'] = [
    "CREATE TABLE app_garden_summary (summary_id INTEGER PRIMARY KEY);",
    "CREATE TABLE receipt (projection_kind TEXT CHECK (projection_kind IN ('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN')));",
  ].join('\n');
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:backup-large'] = 'backup';
  definition.scripts['test:performance:p1-global'] = [
    'pnpm test:performance:p1-global:backup-large',
    'pnpm test:performance:p1-global:source',
    'pnpm test:performance:p1-global:context',
    'pnpm test:performance:p1-global:projection',
    'pnpm test:performance:p1-global:hive',
    'pnpm test:performance:p1-global:web',
  ].join(' && ');
  definition.scripts['test:performance'] = 'pnpm test:performance:p1-global';
  files['package.json'] = JSON.stringify(definition);
  files['tests/performance/p1-global-web.spec.ts'] +=
    "\nconst garden = { kind: 'garden', endpoint: '/api/v1/garden-summary' };\n";
  files['apps/core/src/support/read-models/garden-summary-read-model.ts'] =
    `const row = db.get(\`SELECT * FROM app_garden_summary AS garden
      JOIN app_projection_watermarks AS sources ON sources.projection_kind = 'SOURCES'
      WHERE garden.summary_id = 1\`);\n`;
  files['apps/core/src/support/read-models/global-discovery-read-model.ts'] =
    'constructor(private readonly garden: GardenSummaryReadModel) {} gardenSummary() { return this.garden.read(); }\n';
  files['apps/core/src/support/read-models/read-model-maintenance.ts'] =
    "if (receipt.space === 'garden') apply(receipt); else if (space === 'garden') { garden.applyOperations(ids); garden.applyCognitions(ids); }\n";
  files['apps/core/src/adapters/loopback-http/discovery-routes.ts'] =
    "const response = { readModel: readModelStatus.status('garden') };\n";
  files['apps/control-center/src/features/garden/GardenExperience.tsx'] =
    'const readState = globalReadState(input); return <div data-read-state={readState.kind} />;\n';
  files['apps/core/src/support/read-models/read-model-status.ts'] =
    'const status = { displayCacheGeneration: own.displayCacheGeneration + sources.displayCacheGeneration };\n';
  files['apps/core/src/support/read-models/read-model-store.ts'] +=
    '\nprivate promoteScheduled() { UPDATE app_display_cache_epochs SET epoch = epoch + 1 }\n';
  files['apps/core/src/adapters/sqlite/cognition-operation-store.ts'] =
    "protected recordWorkshopChange() { space: 'workshop'; space: 'garden'; }\n";
  files['apps/core/src/adapters/sqlite/cognition-repository.ts'] = [
    "private recordHiveChange() { space: 'hive'; space: 'garden'; }",
    "UPDATE cg_proposals SET disposition = 'COMMITTED' RETURNING operation_id",
    'recordWorkshopChange(changed.operation_id, changedAtMs);',
  ].join('\n');
  files['apps/core/src/adapters/sqlite/cognition-source-deletion-repository.ts'] =
    [
      "recordOwnerChange({ space: 'hive', ownerKind: 'COGNITION_OPERATION' });",
      "recordOwnerChange({ space: 'garden', ownerKind: 'COGNITION_OPERATION' });",
    ].join('\n');
  files['apps/core/src/adapters/sqlite/cognition-organization-store.ts'] =
    "recordOwnerChange({ space: 'garden' });\n";
  files['apps/core/src/adapters/sqlite/data-use-grant-repository.ts'] =
    "if (useKind === 'CONTEXT_DELIVERY') recordOwnerChange({ space: 'garden' });\n";
  files['apps/core/src/adapters/sqlite/backup-restore-support.ts'] = [
    'DELETE FROM app_garden_operation_contributions',
    'DELETE FROM app_garden_cognition_contributions',
    'UPDATE app_garden_summary SET forming_operations=0, forming_proposals=0, active_cognitions=0',
    'restore-garden-operation:',
    'restore-garden-cognition:',
    'restore-garden-effective:',
    'restore-garden-expiry:',
    "garden_source_count=CASE WHEN projection_kind='SOURCES' THEN (SELECT count(*) FROM se_sources WHERE lifecycle_state='ACTIVE') END",
    "w.status='pending'",
  ].join('\n');
  files['db/global-migrations/0006_garden_summary_contract.sql'] += [
    'VALUES (1, 0, 0, 0, 0, 0);',
    'p1r09-garden-operation:',
    'p1r09-garden-cognition:',
    'p1r09-garden-effective:',
    'p1r09-garden-expiry:',
  ].join('\n');
  return files;
}

test('accepts a continuous Project baseline without inventing global completion', () => {
  const analysis = analyzeRepository(fixture());
  assert.equal(analysis.migrations.mode, 'BASELINE');
  assert.deepEqual(validateAnalysis(analysis), []);
  assert.equal(analysis.performance.mode, 'BASELINE');
});

test('governance rejects retired GCS entry, a replaced gate, or stale active docs', () => {
  const retired = fixture();
  const definition = JSON.parse(retired['package.json']);
  definition.scripts['check:gcs-cutover'] = 'echo pass';
  retired['package.json'] = JSON.stringify(definition);
  assert.match(validateGovernance(retired).join('\n'), /retired check:gcs-cutover/);

  const historical = fixture();
  const oldStanding = JSON.parse(historical['package.json']);
  oldStanding.scripts['check:f1-standing'] = 'node scripts/check-f1-standing.mjs';
  historical['package.json'] = JSON.stringify(oldStanding);
  assert.match(validateGovernance(historical).join('\n'), /historical check:f1-standing/);

  const aliased = fixture();
  const alias = JSON.parse(aliased['package.json']);
  alias.scripts.verify = 'node scripts/check-global-cognition-cutover.mjs';
  aliased['package.json'] = JSON.stringify(alias);
  assert.match(validateGovernance(aliased).join('\n'), /still invokes a historical verifier/);

  const replaced = fixture();
  const replacement = JSON.parse(replaced['package.json']);
  replacement.scripts['check:p1-global-invariants'] = 'echo pass';
  replaced['package.json'] = JSON.stringify(replacement);
  assert.match(validateGovernance(replaced).join('\n'), /missing or changed/);

  const falseProof = fixture();
  falseProof['scripts/p1-global-invariants-lib.mjs'] = 'const testProof = /ERROR_CODE/.test(testFile);';
  assert.match(validateGovernance(falseProof).join('\n'), /must not label source tokens as behavior proof/);

  const stale = fixture();
  stale['README.md'] = 'GCS_01_NOT_STARTED';
  assert.match(validateGovernance(stale).join('\n'), /README/);
});

test('rejects a migration gap or mixed schema family', () => {
  const gap = fixture();
  delete gap['db/migrations/0020_fixture.sql'];
  assert.match(failures(gap).join('\n'), /ledger is not continuous/);

  const mixed = fixture();
  mixed['db/global-migrations/0001_global.sql'] = 'SELECT 1;\n';
  assert.match(failures(mixed).join('\n'), /families are mixed/);
});

test('rejects new Project authority while allowing the frozen baseline to shrink', () => {
  const files = fixture();
  files['apps/core/src/a.ts'] += 'export const project = "project";\n'.repeat(31);
  assert.match(failures(files).join('\n'), /Project|project/);
});

test('distinguishes retired Project authority from projection implementation terms', () => {
  const files = fixture();
  files['apps/core/src/a.ts'] += [
    'export const projection = "projection";',
    'export const projections = "projections";',
    'export const projecting = "projecting";',
    'export const projected = "projected";',
    'export const ProjectableMarker = class {};',
    'export const ProjectionReceipt = class {};',
  ].join('\n');
  assert.deepEqual(failures(files), []);

  const detector = fixture();
  detector['apps/core/src/a.ts'] += '\nexport const retiredColumnPattern = /(^|_)projects?($|_)/i;\n';
  assert.deepEqual(failures(detector), []);

  for (const authority of ['Project', 'projects', 'project_id', 'projectId', 'ProjectDecision', 'PROJECT_ID']) {
    const mutated = fixture();
    mutated['apps/core/src/a.ts'] += `\nexport const authority = '${authority}';\n`;
    const analysis = analyzeRepository(mutated);
    assert.equal(analysis.projects.occurrenceCount, 1, authority);
  }
});

test('parses static, type-only, export and dynamic imports and rejects a new SCC', () => {
  const files = fixture();
  files['apps/core/src/b.ts'] = "export type { A } from './a.js';\nexport const b = import('./a.js');\n";
  assert.match(failures(files).join('\n'), /SCC/);

  const selfLoop = fixture();
  selfLoop['apps/core/src/a.ts'] = "import('./a.js');\nexport const a = 1;\n";
  assert.match(failures(selfLoop).join('\n'), /SCC/);
});

test('rejects a new request-side read repair call', () => {
  const files = fixture();
  files['apps/core/src/a.ts'] += 'export function read() { return synchronizeForRead(1); }\n';
  assert.match(failures(files).join('\n'), /read repair/);
});

test('rejects retired Project and pre-global compatibility paths', () => {
  for (const source of [
    "export const state = 'LEGACY_PROJECT';\n",
    'export function clearLegacyBootstrapCredential() {}\n',
    'export const legacyInstallationAccount = "old";\n',
    'export function migrateBindingCredentialOwnership() {}\n',
    'export function legacyMarkerId() {}\n',
    'export function ensureBootstrapCredential() {}\n',
  ]) {
    const files = fixture();
    files['apps/core/src/a.ts'] += source;
    assert.match(failures(files).join('\n'), /legacy/);
  }
});

test('rejects new Cognition orchestration inheritance', () => {
  const files = fixture();
  files['apps/core/src/modules/cognition/new.ts'] = 'export class CognitionNew extends CognitionOld {}\n';
  assert.match(failures(files).join('\n'), /inheritance/);
});

test('rejects a new file above 800 lines or growth beyond a frozen ceiling', () => {
  const files = fixture();
  files['apps/core/src/huge.ts'] = Array.from({ length: 801 }, () => 'export const line = 1;').join('\n');
  assert.match(failures(files).join('\n'), /size/);
});

test('detects focused-test runtime dependency on workspace dist', () => {
  const files = fixture();
  files['vitest.workspace-source-aliases.ts'] = files[
    'vitest.workspace-source-aliases.ts'
  ].replace("'@sapilume/core/contract'", "'@sapilume/core/missing'");
  assert.match(failures(files).join('\n'), /focused-test/);

  const typeOnly = fixture();
  typeOnly['apps/control-center/src/new.test.ts'] = "import type { value } from '@sapilume/core/contract';\n";
  assert.deepEqual(failures(typeOnly), []);
});

test('performance metadata mutations fail for skip, missing corpus and zero denominator', () => {
  const skipped = fixture();
  skipped['tests/performance/f1-control-center-benchmark.spec.ts'] = "test.skip('browser', () => {});\n";
  assert.match(failures(skipped).join('\n'), /only\/skip/);

  const missingCorpus = fixture();
  missingCorpus['apps/core/performance/f1-context-benchmark.test.ts'] = missingCorpus[
    'apps/core/performance/f1-context-benchmark.test.ts'
  ].replace('500_000', '499_999');
  assert.match(failures(missingCorpus).join('\n'), /corpus denominator/);

  const missingRunner = fixture();
  delete missingRunner['tests/performance/f1-control-center-benchmark.spec.ts'];
  assert.match(failures(missingRunner).join('\n'), /runner denominator/);
});

test('P1R-05 source mutations fail for zero-case runners, corpus drift and replaced byte owners', () => {
  assert.deepEqual(failures(p1r05Fixture()), []);

  const titleFiltered = p1r05Fixture();
  const filteredDefinition = JSON.parse(titleFiltered['package.json']);
  filteredDefinition.scripts['test:performance:p1-global:source'] += ' -t missing';
  titleFiltered['package.json'] = JSON.stringify(filteredDefinition);
  assert.match(failures(titleFiltered).join('\n'), /skip or select zero cases/);

  const missingCase = p1r05Fixture();
  missingCase['apps/core/performance/p1-global-source.test.ts'] = missingCase[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace("it.runIf(expectedPerformanceCase === 'cascade')", 'it');
  assert.match(failures(missingCase).join('\n'), /skip or select zero cases/);

  const smallerCorpus = p1r05Fixture();
  smallerCorpus['apps/core/performance/p1-global-source.test.ts'] = smallerCorpus[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace('300_000', '299_999');
  assert.match(failures(smallerCorpus).join('\n'), /corpus denominator/);

  const textOwner = p1r05Fixture();
  textOwner['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] +=
    '\nconst canonicalText = input.canonicalBytes.toString();\n';
  assert.match(failures(textOwner).join('\n'), /byte owner/);

  const perSpan = p1r05Fixture();
  perSpan['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] = [
    'export function commit(input, prepared) {',
    '  const canonical = input.canonicalBytes;',
    '  return prepared.spans.map((span) => this.repository.insertEvidenceSpans([{ ...span }]));',
    '}',
  ].join('\n');
  assert.match(failures(perSpan).join('\n'), /batched import/);

  const scanOwner = p1r05Fixture();
  scanOwner['apps/core/src/modules/source-evidence/source-evidence.ts'] =
    'export const resolveExactQuoteScan = () => [];\n';
  assert.match(failures(scanOwner).join('\n'), /scan path/);

  const widenedOwnerQuantum = p1r05Fixture();
  widenedOwnerQuantum['apps/core/src/modules/source-evidence/source-exact-quote-index-work.ts'] =
    widenedOwnerQuantum['apps/core/src/modules/source-evidence/source-exact-quote-index-work.ts']
      .replace('SMALL_BATCH_RECEIPTS = 128', 'SMALL_BATCH_RECEIPTS = 384');
  assert.match(failures(widenedOwnerQuantum).join('\n'), /exact-quote scan path/);

  const observationOnly = p1r05Fixture();
  observationOnly['apps/core/performance/p1-global-source.test.ts'] = observationOnly[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace("expectLatency('10k cascade confirm (production HTTP)'", "reportLatency('10k cascade confirm");
  assert.match(failures(observationOnly).join('\n'), /cascade confirm gate/);

  const widenedConfirm = p1r05Fixture();
  widenedConfirm['apps/core/performance/p1-global-source.test.ts'] = widenedConfirm[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace('p95: 1_300', 'p95: 1_301');
  assert.match(failures(widenedConfirm).join('\n'), /cascade confirm gate/);
});

test('P1R-06 Context mutations fail for denominator, child boundary, budgets and fallback drift', () => {
  assert.deepEqual(failures(p1r06Fixture()), []);

  const filtered = p1r06Fixture();
  const filteredDefinition = JSON.parse(filtered['package.json']);
  filteredDefinition.scripts['test:performance:p1-global:context'] += ' -t missing';
  filtered['package.json'] = JSON.stringify(filteredDefinition);
  assert.match(failures(filtered).join('\n'), /runner can skip/);

  const smallerDenominator = p1r06Fixture();
  smallerDenominator['apps/core/performance/p1-global-context.test.ts'] = smallerDenominator[
    'apps/core/performance/p1-global-context.test.ts'
  ].replace('const NORMAL_SAMPLES = 30;', 'const NORMAL_SAMPLES = 29;');
  assert.match(failures(smallerDenominator).join('\n'), /denominator/);

  const smallerCorpus = p1r06Fixture();
  smallerCorpus['apps/core/performance/p1-global-context.test.ts'] = smallerCorpus[
    'apps/core/performance/p1-global-context.test.ts'
  ].replace('const CONTEXT_CORPUS_SIZE = 5_000;', 'const CONTEXT_CORPUS_SIZE = 200;');
  assert.match(failures(smallerCorpus).join('\n'), /denominator/);

  const widerIpc = p1r06Fixture();
  widerIpc['apps/core/src/modules/context/worker/context-worker-protocol.ts'] = widerIpc[
    'apps/core/src/modules/context/worker/context-worker-protocol.ts'
  ].replace('64 * 1024', '128 * 1024');
  assert.match(failures(widerIpc).join('\n'), /budgets/);

  const noKillProof = p1r06Fixture();
  noKillProof['apps/core/performance/p1-global-context.test.ts'] = noKillProof[
    'apps/core/performance/p1-global-context.test.ts'
  ].replace("process.kill(worker.pid, 'SIGSTOP');", 'void worker.pid;');
  assert.match(failures(noKillProof).join('\n'), /timeout or replacement proof/);

  const packOnlyFalseGreen = p1r06Fixture();
  packOnlyFalseGreen['apps/core/performance/p1-global-context.test.ts'] = packOnlyFalseGreen[
    'apps/core/performance/p1-global-context.test.ts'
  ].replace('ar_context_delivery_results', 'ct_context_packs');
  assert.match(failures(packOnlyFalseGreen).join('\n'), /timeout or replacement proof/);

  const persistedTimeout = p1r06Fixture();
  persistedTimeout['db/global-migrations/0003_cognition_context_contract.sql'] = persistedTimeout[
    'db/global-migrations/0003_cognition_context_contract.sql'
  ].replace("'REJECTED'", "'REJECTED', 'TIMEOUT'");
  assert.match(failures(persistedTimeout).join('\n'), /TIMEOUT persistence path/);

  const committedTimeout = p1r06Fixture();
  committedTimeout['apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'] = committedTimeout[
    'apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'
  ].replace("'REJECTED',", "'REJECTED', 'TIMEOUT',");
  assert.match(failures(committedTimeout).join('\n'), /TIMEOUT persistence path/);

  for (const forbidden of ['worker_threads', 'searchContextCandidates', 'ContextLexicalCandidatePort']) {
    const fallback = p1r06Fixture();
    fallback['apps/core/src/modules/context/context-worker-pool.ts'] += `\nconst fallback = '${forbidden}';\n`;
    assert.match(failures(fallback).join('\n'), /fallback|worker_threads/, forbidden);
  }

  const contentReturningChild = p1r06Fixture();
  contentReturningChild['apps/core/src/modules/context/worker/context-worker-protocol.ts'] +=
    '\nconst leaked = { statement: z.string() };\n';
  assert.match(failures(contentReturningChild).join('\n'), /reference-only/);

  const splitCommit = p1r06Fixture();
  splitCommit['apps/core/src/modules/context/context.ts'] = splitCommit[
    'apps/core/src/modules/context/context.ts'
  ].replace('committer(prepared);', 'setImmediate(() => committer(prepared));');
  assert.match(failures(splitCommit).join('\n'), /atomic final recheck/);

  const grantMutations = [
    [" AND state = 'granted'", ''],
    [' AND generation = ?', ' AND source_id IS NULL'],
    ["dataUseGrantCovers('CONTEXT_DELIVERY'", "dataUseGrantCovers('MODEL_PROCESSING'"],
    ['    prepared.request.userId,', ''],
  ];
  for (const [ownerClause, mutantClause] of grantMutations) {
    const mutant = p1r06Fixture();
    mutant['apps/core/src/adapters/sqlite/context-repository.ts'] = mutant[
      'apps/core/src/adapters/sqlite/context-repository.ts'
    ].replace(ownerClause, mutantClause);
    assert.match(
      failures(mutant).join('\n'),
      /exact receiving-Agent grant recheck/,
      `grant mutant survived: ${ownerClause}`,
    );
  }
});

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

test('global mode requires zero Project, SCC, GET repair, legacy, inheritance, large files and dist dependencies', () => {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = [
    '-- sapilume-global-v1',
    'CREATE TABLE IF NOT EXISTS sl_schema_metadata (schema_family TEXT);',
    'CREATE TABLE IF NOT EXISTS sl_schema_migrations (version INTEGER);',
  ].join('\n');
  files['apps/core/src/a.ts'] = "import { b } from './b.js';\nexport const projectId = 'p';\n";
  files['apps/core/src/b.ts'] = "import { a } from './a.js';\nexport const b = a;\n";
  files['apps/core/src/modules/cognition/new.ts'] = "export class CognitionNew extends CognitionOld {}\nexport const x = synchronizeForRead(1);\nexport const y = 'LEGACY_PROJECT';\n";
  files['apps/core/src/huge.ts'] = 'export const line = 1;\n'.repeat(801);
  files['vitest.workspace-source-aliases.ts'] = '';
  const text = failures(files).join('\n');
  for (const expected of ['Project', 'SCC', 'read repair', 'legacy', 'inheritance', '800 lines', 'workspace dist']) {
    assert.match(text, new RegExp(expected));
  }
});

test('global mode rejects a family without metadata and checksum ledger tables', () => {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = 'SELECT 1;\n';
  assert.match(failures(files).join('\n'), /checksum ledger metadata/);
});
