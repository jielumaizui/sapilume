import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { restorableDatabaseLogicalIssue } from '../src/adapters/sqlite/backup-restore-support.js';
import { SqliteInstallationRepository } from '../src/adapters/sqlite/installation-repository.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { config } from '../src/config.js';
import { FakePlatformAdapter } from '../src/platform/platform-adapter.js';
import { BackupProgressTracker } from '../src/composition/backup-progress.js';
import {
  adoptStagedDatabase,
  cleanupStagedRestore,
  createBackup,
  reconcileStagedRestore,
  sealStagedDatabase,
  stageRestoredDatabase,
  type BackupCreateDeps,
} from '../src/composition/backup-restore.js';
import { MAX_BACKUP_DATABASE_BYTES } from '../src/composition/backup-archive.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { startCore } from '../src/composition/root.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';

const GIB = 1024 ** 3;
const TWO_GIB_TARGET = 2 * GIB - 16 * 1024 * 1024;
const EIGHT_GIB_TARGET = MAX_BACKUP_DATABASE_BYTES - 32 * 1024 * 1024;
const PAYLOAD_BYTES = 16 * 1024 * 1024;
const roots: string[] = [];
let activeDatabase: SqliteDatabase | undefined;

afterAll(() => {
  if (activeDatabase?.isOpen) activeDatabase.close();
  activeDatabase = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function percentile(samples: readonly number[], percentileValue: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * percentileValue) - 1)]!;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function expandDatabase(db: SqliteDatabase, dbPath: string, targetBytes: number): void {
  let ordinal = db.get<{ count: number }>('SELECT count(*) AS count FROM se_content_objects')?.count ?? 0;
  const payload = Buffer.alloc(PAYLOAD_BYTES);
  while (statSync(dbPath).size < targetBytes) {
    ordinal += 1;
    payload.writeBigUInt64BE(BigInt(ordinal), 0);
    const sha256 = createHash('sha256').update(payload).digest('hex');
    db.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      `scale-content-${ordinal}`,
      sha256,
      payload.byteLength,
      payload,
      ordinal,
    );
    db.checkpointWriteAheadLog();
  }
}

interface Observation {
  elapsedMs: number;
  rssDeltaBytes: number;
  externalDeltaBytes: number;
  arrayBuffersDeltaBytes: number;
  rssDeltaByPhase: Record<string, number>;
  maxProgressIntervalByPhase: Record<string, number>;
  lagSamples: number[];
  progressFirstMs: number;
  progressIntervalsMs: number[];
}

function assertObservationHardLimits(label: string, observation: Observation, elapsedMaxMs: number): void {
  expect(observation.elapsedMs, `${label} elapsed hard max`).toBeLessThanOrEqual(elapsedMaxMs);
  const memoryDetail = [
    `external=${observation.externalDeltaBytes}`,
    `arrayBuffers=${observation.arrayBuffersDeltaBytes}`,
    `phases=${JSON.stringify(observation.rssDeltaByPhase)}`,
  ].join('; ');
  expect(observation.rssDeltaBytes, `${label} RSS delta; ${memoryDetail}`).toBeLessThanOrEqual(256 * 1024 * 1024);
  expect(percentile(observation.lagSamples, 0.99), `${label} event-loop lag p99`).toBeLessThanOrEqual(50);
  expect(observation.progressFirstMs, `${label} progress first frame`).toBeLessThanOrEqual(200);
  expect(
    Math.max(0, ...observation.progressIntervalsMs),
    `${label} progress frame interval; phases=${JSON.stringify(observation.maxProgressIntervalByPhase)}`,
  ).toBeLessThanOrEqual(500);
}

async function observe(tracker: BackupProgressTracker, operation: 'CREATE' | 'RESTORE', run: () => Promise<void>): Promise<Observation> {
  const started = performance.now();
  const memoryStart = process.memoryUsage();
  let rssPeak = memoryStart.rss;
  let externalPeak = memoryStart.external;
  let arrayBuffersPeak = memoryStart.arrayBuffers;
  const rssPeakByPhase: Record<string, number> = {};
  const maxProgressIntervalByPhase: Record<string, number> = {};
  const lagSamples: number[] = [];
  const progressTimes: number[] = [];
  let expectedTick = started + 10;
  tracker.begin(operation);
  progressTimes.push(performance.now());
  const timer = setInterval(() => {
    const now = performance.now();
    lagSamples.push(Math.max(0, now - expectedTick));
    expectedTick = now + 10;
    const memory = process.memoryUsage();
    rssPeak = Math.max(rssPeak, memory.rss);
    externalPeak = Math.max(externalPeak, memory.external);
    arrayBuffersPeak = Math.max(arrayBuffersPeak, memory.arrayBuffers);
    const state = tracker.status();
    const phase = state.state === 'RUNNING' ? state.phase : state.state;
    rssPeakByPhase[phase] = Math.max(rssPeakByPhase[phase] ?? memoryStart.rss, memory.rss);
    const interval = now - progressTimes.at(-1)!;
    maxProgressIntervalByPhase[phase] = Math.max(maxProgressIntervalByPhase[phase] ?? 0, interval);
    progressTimes.push(now);
    void tracker.status();
  }, 10);
  try {
    await run();
  } finally {
    clearInterval(timer);
    tracker.end();
  }
  const ended = performance.now();
  return {
    elapsedMs: ended - started,
    rssDeltaBytes: Math.max(0, rssPeak - memoryStart.rss),
    externalDeltaBytes: Math.max(0, externalPeak - memoryStart.external),
    arrayBuffersDeltaBytes: Math.max(0, arrayBuffersPeak - memoryStart.arrayBuffers),
    rssDeltaByPhase: Object.fromEntries(Object.entries(rssPeakByPhase).map(([phase, peak]) => [phase, Math.max(0, peak - memoryStart.rss)])),
    maxProgressIntervalByPhase,
    lagSamples,
    progressFirstMs: progressTimes[0]! - started,
    progressIntervalsMs: progressTimes.slice(1).map((time, index) => time - progressTimes[index]!),
  };
}

const notDetectedProbe = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};

const noPluginProbe = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
};

it('meets the SAPBK02 2 GiB regression gate and then the 8 GiB max-only cap smoke', {
  timeout: 30 * 60_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-backup-large-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const archiveDir = join(root, 'archives');
  mkdirSync(archiveDir, { mode: 0o700 });
  const dbPath = join(dataDir, 'sapilume.db');
  const installationId = 'backup-large-installation';
  const controlCenterPort = await freePort();
  const platform = new FakePlatformAdapter(dataDir);
  const deps: BackupCreateDeps = {
    dataDir,
    dbPath,
    credentials: platform.credentials,
    installationId,
    migrationsDir: defaultMigrationsDir,
    sqliteBusyTimeoutMs: config.sqliteBusyTimeoutMs.value,
  };
  let db = openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
  activeDatabase = db;
  runMigrations(db, defaultMigrationsDir);
  new SqliteInstallationRepository(db).create(controlCenterPort, installationId);

  const runPair = async (label: string, hardMax: { backupMs: number; restoreMs: number }) => {
    const tracker = new BackupProgressTracker();
    const archivePath = join(archiveDir, `${label}.sapbk`);
    const databaseBytes = statSync(dbPath).size;
    let stagingPath: string | null = null;
    try {
      const backup = await observe(tracker, 'CREATE', async () => {
        await createBackup(deps, db, archivePath, (progress) => tracker.update(progress));
      });
      assertObservationHardLimits(`${label} backup`, backup, hardMax.backupMs);
      const archiveBytes = statSync(archivePath).size;
      const restore = await observe(tracker, 'RESTORE', async () => {
        const staged = await stageRestoredDatabase(deps, archivePath, (progress) => tracker.update(progress));
        stagingPath = staged.stagingPath;
        reconcileStagedRestore({ staged, currentDb: db, installationId, controlCenterPort });
        await sealStagedDatabase(staged);
        db.checkpointWriteAheadLog();
        db.close();
        tracker.update({ phase: 'PUBLISH', processedBytes: 0, totalBytes: null });
        await adoptStagedDatabase(dbPath, staged.stagingPath, (adoptedPath) => {
          const adopted = openDatabase(adoptedPath, config.sqliteBusyTimeoutMs.value);
          try {
            runMigrations(adopted, defaultMigrationsDir);
            expect(restorableDatabaseLogicalIssue(adopted, installationId)).toBeNull();
          } finally {
            adopted.close();
          }
        });
        stagingPath = null;
        tracker.update({ phase: 'PUBLISH', processedBytes: 1, totalBytes: 1 });
        const core = await startCore({
          ...ISOLATED_AGENT_PROBES,
          dataDir,
          platform,
          port: controlCenterPort,
          autoOpen: false,
          codexProbe: notDetectedProbe,
          codexPluginProbe: noPluginProbe,
        });
        try {
          const health = await fetch(`http://127.0.0.1:${core.port}/health/live`);
          expect(health.status).toBe(200);
        } finally {
          await core.close();
        }
        db = openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
        activeDatabase = db;
        runMigrations(db, defaultMigrationsDir);
      });
      assertObservationHardLimits(`${label} restore`, restore, hardMax.restoreMs);
      return { label, databaseBytes, archiveBytes, backup, restore };
    } finally {
      if (stagingPath !== null) cleanupStagedRestore(stagingPath);
      rmSync(archivePath, { force: true });
    }
  };

  expandDatabase(db, dbPath, TWO_GIB_TARGET);
  const samples2GiB = [];
  for (let run = 1; run <= 5; run += 1) {
    samples2GiB.push(await runPair(`2g-${run}`, { backupMs: 55_000, restoreMs: 75_000 }));
  }

  const backupTimes = samples2GiB.map((sample) => sample.backup.elapsedMs);
  const restoreTimes = samples2GiB.map((sample) => sample.restore.elapsedMs);
  const all2GiB = samples2GiB.flatMap((sample) => [sample.backup, sample.restore]);
  expect(percentile(backupTimes, 0.95)).toBeLessThanOrEqual(45_000);
  expect(Math.max(...backupTimes)).toBeLessThanOrEqual(55_000);
  expect(percentile(restoreTimes, 0.95)).toBeLessThanOrEqual(60_000);
  expect(Math.max(...restoreTimes)).toBeLessThanOrEqual(75_000);
  expect(Math.max(...all2GiB.map((sample) => sample.rssDeltaBytes))).toBeLessThanOrEqual(256 * 1024 * 1024);
  expect(
    percentile(
      all2GiB.flatMap((sample) => sample.lagSamples),
      0.99,
    ),
  ).toBeLessThanOrEqual(50);
  expect(Math.max(...all2GiB.map((sample) => sample.progressFirstMs))).toBeLessThanOrEqual(200);
  expect(Math.max(...all2GiB.flatMap((sample) => sample.progressIntervalsMs))).toBeLessThanOrEqual(500);
  for (const sample of samples2GiB) {
    expect(sample.archiveBytes - sample.databaseBytes).toBeLessThanOrEqual(sample.databaseBytes * 0.02 + 1024 * 1024);
  }

  expandDatabase(db, dbPath, EIGHT_GIB_TARGET);
  const sample8GiB = await runPair('8g-cap', { backupMs: 180_000, restoreMs: 240_000 });
  expect(sample8GiB.databaseBytes).toBeGreaterThanOrEqual(EIGHT_GIB_TARGET);
  expect(sample8GiB.databaseBytes).toBeLessThanOrEqual(MAX_BACKUP_DATABASE_BYTES);
  expect(sample8GiB.backup.elapsedMs).toBeLessThanOrEqual(180_000);
  expect(sample8GiB.restore.elapsedMs).toBeLessThanOrEqual(240_000);
  expect(Math.max(sample8GiB.backup.rssDeltaBytes, sample8GiB.restore.rssDeltaBytes)).toBeLessThanOrEqual(256 * 1024 * 1024);
  expect(percentile([...sample8GiB.backup.lagSamples, ...sample8GiB.restore.lagSamples], 0.99)).toBeLessThanOrEqual(50);
  expect(Math.max(sample8GiB.backup.progressFirstMs, sample8GiB.restore.progressFirstMs)).toBeLessThanOrEqual(200);
  expect(Math.max(...sample8GiB.backup.progressIntervalsMs, ...sample8GiB.restore.progressIntervalsMs)).toBeLessThanOrEqual(500);
  expect(sample8GiB.archiveBytes - sample8GiB.databaseBytes).toBeLessThanOrEqual(sample8GiB.databaseBytes * 0.02 + 1024 * 1024);

  process.stdout.write(
    `${JSON.stringify({
      workload: 'SAPBK02',
      samples2GiB: samples2GiB.map(({ label, databaseBytes, archiveBytes, backup, restore }) => ({
        label,
        databaseBytes,
        archiveBytes,
        backupMs: backup.elapsedMs,
        restoreMs: restore.elapsedMs,
        rssDeltaBytes: Math.max(backup.rssDeltaBytes, restore.rssDeltaBytes),
      })),
      backupP95Ms: percentile(backupTimes, 0.95),
      backupP99Ms: percentile(backupTimes, 0.99),
      restoreP95Ms: percentile(restoreTimes, 0.95),
      restoreP99Ms: percentile(restoreTimes, 0.99),
      sample8GiB: {
        databaseBytes: sample8GiB.databaseBytes,
        archiveBytes: sample8GiB.archiveBytes,
        backupMs: sample8GiB.backup.elapsedMs,
        restoreMs: sample8GiB.restore.elapsedMs,
      },
    })}\n`,
  );
  db.close();
  activeDatabase = undefined;
});
