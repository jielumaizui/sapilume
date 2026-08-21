import { analyzeRepository, validateAnalysis, validateGovernance, INVARIANT_COMMAND } from './p1-global-invariants-lib.mjs';

export function packageJson(name, exports = undefined) {
  return JSON.stringify({ name, type: 'module', exports });
}

export function fixture() {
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

export function failures(files) {
  return validateAnalysis(analyzeRepository(files));
}

export function p1r05Fixture() {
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
  files['apps/core/src/modules/source-evidence/source-evidence.ts'] = [
    'const EXACT_QUOTE_TIMER_TURN_BUDGET_MS = 8;',
    'if (nowMs >= this.exactQuoteTimerTurnDeadlineMs) {',
    '  await scheduler.wait(0);',
    '  this.exactQuoteTimerTurnDeadlineMs = performance.now() + EXACT_QUOTE_TIMER_TURN_BUDGET_MS;',
    '}',
  ].join('\n');
  files['apps/core/src/support/durable-work/durable-work-runner.ts'] = [
    'start(intervalMs: number, options: StartOwnerWorkOptions = {}) {',
    '  if (options.initialPass !== false) this.startTick(lane, controller);',
    '}',
    'async withForegroundPriority<T>(operation: () => Promise<T>) {',
    '  this.foregroundPriorityHolders += 1;',
    '  try { return await operation(); } finally {',
    '    this.foregroundPriorityHolders -= 1;',
    "    if (this.foregroundPriorityHolders === 0) this.startTick('MAINTENANCE', controller);",
    '  }',
    '}',
    "if (lane === 'MAINTENANCE' && this.foregroundPriorityHolders > 0) return 0;",
  ].join('\n');
  files['apps/core/src/application/application-command-router.ts'] = [
    'return this.dependencies.foregroundWork.withForegroundPriority(() => browser());',
    'return this.dependencies.foregroundWork.withForegroundPriority(() => connector());',
  ].join('\n');
  files['apps/core/src/composition/core-stack.ts'] = 'const router = { foregroundWork: durableWorkRunner };\n';
  files['apps/core/src/composition/core-stack-lifecycle.ts'] =
    'durableWorkRunner.start(intervalMs, { initialPass: false });\n';
  files['apps/core/src/composition/root.ts'] =
    "durableWorkRunner.start(intervalMs, { lanes: ['CAPTURE'] });\n";
  return files;
}

export function p1r06Fixture() {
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
    'export const CONTEXT_WORKER_IPC_MAX_BYTES = 128 * 1024;',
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
    'this.dependencies.repository.transact(() => {',
    '  const current = this.dependencies.evidenceAnswer.isCurrent(prepared.evidenceAnswer)',
    '    ? prepared',
    '    : downgradeStaleAnswer(prepared);',
    '  this.dependencies.repository.finalRecheck(current, this.dependencies.nowMs());',
    '  this.dependencies.repository.persist(current);',
    '  committer(current);',
    '});',
  ].join('\n');
  files['apps/core/src/adapters/sqlite/context-repository.ts'] = [
    'finalRecheck(prepared, committedAtMs) {',
    "  const permissionGeneration = this.db.get(`SELECT current_generation FROM dl_data_use_generations WHERE use_kind = 'CONTEXT_DELIVERY'`);",
    '  if (permissionGeneration !== prepared.request.contextPermissionGeneration) return;',
    '  const grants = this.db.all(`SELECT scope_json FROM dl_data_use_grants',
    "    WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'",
    '      AND user_id = ?`,',
    '    prepared.request.userId,',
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
  files['apps/core/src/composition/core-stack.ts'] +=
    'const selector = buildRetrievalStack();\n';
  files['apps/core/src/composition/retrieval-stack.ts'] =
    'const selector = new ContextWorkerPool({ databasePath: input.databasePath });\n';
  return files;
}

export function p1r07Fixture() {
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
    'const encode = (edgeCount, byteTrimmed) => JSON.stringify(responseFor(edgeCount, byteTrimmed));\n';
  files['apps/control-center/src/api/hive-client.ts'] = [
    'return this.transport.read(',
    '  HiveTileResponseSchema,',
    "  '/api/v1/cognition-hive/tiles',",
    ');',
  ].join('\n');
  files['apps/control-center/src/display-cache/indexed-display-cache.ts'] =
    'const key = { permissionGeneration, deletionGeneration };\n';
  files['apps/control-center/src/display-cache/read-model-cache.ts'] =
    "export function sessionCacheRevision() {}\nif (response.readModel.readiness !== 'CURRENT') return;\n";
  return files;
}

export function p1r08Fixture() {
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
  files['apps/core/performance/source-core-process.mjs'] =
    'const EVENT_LOOP_DELAY_RESOLUTION_MS = 10;\n' +
    'const lag = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });\n' +
    'lag.percentile(99) / 1_000_000 - EVENT_LOOP_DELAY_RESOLUTION_MS;\n';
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
  files['apps/core/src/application/application-command-router.ts'] +=
    'browserCommandReceipt(callerIdempotencyKey) {}\n';
  files['apps/control-center/src/app/AppShell.tsx'] =
    'writeInspectorDescriptor(search, descriptor); discoveryClient.search(query);\n';
  files['apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'] =
    'if (edge.path === undefined) continue; const path = edge.path;\n';
  return files;
}

export function p1r09Fixture() {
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
  definition.scripts['test:performance:p2-consolidation'] = 'consolidation';
  definition.scripts['test:performance:p2-hybrid'] = 'hybrid';
  definition.scripts['test:performance:p2-quality'] = 'quality';
  definition.scripts['test:performance:p2-evidence-answer'] = 'evidence-answer';
  definition.scripts['test:performance'] = [
    'pnpm test:performance:p1-global',
    'pnpm test:performance:p2-consolidation',
    'pnpm test:performance:p2-hybrid',
    'pnpm test:performance:p2-quality',
    'pnpm test:performance:p2-evidence-answer',
  ].join(' && ');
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


export { analyzeRepository, validateAnalysis, validateGovernance };
