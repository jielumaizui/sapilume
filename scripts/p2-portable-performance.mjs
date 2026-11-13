import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem, type } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { PNPM_VERSION } from './node-toolchain-contract.mjs';
import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';

const CANONICAL_SOURCES = 1_000;
const WARMUPS = 3;
const SAMPLES = 30;
const CUT_DRAIN_P95_BUDGET_MS = 10;
const CUT_DRAIN_P99_BUDGET_MS = 25;
const CUT_PREPARATION_P95_BUDGET_MS = 100;
const CUT_PREPARATION_P99_BUDGET_MS = 150;
const ARCHIVE_ROUND_TRIP_BUDGET_MS = 10_000;
const ARCHIVE_PEAK_RSS_BUDGET_BYTES = 512 * 1024 * 1024;
const repositoryRoot = resolve(import.meta.dirname, '..');
const fixtureDescriptor = Buffer.from('{"boundedContentBytes":65536,"canonicalSources":1000,"schema":"P2_PORTABLE_PERFORMANCE_FIXTURE_V1"}', 'utf8');

function fail(message) {
  throw new Error(`P2_PORTABLE_PERFORMANCE_FAILED: ${message}`);
}

function percentile(samples, quantile) {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * quantile) - 1];
}

function median(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function receiptCommit() {
  try {
    const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!/^[0-9a-f]{40}$/u.test(commit)) fail('Git did not return an exact commit');
    return commit;
  } catch {
    fail('the performance receipt requires an exact Git commit');
  }
}

function hardware() {
  const cpu = cpus()[0];
  return {
    os: `${type()} ${release()}`,
    cpuModel: cpu?.model ?? 'unavailable',
    logicalCpuCount: cpus().length,
    memoryBytes: totalmem(),
  };
}

/** Samples the real process for the full gate lifetime, including warmups and cleanup. */
function startPeakRssMonitor() {
  let peakRssBytes = process.memoryUsage.rss();
  const sample = () => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
  };
  const timer = setInterval(sample, 5);
  timer.unref();
  return Object.freeze({
    sample,
    stop: () => {
      sample();
      clearInterval(timer);
      return peakRssBytes;
    },
  });
}

async function loadOwners() {
  const [runtime, migrations, paths, archive, archiveCrypto, durable, registry, admission] = await Promise.all([
    import('../apps/core/dist/composition/core-runtime-platform-policy.js'),
    import('../apps/core/dist/adapters/sqlite/migrations.js'),
    import('../apps/core/dist/composition/paths.js'),
    import('../apps/core/dist/composition/portable-archive-export.js'),
    import('../apps/core/dist/composition/portable-archive-crypto-policy.js'),
    import('../apps/core/dist/support/durable-work/durable-work-runner.js'),
    import('../apps/core/dist/support/durable-work/owner-work-registry.js'),
    import('../apps/core/dist/support/request-quiescence.js'),
  ]);
  const operationRepository = await import('../apps/core/dist/adapters/sqlite/portable-archive-operation-repository.js');
  return {
    ...runtime,
    ...migrations,
    ...paths,
    ...archive,
    ...archiveCrypto,
    ...durable,
    ...registry,
    ...admission,
    ...operationRepository,
  };
}

async function main() {
  requirePublishedNodeRuntime();
  if (process.argv.length !== 2) fail('does not accept arguments');
  const rssMonitor = startPeakRssMonitor();
  let previousUmask = null;
  let dataDirectory = null;
  let destinationDirectory = null;
  let database = null;
  let runtimePlatformPolicy = null;
  let peakRssBytes = 0;
  const primaryFailures = [];
  try {
    const owners = await loadOwners();
    runtimePlatformPolicy = owners.coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform);
    previousUmask = process.umask(0o077);
    dataDirectory = mkdtempSync(join(tmpdir(), 'sapilume-p2-portable-performance-data-'));
    destinationDirectory = mkdtempSync(join(tmpdir(), 'sapilume-p2-portable-performance-destination-'));
    database = runtimePlatformPolicy.database.openDatabase(join(dataDirectory, 'sapilume.db'), 5_000);
    owners.runMigrations(database, owners.defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('portable-performance-user', 'en', 'done', 1, 1)`);
    const sourceRows = Array.from({ length: CANONICAL_SOURCES }, (_, index) => {
      const suffix = String(index).padStart(4, '0');
      return [`portable-source-${suffix}`, Buffer.from(`portable-origin-${suffix}`)];
    });
    database.transaction(() => {
      database.runMany(
        `INSERT INTO se_sources (
           source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms
         ) VALUES (?, 'portable-performance-user', 'FILE', ?, 1, 'ACTIVE', 1)`,
        sourceRows,
      );
      const payload = Buffer.alloc(64 * 1024, 0x5a);
      database.run(
        `INSERT INTO se_content_objects (content_id, sha256, byte_length, payload, created_at_ms)
         VALUES ('portable-content', ?, ?, ?, 1)`,
        createHash('sha256').update(payload).digest('hex'),
        payload.length,
        payload,
      );
      database.run(
        `INSERT INTO se_source_revisions (
           source_revision_id, source_id, revision_seq, revision_kind, completeness, content_id,
           permission_generation_observed, deletion_generation_observed, committed_at_ms
         ) VALUES ('portable-revision', 'portable-source-0000', 1, 'FILE_IMPORTED', 'COMPLETE',
                   'portable-content', 0, 0, 1)`,
      );
    });
    if (process.platform === 'win32') runtimePlatformPolicy.startDatabasePublication(database);
    const admissionGate = new owners.ApplicationAdmissionGate();
    const operationStore = new owners.SqlitePortableArchiveOperationRepository(database);
    const coordinator = new owners.PortableArchiveExportCoordinator({
      nowMs: Date.now,
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: new owners.DurableWorkRunner({
        registry: new owners.OwnerWorkRegistry(),
        admissionGate,
        lanes: {
          CAPTURE: { claimLimit: 1, concurrency: 1 },
          MODEL: { claimLimit: 1, concurrency: 1 },
          MAINTENANCE: { claimLimit: 1, concurrency: 1 },
        },
        onUnexpectedFailure: () => undefined,
      }),
      dataDir: dataDirectory,
      sqliteBusyTimeoutMs: 1_000,
      cryptoPolicy: owners.createPortableArchiveCryptoPolicy(),
      platformPolicy: runtimePlatformPolicy.portableArchive,
    });
    const sampleCut = async (nowMs, verifyArchive) => {
      const heldWriterLease = `portable-performance-held:${randomUUID()}`;
      const cutLease = `portable-performance-cut:${randomUUID()}`;
      const lateWriterLease = `portable-performance-late:${randomUUID()}`;
      await admissionGate.enter(heldWriterLease, 'MUTATION');
      database.run(`UPDATE uc_users SET updated_at_ms = updated_at_ms + 1 WHERE user_id = 'portable-performance-user'`);
      let exclusiveStartedAt = null;
      let cutRequestedAt = null;
      let signalCutEntered = () => fail('cut entry signal was not initialized');
      const cutEntered = new Promise((resolveCutEntered) => {
        signalCutEntered = resolveCutEntered;
      });
      const previewStartedAt = performance.now();
      const preview = coordinator.createPreview({
        operationId: randomUUID(),
        nowMs,
        expiresAtMs: nowMs + 60_000,
        userId: 'portable-performance-user',
        runMutationExclusive: async (operation) => {
          await admissionGate.enter(cutLease, 'MUTATION');
          const exclusive = admissionGate.runExclusive(cutLease, 'MUTATION', async () => {
            exclusiveStartedAt = performance.now();
            await operation();
          });
          cutRequestedAt = performance.now();
          signalCutEntered();
          try {
            await exclusive;
          } finally {
            admissionGate.leave(cutLease);
          }
        },
      });
      void preview.catch(() => undefined);
      let lateWriter = null;
      let heldWriterOwned = true;
      try {
        await Promise.race([
          cutEntered,
          preview.then(
            () => fail('portable preview settled before entering the cut'),
            (error) => {
              throw error;
            },
          ),
        ]);
        let lateWriterEntered = false;
        lateWriter = admissionGate.enter(lateWriterLease, 'MUTATION').then(() => {
          lateWriterEntered = true;
          try {
            database.run(`UPDATE uc_users SET updated_at_ms = updated_at_ms + 1 WHERE user_id = 'portable-performance-user'`);
          } finally {
            admissionGate.leave(lateWriterLease);
          }
        });
        await Promise.resolve();
        if (lateWriterEntered) fail('a concurrent mutation entered during the cut drain');
        const releasedAt = performance.now();
        admissionGate.leave(heldWriterLease);
        heldWriterOwned = false;
        const result = await preview;
        await lateWriter;
        if (result.totalItems < CANONICAL_SOURCES || exclusiveStartedAt === null || !lateWriterEntered) {
          fail('the 1000-item cut did not preserve its writer denominator');
        }
        if (cutRequestedAt === null) fail('the cut never reached its admission boundary');
        if (verifyArchive) {
          const archiveStartedAt = performance.now();
          const archive = await coordinator.export({
            operationId: result.operationId,
            passphrase: 'portable-performance-passphrase',
            destinationPath: join(destinationDirectory, `${result.operationId}.sappa`),
            nowMs: nowMs + 1,
          });
          const archiveRoundTripMs = performance.now() - archiveStartedAt;
          rssMonitor.sample();
          const completed = operationStore.find(result.operationId);
          if (archive.bytes < 1 || !/^[0-9a-f]{64}$/u.test(archive.sha256) || completed?.state !== 'COMPLETED' || completed.cleanupState !== 'RELEASED') {
            fail('the archive writer and independent reader did not complete one exact durable operation');
          }
          return {
            cutDrainMs: exclusiveStartedAt - releasedAt,
            cutPreparationMs: cutRequestedAt - previewStartedAt,
            archiveRoundTripMs,
          };
        }
        const cancelled = await coordinator.cancel({
          userId: 'portable-performance-user',
          operationId: result.operationId,
          nowMs: nowMs + 1,
        });
        if (cancelled?.state !== 'CANCELLED' || cancelled.cleanupState !== 'RELEASED') {
          fail('the performance cut did not clean its operation-owned resources');
        }
        return {
          cutDrainMs: exclusiveStartedAt - releasedAt,
          cutPreparationMs: cutRequestedAt - previewStartedAt,
        };
      } finally {
        if (heldWriterOwned) admissionGate.leave(heldWriterLease);
        await Promise.allSettled(lateWriter === null ? [preview] : [preview, lateWriter]);
      }
    };
    const verifiedArchive = await sampleCut(1_000, true);
    for (let warmup = 0; warmup < WARMUPS; warmup += 1) await sampleCut(2_000 + warmup * 10, false);
    const samples = [];
    for (let sample = 0; sample < SAMPLES; sample += 1) samples.push(await sampleCut(10_000 + sample * 10, false));
    peakRssBytes = rssMonitor.stop();
    const cutDrainSamples = samples.map((sample) => sample.cutDrainMs);
    const cutPreparationSamples = samples.map((sample) => sample.cutPreparationMs);
    const cutDrainP95Ms = percentile(cutDrainSamples, 0.95);
    const cutDrainP99Ms = percentile(cutDrainSamples, 0.99);
    const cutPreparationP95Ms = percentile(cutPreparationSamples, 0.95);
    const cutPreparationP99Ms = percentile(cutPreparationSamples, 0.99);
    const budgetFailures = [];
    if (cutDrainP95Ms > CUT_DRAIN_P95_BUDGET_MS || cutDrainP99Ms > CUT_DRAIN_P99_BUDGET_MS) {
      budgetFailures.push(`cut drain exceeded the frozen budget (p95=${cutDrainP95Ms}ms, p99=${cutDrainP99Ms}ms)`);
    }
    if (cutPreparationP95Ms > CUT_PREPARATION_P95_BUDGET_MS || cutPreparationP99Ms > CUT_PREPARATION_P99_BUDGET_MS) {
      budgetFailures.push(`cut preparation exceeded the frozen budget (p95=${cutPreparationP95Ms}ms, p99=${cutPreparationP99Ms}ms)`);
    }
    if (verifiedArchive.archiveRoundTripMs > ARCHIVE_ROUND_TRIP_BUDGET_MS) {
      budgetFailures.push(`the full archive round-trip exceeded the frozen budget (${verifiedArchive.archiveRoundTripMs}ms)`);
    }
    if (peakRssBytes > ARCHIVE_PEAK_RSS_BUDGET_BYTES) {
      budgetFailures.push(`archive execution exceeded the frozen RSS budget (${peakRssBytes} bytes)`);
    }
    process.stdout.write(
      `${JSON.stringify({
        schema: 'P2_PORTABLE_PERFORMANCE_RECEIPT_V1',
        result: budgetFailures.length === 0 ? 'PASSED' : 'FAILED',
        budgetFailures,
        nodeVersion: process.version,
        pnpmVersion: PNPM_VERSION,
        platform: process.platform,
        arch: process.arch,
        commit: receiptCommit(),
        hardware: hardware(),
        fixtureSha256: createHash('sha256').update(fixtureDescriptor).digest('hex'),
        corpus: { canonicalSources: CANONICAL_SOURCES, boundedContentBytes: 64 * 1024 },
        warmupRuns: WARMUPS,
        measuredRuns: SAMPLES,
        cutPreparationMedianMs: median(cutPreparationSamples),
        cutPreparationP95Ms,
        cutPreparationP99Ms,
        acceptedWriteDrainMedianMs: median(cutDrainSamples),
        acceptedWriteDrainP95Ms: cutDrainP95Ms,
        acceptedWriteDrainP99Ms: cutDrainP99Ms,
        archiveRoundTripMs: verifiedArchive.archiveRoundTripMs,
        peakRssBytes,
        thresholds: {
          acceptedWriteDrainP95Ms: CUT_DRAIN_P95_BUDGET_MS,
          acceptedWriteDrainP99Ms: CUT_DRAIN_P99_BUDGET_MS,
          cutPreparationP95Ms: CUT_PREPARATION_P95_BUDGET_MS,
          cutPreparationP99Ms: CUT_PREPARATION_P99_BUDGET_MS,
          archiveRoundTripMs: ARCHIVE_ROUND_TRIP_BUDGET_MS,
          archivePeakRssBytes: ARCHIVE_PEAK_RSS_BUDGET_BYTES,
        },
        thresholdRationale: [
          'The 3 warmup plus 30 measured cut denominator and one full 1000-item writer plus independent-reader round-trip were frozen from the C receipt;',
          'pre-wire separately covers the exact 1 GiB and 8 GiB streaming cases.',
        ].join(' '),
        samples,
      })}\n`,
    );
    if (budgetFailures.length > 0) fail(budgetFailures.join('; '));
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    if (process.platform === 'win32') {
      const cleanupFailures = [];
      if (database !== null && runtimePlatformPolicy !== null) {
        try {
          const retirement = await runtimePlatformPolicy.retireUncomposedStartup(database, { release: () => undefined }, null);
          cleanupFailures.push(...retirement.failures);
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      for (const cleanup of [
        () => {
          peakRssBytes = rssMonitor.stop();
        },
        () => {
          if (dataDirectory !== null) rmSync(dataDirectory, { recursive: true, force: true });
        },
        () => {
          if (destinationDirectory !== null) rmSync(destinationDirectory, { recursive: true, force: true });
        },
        () => {
          if (previousUmask !== null) process.umask(previousUmask);
        },
      ]) {
        try {
          cleanup();
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      if (cleanupFailures.length > 0) throw new AggregateError([...primaryFailures, ...cleanupFailures], 'Portable performance body or cleanup failed');
    } else {
      peakRssBytes = rssMonitor.stop();
      if (database !== null) database.close();
      if (dataDirectory !== null) rmSync(dataDirectory, { recursive: true, force: true });
      if (destinationDirectory !== null) rmSync(destinationDirectory, { recursive: true, force: true });
      if (previousUmask !== null) process.umask(previousUmask);
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
