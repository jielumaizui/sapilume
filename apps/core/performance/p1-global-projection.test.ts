import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import {
  READ_MODEL_CLAIM_DUE_SQL,
  ReadModelStore,
} from '../src/support/read-models/read-model-store.js';
import { READ_MODEL_RECEIPT_BATCH_LIMITS } from '../src/support/read-models/read-model-maintenance.js';
import {
  percentile,
  residentBytes,
  startIsolatedCore,
  type IsolatedCore,
} from './read-model-performance-harness.js';
import {
  buildCanonicalSourceCorpus,
  canonicalSourceOwnerDigest,
} from './source-performance-fixture.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
let projectionExecuted = false;
let claimExecuted = false;

afterAll(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  if (!projectionExecuted || !claimExecuted) {
    throw new Error('P1R-07 projection or claim performance denominator did not execute');
  }
});

async function sourceReadiness(core: IsolatedCore): Promise<{
  readonly bytes: number;
  readonly readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED';
}> {
  const response = await fetch(`${core.origin}/api/v1/sources?limit=1`, {
    headers: { origin: core.origin, 'x-sapilume-web-session': core.sessionToken },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  const body = JSON.parse(bytes.toString('utf8')) as {
    readModel?: { readiness?: unknown };
  };
  const readiness = body.readModel?.readiness;
  if (!['CURRENT', 'UPDATING', 'DEGRADED', 'FAILED'].includes(String(readiness))) {
    throw new Error('Source projection readiness response is invalid');
  }
  return { bytes: bytes.byteLength, readiness: readiness as 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED' };
}

async function waitForSourceProjection(core: IsolatedCore, run: number) {
  const pid = core.child.pid;
  if (pid === undefined) throw new Error('isolated Core has no process id');
  expect(core.bindMs, '300k Source Core HTTP bind').toBeLessThanOrEqual(1_000);
  let peakRssBytes = await residentBytes(pid);
  let maxResponseBytes = 0;
  let sampling = true;
  const samplingLoop = (async () => {
    while (sampling) {
      peakRssBytes = Math.max(peakRssBytes, await residentBytes(pid));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  try {
    for (;;) {
      const sampleStarted = performance.now();
      const status = await sourceReadiness(core);
      maxResponseBytes = Math.max(maxResponseBytes, status.bytes);
      if (status.readiness === 'FAILED') throw new Error('Source projection convergence failed');
      if (status.readiness === 'CURRENT') break;
      if (performance.now() - core.startedAtMs > 60_000) {
        throw new Error(`Source projection convergence run ${run} exceeded 60 seconds`);
      }
      const remaining = 100 - (performance.now() - sampleStarted);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    }
  } finally {
    sampling = false;
    await samplingLoop;
  }
  return {
    elapsedMs: performance.now() - core.startedAtMs,
    peakRssBytes,
    lagP99Ms: await core.readLagP99Ms(),
    maxResponseBytes,
  };
}

interface ClaimMetric {
  readonly count: number;
  readonly samples: readonly number[];
}

async function runClaimLoop(store: ReadModelStore, targetCount: number): Promise<ClaimMetric> {
  const samples: number[] = [];
  let count = 0;
  while (count < targetCount) {
    const remaining = targetCount - count;
    const started = performance.now();
    const claim = store.claimDue(
      10,
      {
        sources: Math.min(READ_MODEL_RECEIPT_BATCH_LIMITS.sources, remaining),
        workshop: Math.min(READ_MODEL_RECEIPT_BATCH_LIMITS.workshop, remaining),
        hive: Math.min(READ_MODEL_RECEIPT_BATCH_LIMITS.hive, remaining),
      },
      60_000,
    );
    samples.push(performance.now() - started);
    if (claim === null) throw new Error('claim corpus was exhausted before the runner target');
    count += claim.receipts.length;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { count, samples };
}

function claimPlanIsBounded(database: SqliteDatabase): boolean {
  const plan = database.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN ${READ_MODEL_CLAIM_DUE_SQL}`,
    10,
    10,
    10,
    'claim-token',
    60_010,
    10,
    READ_MODEL_RECEIPT_BATCH_LIMITS.sources,
    READ_MODEL_RECEIPT_BATCH_LIMITS.workshop,
    READ_MODEL_RECEIPT_BATCH_LIMITS.hive,
  ).map((row) => row.detail).join('\n');
  return (plan.match(/app_projection_work_space_due/g)?.length ?? 0) >= 4
    && !/SCAN app_projection_work_receipts/u.test(plan);
}

it('meets the 300k Source owner-receipt convergence budget', { timeout: 10 * 60_000 }, async () => {
  projectionExecuted = true;
  const root = mkdtempSync(join(tmpdir(), 'sapilume-projection-performance-'));
  roots.push(root);
  const corpusDataDir = join(root, 'source-corpus');
  mkdirSync(corpusDataDir);
  const corpus = await buildCanonicalSourceCorpus(corpusDataDir, 300_000);

  const convergence = [];
  for (let run = 1; run <= 5; run += 1) {
    const dataDir = join(root, `projection-run-${run}`);
    mkdirSync(dataDir);
    copyFileSync(join(corpusDataDir, 'sapilume.db'), join(dataDir, 'sapilume.db'));
    const core = await startIsolatedCore(dataDir);
    try {
      const metric = await waitForSourceProjection(core, run);
      convergence.push(metric);
      console.info(`300k Source projection run ${run}: ${JSON.stringify(metric)}`);
    } finally {
      await core.close();
    }
    const verified = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    try {
      expect(verified.get('SELECT COUNT(*) AS count FROM app_source_library_rows'))
        .toEqual({ count: 300_000 });
      expect(new ReadModelStore(verified).status('sources')).toMatchObject({
        readiness: 'CURRENT',
        backlogCount: 0,
        ownerWatermark: 300_000,
      });
      expect(canonicalSourceOwnerDigest(verified), 'projection must not mutate canonical Source facts')
        .toBe(corpus.ownerDigest);
    } finally {
      verified.close();
    }
  }
  const projectionResult = {
    p95: percentile(convergence.map((metric) => metric.elapsedMs), 0.95),
    p99: percentile(convergence.map((metric) => metric.elapsedMs), 0.99),
    max: Math.max(...convergence.map((metric) => metric.elapsedMs)),
    peakRssBytes: Math.max(...convergence.map((metric) => metric.peakRssBytes)),
    lagP99Ms: Math.max(...convergence.map((metric) => metric.lagP99Ms)),
    maxResponseBytes: Math.max(...convergence.map((metric) => metric.maxResponseBytes)),
  };
  console.info(`300k Source projection: ${JSON.stringify(projectionResult)}`);
  expect(projectionResult.p95).toBeLessThanOrEqual(45_000);
  expect(projectionResult.p99).toBeLessThanOrEqual(60_000);
  expect(projectionResult.max).toBeLessThanOrEqual(60_000);
  expect(projectionResult.peakRssBytes).toBeLessThanOrEqual(512 * 1024 * 1024);
  expect(projectionResult.lagP99Ms).toBeLessThanOrEqual(50);
  expect(projectionResult.maxResponseBytes).toBeLessThanOrEqual(64 * 1024);
});

it('meets the 250k mixed owner-work 10k claim budget independently', { timeout: 2 * 60_000 }, async () => {
  claimExecuted = true;
  const root = mkdtempSync(join(tmpdir(), 'sapilume-claim-performance-'));
  roots.push(root);
  const claimRoot = join(root, 'claim');
  mkdirSync(claimRoot);
  const claimPath = join(claimRoot, 'sapilume.db');
  const claimDatabase = openDatabase(claimPath, 5_000);
  databases.push(claimDatabase);
  runMigrations(claimDatabase, defaultMigrationsDir);
  const store = new ReadModelStore(claimDatabase);
  const spaces = ['sources', 'workshop', 'hive'] as const;
  let created = 0;
  for (const space of spaces) {
    const spaceCount = Math.floor(250_000 / spaces.length) + (created < 250_000 % spaces.length ? 1 : 0);
    for (let offset = 0; offset < spaceCount; offset += 10_000) {
      const count = Math.min(10_000, spaceCount - offset);
      store.recordOwnerChanges(Array.from({ length: count }, (_, index) => ({
        space,
        ownerKind: space === 'sources' ? 'SOURCE' : space === 'workshop' ? 'OPERATION' : 'COGNITION',
        ownerObjectId: `${space}-${offset + index}`,
        dueAtMs: (offset + index) % 5,
        createdAtMs: created + offset + index,
      })));
    }
    created += spaceCount;
  }
  expect(claimDatabase.get('SELECT COUNT(*) AS count FROM app_projection_work_receipts'))
    .toEqual({ count: 250_000 });
  expect(claimPlanIsBounded(claimDatabase)).toBe(true);
  claimDatabase.exec('SAVEPOINT claim_space_plan_mutation');
  claimDatabase.exec('DROP INDEX app_projection_work_space_due');
  expect(() => claimPlanIsBounded(claimDatabase)).toThrow(/no such index/u);
  claimDatabase.exec('ROLLBACK TO claim_space_plan_mutation');
  claimDatabase.exec('RELEASE claim_space_plan_mutation');
  expect(claimPlanIsBounded(claimDatabase)).toBe(true);

  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const baselineRss = process.memoryUsage.rss();
  const claimStarted = performance.now();
  const claimMetrics = await Promise.all(
    Array.from({ length: 4 }, () => runClaimLoop(store, 2_500)),
  );
  const claimWallMs = performance.now() - claimStarted;
  await new Promise<void>((resolve) => setImmediate(resolve));
  lag.disable();
  expect(claimMetrics.map((metric) => metric.count)).toEqual([2_500, 2_500, 2_500, 2_500]);
  expect(claimDatabase.get(
    `SELECT COUNT(*) AS count FROM app_projection_work_receipts WHERE status = 'processing'`,
  )).toEqual({ count: 10_000 });
  const claimSamples = claimMetrics.flatMap((metric) => metric.samples);
  const claimResult = {
    p95: percentile(claimSamples, 0.95),
    p99: percentile(claimSamples, 0.99),
    max: Math.max(...claimSamples),
    throughputPerSecond: 10_000 / (claimWallMs / 1_000),
    rssDeltaBytes: Math.max(0, process.memoryUsage.rss() - baselineRss),
    lagP99Ms: lag.percentile(99) / 1_000_000,
  };
  console.info(`250k mixed owner-work claim: ${JSON.stringify(claimResult)}`);
  expect(claimResult.p95).toBeLessThanOrEqual(5);
  expect(claimResult.p99).toBeLessThanOrEqual(10);
  expect(claimResult.max).toBeLessThanOrEqual(25);
  expect(claimResult.throughputPerSecond).toBeGreaterThanOrEqual(2_000);
  expect(claimResult.rssDeltaBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
  expect(claimResult.lagP99Ms).toBeLessThanOrEqual(25);
});
