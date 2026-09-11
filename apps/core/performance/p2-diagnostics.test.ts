import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../src/adapters/sqlite/installation-repository.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { rootIdentityV1 } from '../src/composition/fs-target-discipline.js';
import { defaultMigrationsDir, repoRootDir } from '../src/composition/paths.js';
import { SupportBundleService } from '../src/composition/support-bundle.js';
import { ActivityLog } from '../src/support/activity-log.js';
import { DIAGNOSTIC_OPERATION_COUNTS_SQL, DiagnosticsReadModel } from '../src/support/diagnostics-read-model.js';
import { runAllCleanups } from '../src/support/resource-cleanup.js';

const roots: string[] = [];
const databases = new Set<ReturnType<typeof openDatabase>>();
afterEach(() => {
  if (process.platform === 'win32') {
    const ownedDatabases = [...databases];
    databases.clear();
    runAllCleanups('diagnostics performance fixture cleanup failed', [
      ...ownedDatabases.map((database) => () => database.close()),
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
    return;
  }
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function insertCompletedHistory(database: ReturnType<typeof openDatabase>, first: number, last: number): void {
  if (first > last) return;
  database.run(
    `WITH RECURSIVE sequence(value) AS (
       VALUES(?) UNION ALL SELECT value + 1 FROM sequence WHERE value < ?
     )
     INSERT INTO cg_operations
       (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
     SELECT printf('diagnostic-completed-%07d', value), 'diagnostic-summary-trigger',
            'completed', 'completed-digest', value, value, value
     FROM sequence`,
    first,
    last,
  );
}

function summaryP95(diagnostics: DiagnosticsReadModel): number {
  const samples: number[] = [];
  for (let index = 0; index < 30; index += 1) {
    const started = performance.now();
    diagnostics.f1Summary();
    samples.push(performance.now() - started);
  }
  samples.sort((left, right) => left - right);
  return samples[Math.floor(samples.length * 0.95)]!;
}

describe('P2-06G diagnostics performance', () => {
  it('keeps the 15-second F1 summary independent of 0, 10k and 1m completed operations', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-summary-performance-'));
    roots.push(root);
    const database = openDatabase(join(root, 'sapilume.db'), 1_000);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.exec(`
        INSERT INTO cg_triggers
          (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
        VALUES ('diagnostic-summary-trigger', 'AUTOMATIC_WINDOW', 0, 'performance', 1, 1);
        INSERT INTO cg_operations
          (operation_id, trigger_id, state, input_digest, claim_token, claimed_at_ms,
           lease_until_ms, failure_code, created_at_ms, updated_at_ms, terminal_at_ms)
        VALUES
          ('summary-pending-received', 'diagnostic-summary-trigger', 'received', 'digest', NULL, NULL, NULL, NULL, 1, 1, NULL),
          ('summary-pending-applying', 'diagnostic-summary-trigger', 'applying', 'digest', NULL, NULL, NULL, NULL, 1, 1, NULL),
          ('summary-processing-received', 'diagnostic-summary-trigger', 'received', 'digest', 'claim-a', 1, 2, NULL, 1, 1, NULL),
          ('summary-processing-target', 'diagnostic-summary-trigger', 'target_resolved', 'digest', 'claim-b', 1, 2, NULL, 1, 1, NULL),
          ('summary-failed', 'diagnostic-summary-trigger', 'failed', 'digest', NULL, NULL, NULL, 'FAILED', 1, 1, 1),
          ('summary-conflict', 'diagnostic-summary-trigger', 'conflict', 'digest', NULL, NULL, NULL, 'CONFLICT', 1, 1, 1);
      `);
      const diagnostics = new DiagnosticsReadModel(database, new ActivityLog(database));
      const p95ByCompletedCorpus: Record<string, number> = { 0: summaryP95(diagnostics) };
      insertCompletedHistory(database, 1, 10_000);
      p95ByCompletedCorpus['10000'] = summaryP95(diagnostics);
      insertCompletedHistory(database, 10_001, 1_000_000);
      p95ByCompletedCorpus['1000000'] = summaryP95(diagnostics);

      expect(diagnostics.f1Summary().cognition).toMatchObject({
        pendingOperations: 2,
        processingOperations: 2,
        failedOperations: 1,
        conflictOperations: 1,
      });
      const plan = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${DIAGNOSTIC_OPERATION_COUNTS_SQL}`).map(({ detail }) => detail);
      expect(plan.join('\n')).toContain('USING COVERING INDEX cg_operations_diagnostics_summary');
      expect(Object.values(p95ByCompletedCorpus).every((elapsed) => elapsed <= 50)).toBe(true);
      expect(Math.max(...Object.values(p95ByCompletedCorpus)) - Math.min(...Object.values(p95ByCompletedCorpus))).toBeLessThanOrEqual(25);
      process.stdout.write(
        `${JSON.stringify({ schema: 'P2_06G_DIAGNOSTICS_SUMMARY_SCALE_V1', completedCorpus: [0, 10_000, 1_000_000], p95ByCompletedCorpus, plan })}\n`,
      );
    } finally {
      database.close();
    }
  }, 60_000);

  it('bounds 1000-owner summary, real full children, bundle bytes and RSS', async () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-performance-'));
    roots.push(created);
    const dataRoot = realpathSync.native(created);
    const temporaryRoot = join(dataRoot, 'diagnostics');
    mkdirSync(temporaryRoot);
    const database = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.add(database);
    runMigrations(database, defaultMigrationsDir);
    const installationId = randomUUID();
    const activePairBindingId = randomBytes(32).toString('hex');
    const installations = new SqliteInstallationRepository(database);
    installations.create(43123, installationId, 1);
    installations.bindActivePair({
      installationId,
      controlCenterPort: 43123,
      dataGenerationId: randomUUID(),
      activePairBindingId,
    });
    for (let index = 0; index < 1_000; index += 1) {
      database.run(
        'INSERT INTO app_activity_log (entry_id, kind, object_type, object_id, summary, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        `activity-${index}`,
        'PERFORMANCE_EVENT',
        'diagnostic',
        `object-${index}`,
        'bounded',
        index + 1,
      );
    }
    const diagnostics = new DiagnosticsReadModel(database, new ActivityLog(database), undefined, {
      nodePath: process.execPath,
      childEntrypoint: join(repoRootDir, 'apps', 'core', 'dist', 'support', 'diagnostic-sqlite-child.js'),
      executableRoot: repoRootDir,
      temporaryRoot,
      readCut: () => ({
        storeRevision: 4,
        activePairRevision: 2,
        activePairBindingId,
        dataRoot,
        dataRootIdentity: rootIdentityV1(dataRoot, (detail) => new Error(detail)),
        lifecycle: {
          storeVersion: 3,
          operationalHealth: 'HEALTHY',
          applicationBarrierClosed: false,
          currentOperationKind: null,
          activePackageIdentityPresent: true,
          trustHighwaterPresent: true,
        },
      }),
    });
    const summaryP95Ms = summaryP95(diagnostics);
    const rssBefore = process.memoryUsage().rss;
    const fullStarted = performance.now();
    const full = await diagnostics.fullRecheck();
    const fullMs = performance.now() - fullStarted;
    const support = new SupportBundleService(diagnostics, dataRoot);
    const preview = await support.preview();
    const supportOutput = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-support-'));
    roots.push(supportOutput);
    const bundle = await support.create({
      previewId: preview.previewId,
      destinationPath: join(supportOutput, 'support.json'),
    });
    const rssDeltaBytes = Math.max(0, process.memoryUsage().rss - rssBefore);
    databases.delete(database);
    database.close();
    expect(full.status).toBe('PASS');
    expect(summaryP95Ms).toBeLessThanOrEqual(50);
    expect(fullMs).toBeLessThanOrEqual(15_000);
    expect(bundle.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(rssDeltaBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
    process.stdout.write(
      `${JSON.stringify({
        schema: 'P2_06G_DIAGNOSTICS_PERFORMANCE_V1',
        corpus: 1_000,
        summaryP95Ms,
        fullMs,
        bundleBytes: bundle.bytes,
        rssDeltaBytes,
      })}\n`,
    );
  }, 30_000);
});
