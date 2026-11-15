import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterAll, expect, it } from 'vitest';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../src/adapters/sqlite/installation-repository.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { MAX_BACKUP_DATABASE_BYTES } from '../src/composition/backup-archive.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { config } from '../src/config.js';

const GIB = 1024 ** 3;
const TWO_GIB_TARGET = 2 * GIB - 16 * 1024 * 1024;
const TWO_GIB_SAMPLES = process.platform === 'win32' ? 20 : 5;
const EIGHT_GIB_TARGET = MAX_BACKUP_DATABASE_BYTES - 32 * 1024 * 1024;
// 2026-11-11 user authorization: performance ceilings are 120% of their original values.
// The 5 x 2 GiB / 1 x 8 GiB corpus, capacity admission and semantic checks are unchanged.
const PERFORMANCE_BUDGETS = Object.freeze({
  twoGiB: Object.freeze({ backupP95Ms: 45_000 * 1.2, backupMaxMs: 55_000 * 1.2, restoreP95Ms: 60_000 * 1.2, restoreMaxMs: 75_000 * 1.2 }),
  eightGiB: Object.freeze({ backupMaxMs: 180_000 * 1.2, restoreMaxMs: 240_000 * 1.2 }),
  rssDeltaBytes: 256 * 1024 * 1024 * 1.2,
  lagP99Ms: 50 * 1.2,
  progressFirstMs: 200 * 1.2,
  progressIntervalMs: 500 * 1.2,
});
const THRESHOLD_RATIONALE = [
  '2026-11-11 user authorization: original platform SAPBK02 time/RSS ceilings multiplied by 1.2;',
  'corpus, sample count, capacity and correctness unchanged. Historical failures retain their original thresholds.',
].join(' ');
const roots: string[] = [];
const execFileAsync = promisify(execFile);

interface Observation {
  elapsedMs: number;
  rssDeltaBytes: number;
  mainRssBaselineBytes: number;
  mainRssPeakBytes: number;
  mainRssPeakDeltaBytes: number;
  workerRssPeakBytes: number;
  rssAggregation: 'MAIN_PEAK_DELTA_PLUS_WORKER_PEAK';
  maxProgressIntervalByPhase: Record<string, number>;
  maxLagByPhase: Record<string, number>;
  lagSamples: number[];
  progressFirstMs: number;
  progressIntervalsMs: number[];
}

interface PairResult {
  databaseBytes: number;
  archiveBytes: number;
  backup: Observation;
  restore: Observation;
}

afterAll(() => {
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

async function runProcess(entrypoint: string, args: readonly string[], timeout: number): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [entrypoint, ...args], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

async function expandDatabase(databasePath: string, targetBytes: number): Promise<void> {
  await runProcess(fileURLToPath(new URL('./backup-large-fixture-process.mjs', import.meta.url)), [databasePath, String(targetBytes)], 10 * 60_000);
}

async function runPair(input: {
  dataDir: string;
  databasePath: string;
  archivePath: string;
  installationId: string;
  controlCenterPort: number;
}): Promise<PairResult> {
  const output = await runProcess(
    fileURLToPath(new URL('./backup-large-run-process.mjs', import.meta.url)),
    [input.dataDir, input.databasePath, input.archivePath, input.installationId, String(input.controlCenterPort)],
    8 * 60_000,
  );
  return JSON.parse(output) as PairResult;
}

function assertObservationHardLimits(label: string, observation: Observation, elapsedMaxMs: number): void {
  expect.soft(observation.elapsedMs, `${label} elapsed hard max`).toBeLessThanOrEqual(elapsedMaxMs);
  expect.soft(observation.rssAggregation, `${label} RSS aggregation contract`).toBe('MAIN_PEAK_DELTA_PLUS_WORKER_PEAK');
  expect
    .soft(observation.rssDeltaBytes, `${label} operation RSS = main peak delta + worker peak`)
    .toBe(observation.mainRssPeakDeltaBytes + observation.workerRssPeakBytes);
  expect.soft(observation.mainRssPeakBytes, `${label} main RSS peak`).toBeGreaterThanOrEqual(observation.mainRssBaselineBytes);
  expect.soft(observation.rssDeltaBytes, `${label} operation RSS peak delta`).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.rssDeltaBytes);
  expect
    .soft(percentile(observation.lagSamples, 0.99), `${label} event-loop lag p99; max by phase=${JSON.stringify(observation.maxLagByPhase)}`)
    .toBeLessThanOrEqual(PERFORMANCE_BUDGETS.lagP99Ms);
  expect.soft(observation.progressFirstMs, `${label} progress first frame`).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.progressFirstMs);
  expect
    .soft(Math.max(0, ...observation.progressIntervalsMs), `${label} progress frame interval; phases=${JSON.stringify(observation.maxProgressIntervalByPhase)}`)
    .toBeLessThanOrEqual(PERFORMANCE_BUDGETS.progressIntervalMs);
}

it('meets the SAPBK02 2 GiB regression gate and then the 8 GiB max-only cap smoke', { timeout: 30 * 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-backup-large-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const archiveDir = join(root, 'archives');
  mkdirSync(dataDir, { mode: 0o700 });
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(dataDir, true);
  mkdirSync(archiveDir, { mode: 0o700 });
  const databasePath = join(dataDir, 'sapilume.db');
  const installationId = 'backup-large-installation';
  const database = openDatabase(databasePath, config.sqliteBusyTimeoutMs.value);
  try {
    runMigrations(database, defaultMigrationsDir);
    new SqliteInstallationRepository(database).create(await freePort(), installationId);
  } finally {
    database.close();
  }

  const measuredPair = async (label: string, hardMax: { backupMs: number; restoreMs: number }) => {
    const sample = await runPair({
      dataDir,
      databasePath,
      archivePath: join(archiveDir, `${label}.sapbk`),
      installationId,
      controlCenterPort: await freePort(),
    });
    assertObservationHardLimits(`${label} backup`, sample.backup, hardMax.backupMs);
    assertObservationHardLimits(`${label} restore`, sample.restore, hardMax.restoreMs);
    return { label, ...sample };
  };

  await expandDatabase(databasePath, TWO_GIB_TARGET);
  const samples2GiB = [];
  for (let run = 1; run <= TWO_GIB_SAMPLES; run += 1) {
    samples2GiB.push(
      await measuredPair(`2g-${run}`, {
        backupMs: PERFORMANCE_BUDGETS.twoGiB.backupMaxMs,
        restoreMs: PERFORMANCE_BUDGETS.twoGiB.restoreMaxMs,
      }),
    );
  }

  const backupTimes = samples2GiB.map((sample) => sample.backup.elapsedMs);
  const restoreTimes = samples2GiB.map((sample) => sample.restore.elapsedMs);
  const all2GiB = samples2GiB.flatMap((sample) => [sample.backup, sample.restore]);
  expect.soft(percentile(backupTimes, 0.95)).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.twoGiB.backupP95Ms);
  expect.soft(Math.max(...backupTimes)).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.twoGiB.backupMaxMs);
  expect.soft(percentile(restoreTimes, 0.95)).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.twoGiB.restoreP95Ms);
  expect.soft(Math.max(...restoreTimes)).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.twoGiB.restoreMaxMs);
  expect.soft(Math.max(...all2GiB.map((sample) => sample.rssDeltaBytes))).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.rssDeltaBytes);
  expect
    .soft(
      percentile(
        all2GiB.flatMap((sample) => sample.lagSamples),
        0.99,
      ),
    )
    .toBeLessThanOrEqual(PERFORMANCE_BUDGETS.lagP99Ms);
  expect.soft(Math.max(...all2GiB.map((sample) => sample.progressFirstMs))).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.progressFirstMs);
  expect.soft(Math.max(...all2GiB.flatMap((sample) => sample.progressIntervalsMs))).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.progressIntervalMs);
  for (const sample of samples2GiB) {
    expect.soft(sample.archiveBytes - sample.databaseBytes).toBeLessThanOrEqual(sample.databaseBytes * 0.02 + 1024 * 1024);
  }

  await expandDatabase(databasePath, EIGHT_GIB_TARGET);
  const sample8GiB = await measuredPair('8g-cap', {
    backupMs: PERFORMANCE_BUDGETS.eightGiB.backupMaxMs,
    restoreMs: PERFORMANCE_BUDGETS.eightGiB.restoreMaxMs,
  });
  expect.soft(sample8GiB.databaseBytes).toBeGreaterThanOrEqual(EIGHT_GIB_TARGET);
  expect.soft(sample8GiB.databaseBytes).toBeLessThanOrEqual(MAX_BACKUP_DATABASE_BYTES);
  expect.soft(Math.max(sample8GiB.backup.rssDeltaBytes, sample8GiB.restore.rssDeltaBytes)).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.rssDeltaBytes);
  expect.soft(percentile([...sample8GiB.backup.lagSamples, ...sample8GiB.restore.lagSamples], 0.99)).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.lagP99Ms);
  expect.soft(Math.max(sample8GiB.backup.progressFirstMs, sample8GiB.restore.progressFirstMs)).toBeLessThanOrEqual(PERFORMANCE_BUDGETS.progressFirstMs);
  expect
    .soft(Math.max(...sample8GiB.backup.progressIntervalsMs, ...sample8GiB.restore.progressIntervalsMs))
    .toBeLessThanOrEqual(PERFORMANCE_BUDGETS.progressIntervalMs);
  expect.soft(sample8GiB.archiveBytes - sample8GiB.databaseBytes).toBeLessThanOrEqual(sample8GiB.databaseBytes * 0.02 + 1024 * 1024);

  process.stdout.write(
    `${JSON.stringify({
      workload: 'SAPBK02',
      platform: process.platform,
      arch: process.arch,
      thresholds: PERFORMANCE_BUDGETS,
      thresholdRationale: THRESHOLD_RATIONALE,
      samples2GiB: samples2GiB.map(({ label, databaseBytes, archiveBytes, backup, restore }) => ({
        label,
        databaseBytes,
        archiveBytes,
        backupMs: backup.elapsedMs,
        restoreMs: restore.elapsedMs,
        rssDeltaBytes: Math.max(backup.rssDeltaBytes, restore.rssDeltaBytes),
        backupLagP99Ms: percentile(backup.lagSamples, 0.99),
        restoreLagP99Ms: percentile(restore.lagSamples, 0.99),
        backupMaxLagByPhase: backup.maxLagByPhase,
        restoreMaxLagByPhase: restore.maxLagByPhase,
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
});
