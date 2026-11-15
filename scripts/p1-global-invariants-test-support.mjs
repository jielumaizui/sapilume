import { INVARIANT_COMMAND } from './p1-global-invariants-baseline.mjs';
import { analyzeRepository, validateAnalysis, validateGovernance } from './p1-global-invariants-lib.mjs';

export function packageJson(name, exports = undefined) {
  return JSON.stringify({ name, type: 'module', exports });
}

export function fixture() {
  const files = {
    'package.json': JSON.stringify({
      scripts: {
        'check:p1-global-invariants': INVARIANT_COMMAND,
      },
    }),
    'README.md': '# Current P1R\n',
    'AGENTS.md': '# Current P1R\n',
    'apps/core/package.json': packageJson('@sapilume/core', {
      './contract': { types: './src/contract.ts', import: './dist/contract.js' },
    }),
    'apps/control-center/package.json': packageJson('@sapilume/control-center'),
    'packages/contracts/package.json': packageJson('@sapilume/contracts'),
    'vitest.workspace-source-aliases.ts': ['const aliases = [', "  ['@sapilume/core/contract', 'apps/core/src/contract.ts'],", '];'].join('\n'),
    'apps/control-center/vitest.config.ts': [
      "import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';",
      'workspaceSourceAliases();',
    ].join('\n'),
    'apps/core/vitest.config.ts': ["import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';", 'workspaceSourceAliases();'].join(
      '\n',
    ),
    'apps/core/vitest.performance.config.ts': [
      "import { defineConfig } from 'vitest/config';",
      "import { workspaceTestCache } from '../../vitest.workspace-cache.js';",
      'export default defineConfig({',
      '  ...workspaceTestCache(import.meta.url),',
      '  test: {',
      "    environment: 'node',",
      String.raw`    server: { deps: { external: [/[/\\](?:apps|packages)[/\\][^/\\]+[/\\]dist[/\\]/] } },`,
      "    reporters: ['default'],",
      "    include: ['performance/**/*.test.ts'],",
      "    setupFiles: ['./performance/loopback-localhost-lookup.ts'],",
      '    fileParallelism: false,',
      '    maxWorkers: 1,',
      '  },',
      '});',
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
  definition.scripts['test:performance:p1-global:source'] = 'pnpm build && node scripts/run-p1-global-source-performance.mjs';
  files['package.json'] = JSON.stringify(definition);
  files['scripts/run-p1-global-source-performance.mjs'] = [
    'let exitCode = 0;',
    "for (const performanceCase of ['source', 'cascade']) {",
    "  const result = spawnSync(process.execPath, [pnpmEntrypoint, 'performance/p1-global-source.test.ts'], {",
    '    env: { ...process.env, SAPILUME_SOURCE_PERFORMANCE_CASE: performanceCase },',
    '  });',
    '  if (result.status !== 0) exitCode = result.status ?? 1;',
    '}',
    'process.exitCode = exitCode;',
  ].join('\n');
  files['apps/core/performance/p1-global-source.test.ts'] = [
    "import { afterAll, it } from 'vitest';",
    "const expectedPerformanceCase = process.env['SAPILUME_SOURCE_PERFORMANCE_CASE'];",
    'const executedPerformanceCases = new Set();',
    "afterAll(() => { if (executedPerformanceCases.size !== 1) throw new Error('missing'); });",
    'const importBytes = 10 * 1024 * 1024;',
    'const sourceCount = 300_000;',
    'const overCap = 50_001;',
    "const receiptBytes = '界'.repeat(171);",
    'const result = { maxBindMs }; expect.soft(result.maxBindMs);',
    "for (const [label, warmups] of [['cold', 0], ['hot', 3]] as const) {",
    'const metrics = await measureIsolatedImports(tenMiBParagraphCorpus(), warmups);',
    'expect.soft(metrics.maxHealthLatencyMs);',
    '}',
    'expect.soft(percentile(gardenSamples, 0.99));',
    "process.stdout.write('Source cascade safety metrics:');",
    'expect.soft(safetyMetrics.candidateOverflowMaxMs).toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.candidateOverflowMaxMs);',
    'expect.soft(safetyMetrics.receiptOverflowMs).toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.receiptOverflowMaxMs);',
    'expect.soft(safetyMetrics.previewPageBytes).toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.previewPageMaxBytes);',
    'expect.soft(safetyMetrics.rejectionMaxBytes).toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.rejectionMaxBytes);',
    'const BASELINE_SOURCE_PERFORMANCE_BUDGETS = {',
    'import: { p95: 1_500, p99: 2_000, max: 2_500, rss: 192 * 1024 * 1024, lag: 75, response: 64 * 1024 },',
    'exactIndex: { p95: 45_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 },',
    'sources: { p95: 45_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 },',
    'joint: { p95: 60_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 },',
    'quote: { p95: 100 * 1.2, p99: 200 * 1.2, max: 350 * 1.2, rss: 64 * 1024 * 1024 * 1.2, lag: 25 * 1.2, response: 16 * 1024 },',
    'cascadePreview: { p95: 1_500, p99: 2_500, max: 3_000, rss: 256 * 1024 * 1024, lag: 75, response: 256 * 1024 },',
    'cascadeConfirm: { p95: 1_300, p99: 1_600, max: 1_800, rss: 192 * 1024 * 1024, lag: 800, response: 64 * 1024 },',
    'cascadeSafety: { candidateOverflowMaxMs: 500, receiptOverflowMaxMs: 500, previewPageMaxBytes: 256 * 1024, rejectionMaxBytes: 64 * 1024 },',
    '};',
    'const WINDOWS_SOURCE_PERFORMANCE_BUDGETS = {',
    'import: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.import, lag: 150 },',
    'exactIndex: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.exactIndex, lag: 75 * 1.2, bindMax: 2_500 * 1.2 },',
    'sources: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.sources, p95: 50_000 * 1.2, lag: 75 * 1.2, bindMax: 2_500 * 1.2 },',
    'joint: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.joint, lag: 75 * 1.2, bindMax: 2_500 * 1.2 },',
    'quote: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.quote, p95: 220 * 1.2, p99: 250 * 1.2, max: 400 * 1.2, rss: 80 * 1024 * 1024 * 1.2, lag: 35 * 1.2 },',
    'cascadePreview: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadePreview, lag: 150 },',
    'cascadeConfirm: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadeConfirm, p95: 2_500, p99: 2_600, max: 2_800, lag: 1_600 },',
    'cascadeSafety: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadeSafety, candidateOverflowMaxMs: 600 },',
    '};',
    "const SOURCE_PERFORMANCE_BUDGETS = process.platform === 'win32' ? WINDOWS_SOURCE_PERFORMANCE_BUDGETS : BASELINE_SOURCE_PERFORMANCE_BUDGETS;",
    "const SOURCE_PERFORMANCE_BUDGET_RATIONALE = 'platform evidence';",
    'process.stdout.write(`P1 global Source performance budgets: ${JSON.stringify({ platform: process.platform, arch: process.arch })}`);',
    "it.runIf(expectedPerformanceCase === 'source')('source', async () => {",
    "  executedPerformanceCases.add('source');",
    '  await measureConcurrentHttp(core, 3, 30, 32, operation);',
    "  database.run('DELETE FROM se_exact_quote_index');",
    '});',
    "it.runIf(expectedPerformanceCase === 'cascade')('cascade', async () => {",
    "  executedPerformanceCases.add('cascade');",
    "  database.exec('DROP INDEX cg_revision_evidence_source_basis');",
    "  expectLatency('10k cascade confirm (production HTTP)', confirmMetrics, SOURCE_PERFORMANCE_BUDGETS.cascadeConfirm);",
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
    'const SMALL_BATCH_RECEIPTS = 64;',
    'const SMALL_BATCH_PAYLOAD_BYTES = 96 * 1024;',
  ].join('\n');
  files['apps/core/src/modules/source-evidence/source-evidence.ts'] = [
    'const EXACT_QUOTE_TIMER_TURN_BUDGET_MS = 8;',
    '  async resolveExactQuote(input) {',
    'if (this.exactQuoteTimerTurn !== null && nowMs >= this.exactQuoteTimerTurnDeadlineMs) {',
    '  await this.exactQuoteTimerTurn;',
    '}',
    'if (this.exactQuoteTimerTurn === null) {',
    '  this.exactQuoteTimerTurnDeadlineMs = performance.now() + EXACT_QUOTE_TIMER_TURN_BUDGET_MS;',
    '  this.exactQuoteTimerTurn = scheduler.wait(0).then(() => { this.exactQuoteTimerTurn = null; });',
    '}',
    '  }',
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
  files['apps/core/src/composition/core-stack-lifecycle.ts'] = 'durableWorkRunner.start(intervalMs, { initialPass: false });\n';
  files['apps/core/src/composition/root.ts'] = "durableWorkRunner.start(intervalMs, { lanes: ['CAPTURE'] });\n";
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
    'pnpm build && pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p1-global-context.test.ts';
  files['package.json'] = JSON.stringify(definition);
  files['apps/core/performance/p1-global-context.test.ts'] = [
    "import { afterAll, it } from 'vitest';",
    "import { ContextWorkerPool } from '../src/modules/context/context-worker-pool.js';",
    'const NORMAL_WARMUPS = 3;',
    'const NORMAL_SAMPLES = 30;',
    'const CONCURRENCY = 8;',
    'const CONTEXT_DEADLINE_MS = 1_500;',
    'const CONTEXT_CORPUS_SIZE = 5_000;',
    'let executed = false;',
    "afterAll(() => { if (!executed) throw new Error('missing'); });",
    "it('context', async () => {",
    '  executed = true;',
    '  expect(corpus).toBe(CONTEXT_CORPUS_SIZE);',
    "  const pool = new ContextWorkerPool({ workerEntryPath: '../dist/modules/context/worker/context-worker-entry.js' });",
    '  expect(rows).toEqual({ maxItems: 10, maxChars: expect.any(Number) });',
    "  expect(Buffer.byteLength(delivered.content ?? '', 'utf8')).toBeLessThanOrEqual(2_200);",
    "  expect(delivered.content).toContain('source=HEALTHY');",
    '  expect(maxChars).toBeLessThanOrEqual(2_200);',
    '  expect(normal.p95).toBeLessThanOrEqual(350);',
    '  expect(normal.p99).toBeLessThanOrEqual(1_000);',
    '  expect(normal.max).toBeLessThanOrEqual(1_500);',
    '  expect(normal.lagP99Ms).toBeLessThanOrEqual(30);',
    '  expect(timeoutMs).toBeLessThanOrEqual(1_750);',
    '  const healthy = worker.rssBytes <= 256 * 1024 * 1024;',
    "  process.kill(worker.pid, 'SIGSTOP');",
    "  expect(outcomes).toEqual(['TIMEOUT', 'TIMEOUT']);",
    '  const rowCounts = () => ({ packs: 1, runs: database.get("SELECT COUNT(*) FROM ar_run_coordination_records"), deliveries: database.get("SELECT COUNT(*) FROM ar_context_delivery_results") });',
    '  const rowsBeforeTimeout = rowCounts();',
    '  expect(rowCounts()).toEqual(rowsBeforeTimeout);',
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
  files['apps/core/src/modules/context/worker/context-worker-entry.ts'] = 'const db = openReadonlyDatabase(databasePath, 250);\n';
  files['apps/core/src/modules/context/worker/context-worker-selection.ts'] = 'export const select = (db) => db.all("SELECT revision_id, cognition_id");\n';
  files['apps/core/src/modules/context/worker/context-worker-selection.test.ts'] = "describe('readonly Context candidate selection', () => {});\n";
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
    '    : { ...prepared, ...prepared.evidenceOnlyFallback };',
    '  this.dependencies.repository.finalRecheck(current, this.dependencies.nowMs());',
    '  this.dependencies.repository.persist(current);',
    '  committer(current);',
    '});',
  ].join('\n');
  files['apps/core/src/modules/context/context-configuration.ts'] = [
    '[CONTEXT_HARD_TIMEOUT_MS_KEY]: {',
    '  defaultValue: CONTEXT_HARD_TIMEOUT_MS_DEFAULT,',
    '  hardMinimum: 250,',
    '  hardMaximum: 1500,',
    "  applyMode: 'NEXT_RUN',",
    '},',
    '[CONTEXT_OUTPUT_BUDGET_CHARS_KEY]: {',
    '  defaultValue: CONTEXT_OUTPUT_BUDGET_CHARS_DEFAULT,',
    '  hardMinimum: 256,',
    '  hardMaximum: 2200,',
    "  applyMode: 'NEXT_RUN',",
    '},',
    '[CONTEXT_MAX_ITEMS_KEY]: {',
    '  defaultValue: CONTEXT_MAX_ITEMS_DEFAULT,',
    '  hardMinimum: 1,',
    '  hardMaximum: 20,',
    "  applyMode: 'NEXT_RUN',",
    '},',
  ].join('\n');
  files['apps/core/src/application/configuration-catalog.ts'] = [
    'contextTimeoutMs: timeout.effectiveValue,',
    'contextMaxItems: maxItems.effectiveValue,',
    'contextMaxChars: maxChars.effectiveValue,',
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
    'const matches = grants.filter((grant) => dataUseGrantCovers(request.useKind, grant.scope, request.scope));',
  ].join('\n');
  files['apps/core/src/modules/agent-runtime/agent-runtime.ts'] = [
    'interface TransientContextTimeout { readonly transient: true; }',
    "private async resolveTimeout(record, exposureId) { const delivery = this.repository.settleExposure({ runId: record.runId, exposureId, outcome: 'TIMEOUT' }); return { transient: true, outcome: 'TIMEOUT', delivery }; }",
    'const deadlineMs = startedAt + record.contextTimeoutMs;',
    'const request = {',
    '      maxItems: record.contextMaxItems,',
    '      outputBudgetChars: record.contextMaxChars,',
    '};',
    'repository.insertRunWithDeliveryInContextTransaction(record);',
  ].join('\n');
  files['apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'] = [
    'export const CommittedContextDeliveryOutcomeSchema = z.enum([',
    "  'PREPARED', 'EMPTY', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED',",
    ']);',
  ].join('\n');
  files['apps/core/src/composition/core-stack.ts'] += 'const selector = buildRetrievalStack();\n';
  files['apps/core/src/composition/retrieval-stack.ts'] = 'const selector = new ContextWorkerPool({ databasePath: input.databasePath });\n';
  return files;
}

export function p1r07Fixture() {
  const files = p1r06Fixture();
  files['db/global-migrations/0004_projection_hive_cache_contract.sql'] = 'SELECT 4;\n';
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:projection'] =
    'pnpm build && pnpm --filter @sapilume/core exec vitest run performance/p1-global-projection.test.ts';
  definition.scripts['test:performance:p1-global:hive'] =
    'pnpm build && pnpm --filter @sapilume/core exec vitest run performance/p1-global-hive.test.ts && pnpm --filter @sapilume/core exec vitest run performance/p1-global-hive-incremental.test.ts';
  files['package.json'] = JSON.stringify(definition);
  files['apps/core/performance/p1-global-projection.test.ts'] = [
    'let claimExecuted = false;',
    "const runtimePlatformPolicy = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform);",
    "afterAll(() => { if (!claimExecuted) throw new Error('missing'); });",
    'const backlog = 250_000;',
    'const claimDatabase = runtimePlatformPolicy.database.openDatabase(claimPath, 5_000);',
    'runMigrations(claimDatabase, defaultMigrationsDir);',
    'runtimePlatformPolicy.startDatabasePublication(claimDatabase);',
    "if (process.platform === 'darwin') await requireSqliteCheckpointPort(database).drainWriteAheadLogCheckpoint();",
    'const retirement = await runtimePlatformPolicy.retireUncomposedStartup(database, { release: () => undefined }, null);',
    'failures.push(...retirement.failures);',
    'const CONCURRENT_CLAIM_LOOP_COUNT = 4;',
    "const CONCURRENT_CLAIM_TARGET_PER_LOOP = process.platform === 'win32' ? 25_000 : 2_500;",
    'const CONCURRENT_CLAIM_TOTAL = CONCURRENT_CLAIM_LOOP_COUNT * CONCURRENT_CLAIM_TARGET_PER_LOOP;',
    'await Promise.all(Array.from({ length: CONCURRENT_CLAIM_LOOP_COUNT }, () => runClaimLoop(store, CONCURRENT_CLAIM_TARGET_PER_LOOP)));',
    'expect(claimMetrics.map((metric) => metric.count)).toEqual(Array.from({ length: CONCURRENT_CLAIM_LOOP_COUNT }, () => CONCURRENT_CLAIM_TARGET_PER_LOOP));',
    "expect(claimDatabase.get(`SELECT COUNT(*) AS count FROM app_projection_work_receipts WHERE status = 'processing'`)).toEqual({ count: CONCURRENT_CLAIM_TOTAL, });",
    'const claimResult = { throughputPerSecond: CONCURRENT_CLAIM_TOTAL / (claimWallMs / 1_000), };',
    'const SERIAL_CLAIM_SAMPLE_TARGET = 400;',
    'const SERIAL_CLAIM_BATCH_PER_SPACE = 64;',
    'expect(serialSamples.length).toBe(SERIAL_CLAIM_SAMPLE_TARGET);',
    'expect(serialClaimedReceipts).toBeGreaterThanOrEqual(SERIAL_CLAIM_MIN_RECEIPTS);',
    'const BASELINE_PROJECTION_PERFORMANCE_BUDGETS = { p95Ms: 5, p99Ms: 10, maxMs: 25, throughputPerSecond: 2_000, rssDeltaBytes: 128 * 1024 * 1024, lagP99Ms: 25, };',
    'const WINDOWS_PROJECTION_PERFORMANCE_BUDGETS = { ...BASELINE_PROJECTION_PERFORMANCE_BUDGETS, lagP99Ms: 35, };',
    "const PROJECTION_PERFORMANCE_BUDGETS = process.platform === 'win32' ? WINDOWS_PROJECTION_PERFORMANCE_BUDGETS : BASELINE_PROJECTION_PERFORMANCE_BUDGETS;",
    'expect.soft(claimResult.p95).toBeLessThanOrEqual(PROJECTION_PERFORMANCE_BUDGETS.p95Ms);',
    'expect.soft(claimResult.p99).toBeLessThanOrEqual(PROJECTION_PERFORMANCE_BUDGETS.p99Ms);',
    'expect.soft(claimResult.max).toBeLessThanOrEqual(PROJECTION_PERFORMANCE_BUDGETS.maxMs);',
    'expect.soft(claimResult.throughputPerSecond).toBeGreaterThanOrEqual(PROJECTION_PERFORMANCE_BUDGETS.throughputPerSecond);',
    'expect.soft(claimResult.rssDeltaBytes).toBeLessThanOrEqual(PROJECTION_PERFORMANCE_BUDGETS.rssDeltaBytes);',
    'expect.soft(claimResult.lagP99Ms).toBeLessThanOrEqual(PROJECTION_PERFORMANCE_BUDGETS.lagP99Ms);',
    'database.exec("DROP INDEX app_projection_work_space_due");',
  ].join('\n');
  files['apps/core/performance/p1-global-source.test.ts'] += [
    "\nconst SOURCE_CONVERGENCE_SAMPLES = process.platform === 'win32' ? 20 : 5;",
    'const sourceProjectionRuns = [];',
    "for (let run = 1; run <= SOURCE_CONVERGENCE_SAMPLES; run += 1) { await waitForSourceDerivation(core, 'exact-quote', run); }",
    "for (let run = 1; run <= SOURCE_CONVERGENCE_SAMPLES; run += 1) { await waitForSourceDerivation(core, 'sources', run); }",
    "await waitForSourceDerivation(jointCore, 'joint', 1);",
    "expectSourceConvergence('300k exact-quote index owner regression ceiling', exactIndexRuns, SOURCE_PERFORMANCE_BUDGETS.exactIndex);",
    "expectSourceConvergence('300k Source owner-receipt to Sources CURRENT', sourceProjectionRuns, SOURCE_PERFORMANCE_BUDGETS.sources);",
    "expectSourceConvergence('300k Source exact-index and projection linkage', [joint], SOURCE_PERFORMANCE_BUDGETS.joint);",
    'canonicalSourceOwnerDigest(database);',
    'elapsedMs = performance.now() - core.startedAtMs;',
    '} catch (error) { failures.push(error); throw error;',
    '} finally { sampling = false; try { await samplingLoop;',
    `} catch (error) { if (failures.length > 0) { throw new AggregateError([...failures, error], 'source convergence and RSS sampler both failed'); } throw error;`,
  ].join('\n');
  files['apps/core/performance/p1-global-hive.test.ts'] = [
    "let executed = false; const HIVE_COLD_SAMPLES = process.platform === 'win32' ? 20 : 5;",
    "const HIVE_COLD_BUDGETS = { p95Ms: process.platform === 'win32' ? 6_000 : 5_000, lagP99Ms: process.platform === 'win32' ? 250 : 50, bindMaxMs: process.platform === 'win32' ? 3_000 : 1_000 };",
    "const HIVE_TILE_BUDGETS = { lag: process.platform === 'win32' ? 100 : 30, response: 2 * 1024 * 1024 };",
    "afterAll(() => { if (!executed) throw new Error('missing'); });",
    'const coldCount = 200_000; const starCount = 100_001;',
    'for (let run = 1; run <= HIVE_COLD_SAMPLES; run += 1) { if (run === HIVE_COLD_SAMPLES) {} }',
    'const cold = { maxBindMs: Math.max(...convergence.map((metric) => metric.bindMs)) };',
    'expect.soft(cold.p95).toBeLessThanOrEqual(HIVE_COLD_BUDGETS.p95Ms);',
    'expect.soft(cold.maxBindMs).toBeLessThanOrEqual(HIVE_COLD_BUDGETS.bindMaxMs);',
    'expect.soft(starConvergence.bindMs).toBeLessThanOrEqual(HIVE_COLD_BUDGETS.bindMaxMs);',
    'expectLatency(measurement.label, measurement.metrics, HIVE_TILE_BUDGETS);',
    "expectLatency('Hive 1-to-100k star tile', starMetrics, HIVE_TILE_BUDGETS);",
    'database.exec("DROP INDEX app_cognition_hive_edges_from");',
    'elapsedMs = performance.now() - core.startedAtMs; } finally { sampling = false;',
  ].join('\n');
  files['apps/core/performance/p1-global-hive-incremental.test.ts'] = [
    'let executed = false; const SAMPLES = 30;',
    "afterAll(() => { if (!executed) throw new Error('missing'); });",
    "await buildCanonicalHiveCorpus(dataDir, 200_000, 'none', 'CURRENT');",
    'await core.close(); core = null;',
    "const publication = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform).readModelPublication;",
    'const hive = new CognitionHiveReadModel(database, publication.hiveCellWrite);',
    'const maintenance = new ReadModelMaintenance({ receiptBatchLimits: publication.receiptBatchLimits });',
    "const referencePath = join(root, 'owner-reference.db');",
    'const baselineRssBytes = readCurrentResidentTree().totalResidentBytes;',
    'const observeRss = () => { const sample = readCurrentResidentTree(); rssBytes = Math.max(rssBytes, sample.totalResidentBytes); };',
    'const rssTimer = setInterval(observeRss, 10);',
    'const metrics = { p95: 15, rssBytes, ownedProcessCount };',
    "expect(metrics.ownedProcessCount, 'incremental checkpoint child included in memory sampling').toBeGreaterThanOrEqual(2);",
    'expect.soft(metrics.p95).toBeLessThanOrEqual(100);',
    "expect.soft(metrics.rssBytes, 'incremental Hive RSS').toBeLessThanOrEqual(512 * 1024 * 1024);",
    'const reference = openDatabase(referencePath, 5_000);',
    "expect(canonicalHiveOwnerDigest(database), 'owner').toBe(expectedDigest);",
  ].join('\n');
  files['apps/core/src/support/read-models/read-model-store.ts'] = [
    'export class ReadModelStore {',
    'recordOwnerChanges() { return this.db.transaction(() => { return []; }); }',
    'claimDue(nowMs: number) { const sql = `UPDATE app_projection_work_receipts SET status = 1 WHERE rowid IN (SELECT rowid FROM app_projection_work_receipts INDEXED BY app_projection_work_space_due)`; }',
    'recoverExpiredClaims(nowMs: number) {}',
    'completeBatch() { this.advanceAppliedWatermark(space); }',
    'private advanceAppliedWatermark(space) {}',
    '}',
  ].join('\n');
  files['apps/core/src/support/read-models/read-model-maintenance.ts'] = [
    'export const READ_MODEL_RECEIPT_BATCH_LIMITS = Object.freeze({ sources: 128, workshop: 128, hive: 1_000, garden: 960 });',
    'export class ReadModelMaintenance {',
    'claimDue() { return this.dependencies.store.claimDue(nowMs, this.dependencies.receiptBatchLimits ?? READ_MODEL_RECEIPT_BATCH_LIMITS, this.dependencies.claimLeaseMs); }',
    'executeClaim() { this.dependencies.store.completeBatch(batch, nowMs, (receipts) => {',
    'this.dependencies.hive.applyCognitions(cognitionIds, nowMs);',
    'this.dependencies.garden.applyCognitions(cognitionIds, nowMs);',
    '}); }',
    '}',
  ].join('\n');
  files['apps/core/src/composition/read-model-publication.ts'] = [
    'export interface ReadModelPublicationStrategy {',
    'readonly sourceSelection: SourceLibrarySelection;',
    'readonly hiveCellWrite: HiveCellWriteStrategy;',
    'readonly receiptBatchLimits: ReadModelReceiptBatchLimits;',
    '}',
    'export const baselineReadModelPublication = { hiveCellWrite: baselineHiveCellWriteStrategy, receiptBatchLimits: READ_MODEL_RECEIPT_BATCH_LIMITS };',
  ].join('\n');
  files['apps/core/src/composition/windows-read-model-publication.ts'] = [
    "const windowsHiveCellWrite = { batchSize: 1_500, encoding: 'values' };",
    'const windowsReceiptBatchLimits = { sources: 192, workshop: 128, hive: 2_000, garden: 960 };',
    'export const windowsReadModelPublication: ReadModelPublicationStrategy = { sourceSelection, hiveCellWrite: windowsHiveCellWrite, receiptBatchLimits: windowsReceiptBatchLimits };',
  ].join('\n');
  files['apps/core/src/composition/read-model-stack.ts'] = [
    'const hive = new CognitionHiveReadModel(input.database, input.publication.hiveCellWrite);',
    'readModelMaintenance: new ReadModelMaintenance({',
    'receiptBatchLimits: input.publication.receiptBatchLimits',
    '})',
  ].join('\n');
  files['apps/core/src/composition/core-stack.ts'] += 'const readModelStore = new ReadModelStore(database);\n';
  files['apps/core/src/composition/core-stack-owner-work.ts'] = 'const durableWorkRunner = new DurableWorkRunner({ registry });\n';
  files['apps/core/src/support/read-models/cognition-hive-read-model.ts'] = [
    "const baselineHiveCellWriteStrategy = { batchSize: 1_000, encoding: 'json' };",
    'const HIVE_VALUES_MAX_BATCH_SIZE = 2_520;',
    "if (!Number.isSafeInteger(cellWrite.batchSize)) throw new Error('HIVE_CELL_WRITE_STRATEGY_INVALID');",
    'this.db.run(`INSERT INTO app_cognition_hive_cells',
    'FROM json_each(?) WHERE 1`);',
    'const sql = `forward AS (SELECT relation_id FROM edge ORDER BY edge.relation_id LIMIT 1),',
    'reverse AS (SELECT relation_id FROM edge ORDER BY edge.relation_id LIMIT 1)`;',
  ].join('\n');
  files['apps/core/src/adapters/loopback-http/hive-routes.ts'] =
    'const encode = (edgeCount, byteTrimmed) => JSON.stringify(responseFor(edgeCount, byteTrimmed));\n';
  files['apps/core/src/adapters/loopback-http/contracts/hive.ts'] = "export const COGNITION_HIVE_TILE_ROUTE = '/api/v1/cognition-hive/tiles';\n";
  files['apps/control-center/src/api/hive-client.ts'] = [
    'return this.transport.read(HiveTileResponseSchema, COGNITION_HIVE_TILE_ROUTE, queryOf(input), signal);',
  ].join('\n');
  files['apps/control-center/src/display-cache/indexed-display-cache.ts'] = [
    'const key = { permissionGeneration, deletionGeneration };',
    'async write<T>(key: DisplayCacheKey, value: T, expectedVersion: number, signal?: AbortSignal): Promise<boolean> {',
    'return stored;',
    '}',
  ].join('\n');
  files['apps/control-center/src/session/session-state.ts'] = [
    'export function sessionIdentity(session) { return session.sessionId; }',
    'export function sessionCacheRevision(session, space) {',
    'const descriptor = session.readModels[space];',
    "return [sessionIdentity(session), descriptor.displayCacheGeneration, descriptor.permissionGeneration, descriptor.deletionGeneration, descriptor.schemaVersion, descriptor.ownerWatermark].join(':');",
    '}',
  ].join('\n');
  files['apps/control-center/src/display-cache/read-model-cache.ts'] = [
    "if (response.readModel.readiness !== 'CURRENT') return;",
    'const initialVersion = await displayCache.version(signal);',
    'signal?.throwIfAborted();',
    'if (await displayCache.write(key, response, initialVersion, signal)) return;',
    'const version = await displayCache.version(signal);',
    'signal?.throwIfAborted();',
    'const confirmed = await systemClient.loadSession();',
    'signal?.throwIfAborted();',
    'const adoptedVersion = await reconcileSessionCache(confirmed, version, signal);',
    'signal?.throwIfAborted();',
    'if (adoptedVersion === null) return;',
    'sessionIdentity(confirmed) !== sessionIdentity(session) ||',
    '!sameReadModelDescriptor(confirmed.readModels[space], response.readModel)',
    'await displayCache.write(key, response, adoptedVersion, signal);',
  ].join('\n');
  files['apps/core/performance/source-core-process.mjs'] =
    "const runtimePlatformPolicy = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform);\n" +
    'startCore({ dataDir, port, platform, runtimePlatformPolicy, autoOpen: false });\n' +
    'const EVENT_LOOP_DELAY_RESOLUTION_MS = 10;\n' +
    'const lag = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });\n' +
    'lag.percentile(99) / 1_000_000 - EVENT_LOOP_DELAY_RESOLUTION_MS;\n';
  files['apps/core/performance/read-model-performance-runtime.ts'] = [
    'const activeSocket = socket;',
    'socket = undefined;',
    "if (process.platform === 'win32' && activeSocket !== undefined) {",
    'const closeTimeout = setTimeout(() => {}, 1_000);',
    "activeSocket.once('close', () => { clearTimeout(closeTimeout); });",
    'activeSocket.destroy();',
    'return;',
    '}',
    'activeSocket?.destroy();',
    'if (settled) return; if (signal.aborted) return;',
    "child.off('message', onMessage);",
  ].join('\n');
  files['apps/core/performance/hive-performance-fixture.ts'] =
    "if (qualityState === 'CURRENT') await convergeQualityOwner(database);\nhistory.advance(page.after, page.rows);\nreturn await canonicalHiveOwnerDigest(database);\n";
  return files;
}

export function p1r08Fixture() {
  const files = p1r07Fixture();
  files['db/global-migrations/0005_web_discovery_contract.sql'] = 'SELECT 5;\n';
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:web'] = 'pnpm build && pnpm build:stable-runtime && playwright test --config playwright.performance.config.ts';
  files['package.json'] = JSON.stringify(definition);
  files['playwright.performance.config.ts'] = "export default { testDir: './tests/performance', workers: 1 };\n";
  files['apps/core/performance/read-model-performance-runtime.ts'] = [
    "httpRequest({ hostname: '127.0.0.1', host: canonicalHost });",
    'async function startIsolatedCore() {',
    'try { return await finishIsolatedCoreStartup(child); } catch (error) {',
    'startupAbort.abort();',
    'await bindMs.catch(() => undefined);',
    'try {',
    'if (closeWindowsChild === undefined) await terminateFailedStartup(child);',
    'else await closeWindowsChild(true);',
    '}',
    'catch (cleanupError) { throw new AggregateError([error, cleanupError]); }',
    'throw error;',
    '}',
    '}',
    'const activeSocket = socket;',
    'socket = undefined;',
    "if (process.platform === 'win32' && activeSocket !== undefined) {",
    'const closeTimeout = setTimeout(() => {}, 1_000);',
    "activeSocket.once('close', () => { clearTimeout(closeTimeout); });",
    'activeSocket.destroy();',
    'return;',
    '}',
    'activeSocket?.destroy();',
    'if (settled) return; if (signal.aborted) return;',
    "child.off('message', onMessage);",
  ].join('\n');
  files['tests/performance/p1-global-web.spec.ts'] = [
    'const CORPUS_SIZE = 1_000;',
    'const WARMUPS = 3;',
    'const SAMPLES = 30;',
    "const COLD_STARTUP_SAMPLES = process.platform === 'win32' ? 20 : 5;",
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
  files['apps/control-center/src/components/VirtualWindow.tsx'] = 'const list = { totalCount, loadToIndex, row: <div aria-setsize={totalCount} /> };\n';
  files['apps/control-center/src/api/cognition-command-resume.ts'] = "const key = 'sapilume.cognition-command-resume.v1';\n";
  files['apps/control-center/src/api/command-error.ts'] = [
    'return error instanceof ApiCommandError && error.status >= 400 && error.status < 500;',
    'if (error instanceof ApiCommandOutcomeUnknown) return unknownOutcomeText();',
  ].join('\n');
  files['apps/control-center/src/api/workshop-client.ts'] = 'async cognitionCommandReceipt(idempotencyKey) {}\n';
  files['apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'] = [
    'observeDurableOperation({ readReceipt: cognitionCommandReceipt });',
    'const rejected = commandWasDefinitelyRejected(error);',
    'const manual = cognitionObservationRecheck;',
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
  files['apps/core/src/adapters/loopback-http/workshop-routes.ts'] = "app.get('/api/v1/cognition-command-receipts/:idempotencyKey', browserCommandReceipt);\n";
  files['apps/core/src/application/application-command-router.ts'] += 'browserCommandReceipt(callerIdempotencyKey) {}\n';
  files['apps/control-center/src/app/AppShell.tsx'] = 'writeInspectorDescriptor(search, descriptor); discoveryClient.search(query);\n';
  files['apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'] = 'if (edge.path === undefined) continue; const path = edge.path;\n';
  return files;
}

export function p1r09Fixture() {
  const files = p1r08Fixture();
  files['db/global-migrations/0006_garden_summary_contract.sql'] = [
    'CREATE TABLE app_garden_summary (summary_id INTEGER PRIMARY KEY);',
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
    'node scripts/check-root-test-prerequisites.mjs performance',
    'pnpm test:performance:p1-global',
    'pnpm test:performance:p2-consolidation',
    'pnpm test:performance:p2-hybrid',
    'pnpm test:performance:p2-quality',
    'pnpm test:performance:p2-evidence-answer',
  ].join(' && ');
  files['package.json'] = JSON.stringify(definition);
  files['tests/performance/p1-global-web.spec.ts'] += "\nconst garden = { kind: 'garden', endpoint: '/api/v1/garden-summary' };\n";
  files['apps/core/src/support/read-models/garden-summary-read-model.ts'] = `const row = db.get(\`SELECT * FROM app_garden_summary AS garden
      JOIN app_projection_watermarks AS sources ON sources.projection_kind = 'SOURCES'
      WHERE garden.summary_id = 1\`);\n`;
  files['apps/core/src/support/read-models/global-discovery-read-model.ts'] =
    'constructor(private readonly garden: GardenSummaryReadModel) {} gardenSummary() { return this.garden.read(); }\n';
  files['apps/core/src/support/read-models/read-model-maintenance.ts'] +=
    "\nif (receipt.space === 'garden') apply(receipt); else if (space === 'garden') { garden.applyOperations(ids); garden.applyCognitions(ids); }\n";
  files['apps/core/src/adapters/loopback-http/discovery-routes.ts'] = "const response = { readModel: readModelStatus.status('garden') };\n";
  files['apps/control-center/src/features/garden/GardenExperience.tsx'] =
    'const readState = globalReadState(input); return <div data-read-state={readState.kind} />;\n';
  files['apps/core/src/support/read-models/read-model-status.ts'] =
    'const status = { displayCacheGeneration: own.displayCacheGeneration + sources.displayCacheGeneration };\n';
  files['apps/core/src/support/read-models/read-model-store.ts'] += '\nprivate promoteScheduled() { UPDATE app_display_cache_epochs SET epoch = epoch + 1 }\n';
  files['apps/core/src/adapters/sqlite/cognition-operation-store.ts'] = "protected recordOperationProjectionChange() { space: 'workshop'; space: 'garden'; }\n";
  files['apps/core/src/adapters/sqlite/cognition-repository.ts'] = [
    "private recordHiveChange() { space: 'hive'; space: 'garden'; }",
    "UPDATE cg_proposals SET disposition = 'COMMITTED' RETURNING operation_id",
    'recordOperationProjectionChange(changed.operation_id, changedAtMs);',
  ].join('\n');
  files['apps/core/src/adapters/sqlite/cognition-source-deletion-repository.ts'] = [
    "recordOwnerChange({ space: 'hive', ownerKind: 'COGNITION_OPERATION' });",
    "recordOwnerChange({ space: 'garden', ownerKind: 'COGNITION_OPERATION' });",
  ].join('\n');
  files['apps/core/src/adapters/sqlite/cognition-organization-store.ts'] = "recordOwnerChange({ space: 'garden' });\n";
  files['apps/core/src/adapters/sqlite/data-use-grant-repository.ts'] = "if (useKind === 'CONTEXT_DELIVERY') recordOwnerChange({ space: 'garden' });\n";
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
