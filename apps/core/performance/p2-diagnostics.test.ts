import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { SqliteInstallationRepository } from '../src/adapters/sqlite/installation-repository.js';
import { ActivityLog } from '../src/support/activity-log.js';
import { DiagnosticsReadModel } from '../src/support/diagnostics-read-model.js';
import { rootIdentityV1 } from '../src/composition/fs-target-discipline.js';
import { defaultMigrationsDir, repoRootDir } from '../src/composition/paths.js';
import { SupportBundleService } from '../src/composition/support-bundle.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('P2-06G diagnostics performance', () => {
  it('bounds 1000-owner summary, real full children, bundle bytes and RSS', async () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-performance-'));
    roots.push(created);
    const dataRoot = realpathSync.native(created);
    const temporaryRoot = join(dataRoot, 'diagnostics');
    mkdirSync(temporaryRoot);
    const database = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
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
    const samples: number[] = [];
    for (let index = 0; index < 30; index += 1) {
      const started = performance.now();
      diagnostics.f1Summary();
      samples.push(performance.now() - started);
    }
    samples.sort((left, right) => left - right);
    const summaryP95Ms = samples[Math.floor(samples.length * 0.95)]!;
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
