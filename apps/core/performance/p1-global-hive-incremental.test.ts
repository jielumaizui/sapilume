import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, expect, it } from 'vitest';
import type { SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { requireSqliteCheckpointPort } from '../src/adapters/sqlite/database-checkpoint-contract.js';
import { coreRuntimePlatformPolicyFor } from '../src/composition/core-runtime-platform-policy.js';
import { openDatabase } from '../src/composition/database-platform-policy.js';
import { NeedsAttention } from '../src/support/needs-attention.js';
import { CognitionHiveReadModel } from '../src/support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../src/support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../src/support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../src/support/read-models/garden-summary-read-model.js';
import { ReadModelMaintenance } from '../src/support/read-models/read-model-maintenance.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../src/support/read-models/source-library-read-model.js';
import { appendCanonicalHiveComponent, buildCanonicalHiveCorpus, canonicalHiveOwnerDigest } from './hive-performance-fixture.js';
import { readCurrentResidentTree } from './native/resident-reader.js';
import { type IsolatedCore, percentile, startIsolatedCore } from './read-model-performance-harness.js';

const SAMPLES = 30;
const COMPONENT_SIZE = 64;
const INCREMENTAL_LAG_P99_MAX_MS = process.platform === 'win32' ? 100 : 50;
const roots: string[] = [];
const databases: SqliteDatabase[] = [];
let core: IsolatedCore | null = null;
let executed = false;

afterAll(async () => {
  await core?.close();
  for (const database of databases.reverse()) {
    if (process.platform === 'darwin' || process.platform === 'win32') await requireSqliteCheckpointPort(database).drainWriteAheadLogCheckpoint();
    database.close();
  }
  for (const root of roots.reverse()) rmSync(root, { recursive: true, force: true });
  if (!executed) throw new Error('incremental Hive performance denominator did not execute');
});

function appendComponent(database: SqliteDatabase, store: ReadModelStore, sample: number): void {
  appendCanonicalHiveComponent({
    database,
    store,
    prefix: `incremental-${sample.toString().padStart(2, '0')}`,
    startOrdinal: 300_000 + sample * COMPONENT_SIZE,
    count: COMPONENT_SIZE,
    relationKind: 'chain',
  });
}

it('measures 30 canonical Hive increments in a fresh stage after 200k projection', { timeout: 10 * 60_000 }, async () => {
  executed = true;
  const root = mkdtempSync(join(tmpdir(), 'sapilume-hive-incremental-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const ownerDigest = await buildCanonicalHiveCorpus(dataDir, 200_000, 'none', 'CURRENT');
  core = await startIsolatedCore(dataDir);
  const startedAt = performance.now();
  for (;;) {
    const response = await fetch(`${core.origin}/api/v1/cognitions?limit=1`, {
      headers: { origin: core.origin, 'x-sapilume-web-session': core.sessionToken },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { readModel?: { readiness?: string } };
    if (body.readModel?.readiness === 'CURRENT') break;
    if (body.readModel?.readiness === 'FAILED' || performance.now() - startedAt > 10_000) {
      throw new Error(`incremental Hive baseline did not converge: ${body.readModel?.readiness}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await core.close();
  core = null;

  const databasePath = join(dataDir, 'sapilume.db');
  const database = openDatabase(databasePath, 5_000);
  databases.push(database);
  database.enableWriteAheadLog();
  expect(database.get('SELECT COUNT(*) AS count FROM app_cognition_hive_cells')).toEqual({ count: 200_000 });
  const publication = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform).readModelPublication;
  const store = new ReadModelStore(database);
  const hive = new CognitionHiveReadModel(database, publication.hiveCellWrite);
  const maintenance = new ReadModelMaintenance({
    store,
    sources: new SourceLibraryReadModel(database, publication.sourceSelection),
    workshop: new CognitionWorkshopReadModel(database),
    hive,
    moc: new CognitionMocReadModel(database),
    garden: new GardenSummaryReadModel(database),
    needsAttention: new NeedsAttention(database),
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 60_000,
    receiptBatchLimits: publication.receiptBatchLimits,
  });
  const stableHub = hive.cell('cold-cognition-000000')!;
  const referencePath = join(root, 'owner-reference.db');
  copyFileSync(databasePath, referencePath);
  // Exercise the host's production checkpoint owner during measured writes.
  coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform).startDatabasePublication(database);
  if (process.platform === 'win32') {
    expect(database.pragmaValue<number>('wal_autocheckpoint')).toBe(0);
    expect(database.pragmaValue<number>('synchronous')).toBe(2);
  }
  const baselineRssBytes = readCurrentResidentTree().totalResidentBytes;
  let rssBytes = baselineRssBytes;
  let childRssBytes = 0;
  let ownedProcessCount = 1;
  let rssFailure: unknown;
  const observeRss = (): void => {
    if (rssFailure !== undefined) return;
    try {
      const sample = readCurrentResidentTree();
      rssBytes = Math.max(rssBytes, sample.totalResidentBytes);
      childRssBytes = Math.max(childRssBytes, sample.childResidentBytes);
      ownedProcessCount = Math.max(ownedProcessCount, sample.processCount);
    } catch (error) {
      rssFailure = error;
    }
  };
  const phaseStartedAt = performance.now();
  let checkpointDrainMs = 0;
  const samples: number[] = [];
  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  const rssTimer = setInterval(observeRss, 10);
  try {
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const started = performance.now();
      appendComponent(database, store, sample);
      const claim = maintenance.claimDue(Number.MAX_SAFE_INTEGER - 60_000, 1)[0];
      if (claim === undefined) throw new Error('incremental Hive receipt was not claimable');
      await maintenance.executeClaim(claim, new AbortController().signal);
      samples.push(performance.now() - started);
      observeRss();
      if (rssFailure !== undefined) throw rssFailure;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const drainStartedAt = performance.now();
    if (process.platform === 'darwin' || process.platform === 'win32') await requireSqliteCheckpointPort(database).drainWriteAheadLogCheckpoint();
    checkpointDrainMs = performance.now() - drainStartedAt;
    observeRss();
    if (rssFailure !== undefined) throw rssFailure;
  } finally {
    clearInterval(rssTimer);
    lag.disable();
  }
  const metrics = {
    corpus: 200_000,
    samples: SAMPLES,
    componentSize: COMPONENT_SIZE,
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
    max: Math.max(...samples),
    baselineRssBytes,
    rssBytes,
    parentRssBytes: process.memoryUsage.rss(),
    childRssBytes,
    ownedProcessCount,
    checkpointDrainMs,
    measuredPhaseWithDrainMs: performance.now() - phaseStartedAt,
    lagP99Ms: lag.percentile(99) / 1_000_000,
  };
  console.info(`Hive incremental component: ${JSON.stringify(metrics)}`);
  expect.soft(metrics.p95, 'incremental Hive p95').toBeLessThanOrEqual(100);
  expect.soft(metrics.p99, 'incremental Hive p99').toBeLessThanOrEqual(200);
  expect.soft(metrics.max, 'incremental Hive max').toBeLessThanOrEqual(350);
  expect.soft(metrics.rssBytes, 'incremental Hive RSS').toBeLessThanOrEqual(512 * 1024 * 1024);
  expect(metrics.ownedProcessCount, 'incremental checkpoint child included in memory sampling').toBeGreaterThanOrEqual(2);
  expect.soft(metrics.lagP99Ms, 'incremental Hive event-loop lag p99').toBeLessThanOrEqual(INCREMENTAL_LAG_P99_MAX_MS);
  expect(hive.cell('cold-cognition-000000')).toMatchObject({
    axialQ: stableHub.axialQ,
    axialR: stableHub.axialR,
    freshnessStatus: 'NEEDS_ATTENTION',
    qualityFindingCount: 1,
  });
  const reference = openDatabase(referencePath, 5_000);
  let expectedDigest: string;
  try {
    const referenceStore = new ReadModelStore(reference);
    for (let sample = 0; sample < SAMPLES; sample += 1) appendComponent(reference, referenceStore, sample);
    expectedDigest = await canonicalHiveOwnerDigest(reference);
  } finally {
    reference.close();
  }
  expect(await canonicalHiveOwnerDigest(database), 'incremental Hive projection must not mutate canonical Cognition owners').toBe(expectedDigest);
  expect(ownerDigest).not.toBe(expectedDigest);
});
