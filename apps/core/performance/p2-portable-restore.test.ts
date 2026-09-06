import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { cpus, release, totalmem, type } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import type { CoreServiceController, CoreServiceDescriptor, CoreServiceKind } from '@sapilume/agent-connector-bridge/core-service';
import { afterAll, describe, it } from 'vitest';
import { coreRuntimePlatformPolicyFor } from '../src/composition/core-runtime-platform-policy.js';
import { attestStableCoreActivation } from '../src/composition/lifecycle-activation.js';
import { createPortableArchiveCryptoPolicy } from '../src/composition/portable-archive-crypto-policy.js';
import { verifyPortableDerivedState } from '../src/composition/portable-derived-rebuild.js';
import { ensurePortableScratchRoot } from '../src/composition/portable-scratch-discipline.js';
import { applyStableLauncherTransition, type StableLauncherTransition } from '../src/composition/stable-launcher-store.js';
import { createDefaultPlatformAdapter } from '../src/platform/default-platform.js';
import { isInstallLifecyclePlatformAdapter } from '../src/platform/platform-adapter.js';
import { portableTestArchive } from '../src/test-support/portable-archive-test-support.js';
import { createPortableRestoreFixture } from '../src/test-support/portable-restore-fixture.js';

const CANONICAL_SOURCES = 1_000;
const BOUNDED_CONTENT_BYTES = 64 * 1024;
const WARMUPS = 3;
const SAMPLES = process.platform === 'win32' ? 20 : 5;
const TEST_TIMEOUT_MS = process.platform === 'win32' ? 180_000 : 120_000;
const PASSPHRASE = 'portable restore performance passphrase';
const SERVICE_DEFINITION = 'portable-restore-performance-service-v1';
const SERVICE_DEFINITION_DIGEST = createHash('sha256').update(SERVICE_DEFINITION).digest('hex');
const THRESHOLD_RATIONALE =
  process.platform === 'win32'
    ? [
        'Two locked Node 24 Windows x64 20-sample runs on the 1000-Source plus 64-KiB D whole-corpus path measured',
        'preview p95 up to 870.618 ms, confirm through rebuild p95 up to 2280.650 ms, activation p95 up to 98.390 ms,',
        'total p95 up to 3222.574 ms, and peak RSS up to 540925952 bytes.',
        'The Windows ratchet retains bounded filesystem, process, and security-provider jitter without changing',
        'the corpus, sample count, derived-state rebuild, or terminal activation proof.',
      ].join(' ')
    : [
        'Locked Node 24 Darwin calibration on the 1000-Source plus 64-KiB D whole-corpus path measured preview p95 591.383 ms,',
        'confirm through rebuild p95 1552.664 ms, activation p95 35.026 ms, total p95 2156.954 ms,',
        'and peak RSS 593494016 bytes. The original Darwin budgets remain unchanged.',
      ].join(' ');
const REPOSITORY_ROOT = resolve(import.meta.dirname, '../../..');
const BUDGETS = Object.freeze(
  process.platform === 'win32'
    ? {
        previewAuthenticationP95Ms: 1_100,
        confirmationValidationRestoreRebuildHandoffP95Ms: 3_000,
        activationP95Ms: 125,
        totalP95Ms: 4_200,
        peakRssBytes: 768 * 1024 * 1024,
      }
    : {
        previewAuthenticationP95Ms: 900,
        confirmationValidationRestoreRebuildHandoffP95Ms: 2_500,
        activationP95Ms: 100,
        totalP95Ms: 3_500,
        peakRssBytes: 768 * 1024 * 1024,
      },
);

interface Sample {
  readonly activationMs: number;
  readonly confirmationValidationRestoreRebuildHandoffMs: number;
  readonly previewAuthenticationMs: number;
  readonly totalMs: number;
}

class RecordingService implements CoreServiceController {
  constructor(
    readonly serviceKind: CoreServiceKind,
    readonly serviceId: string,
    readonly definitionPath: string,
  ) {}

  renderDefinition(_descriptor: CoreServiceDescriptor): string {
    return SERVICE_DEFINITION;
  }
  readInstalledDefinition(): string {
    return SERVICE_DEFINITION;
  }
  install(): Promise<void> {
    return Promise.resolve();
  }
  kickstart(): Promise<void> {
    return Promise.resolve();
  }
  unload(): Promise<void> {
    return Promise.resolve();
  }
  removeDefinition(): void {}
  uninstall(): Promise<void> {
    return Promise.resolve();
  }
  isLoaded(): Promise<boolean> {
    return Promise.resolve(true);
  }
  loadedPid(): Promise<number> {
    return Promise.resolve(process.pid);
  }
  ownsRuntime(): Promise<boolean> {
    return Promise.resolve(true);
  }
  uninstallRecoveryAction(): string {
    return 'portable-restore-performance';
  }
}

function percentile(values: readonly number[], quantile: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * quantile) - 1]!;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function commit(): string {
  const value = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: REPOSITORY_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!/^[0-9a-f]{40}$/u.test(value)) throw new Error('P2 restore performance requires an exact Git commit');
  return value;
}

function transition(fixture: ReturnType<typeof createPortableRestoreFixture>, name: StableLauncherTransition, attemptId?: string): void {
  const current = fixture.lifecycleStore.read();
  if (current === null) throw new Error('portable restore lifecycle disappeared');
  fixture.lifecycleStore.compareAndSwap(current.launcherControl.storeRevision, fixture.baton, (payload) => ({
    ...payload,
    launcherControl: applyStableLauncherTransition({
      control: payload.launcherControl,
      transition: name,
      nowMs: payload.launcherControl.storeRevision + 20,
      attemptId,
    }),
  }));
}

function summarize(samples: readonly Sample[], key: keyof Sample) {
  const values = samples.map((sample) => sample[key]);
  return Object.freeze({
    medianMs: median(values),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(...values),
  });
}

function requireBudget(actual: number, budget: number, name: string): void {
  if (actual > budget) throw new Error(`P2 restore performance ${name} exceeded ${budget}: ${actual}`);
}

describe('P2-06D portable restore performance', () => {
  const hostPlatform = createDefaultPlatformAdapter();
  if (!isInstallLifecyclePlatformAdapter(hostPlatform)) throw new Error('portable restore performance requires a production lifecycle host');
  const runtimePlatformPolicy = coreRuntimePlatformPolicyFor(hostPlatform.kind);
  const cryptoPolicy = createPortableArchiveCryptoPolicy(process.platform);
  let archive: Buffer;
  let peakRssBytes = process.memoryUsage.rss();
  const monitor = setInterval(() => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
  }, 5);
  monitor.unref();

  afterAll(() => clearInterval(monitor));

  it(
    'keeps the locked whole-corpus authentication, restore, rebuild and activation path bounded',
    async () => {
      archive = await portableTestArchive(PASSPHRASE, {
        sourceCount: CANONICAL_SOURCES,
        boundedContentBytes: BOUNDED_CONTENT_BYTES,
      });
      const archiveSha256 = createHash('sha256').update(archive).digest('hex');
      const run = async (ordinal: number): Promise<Sample> => {
        const fixture = createPortableRestoreFixture({
          cryptoPolicy,
          databasePolicy: runtimePlatformPolicy.database,
          readModelPublication: runtimePlatformPolicy.readModelPublication,
          serviceRef: (installationRoot) => {
            const owner = hostPlatform.createCoreLauncher(hostPlatform.resolveInstallLayout(process.env, installationRoot));
            return {
              serviceKind: owner.serviceKind,
              serviceId: owner.serviceId,
              definitionPath: owner.definitionPath,
              definitionDigest: SERVICE_DEFINITION_DIGEST,
            };
          },
        });
        try {
          const serviceRef = fixture.lifecycleStore.read()?.coordinatorPayload.serviceRef;
          if (serviceRef === null || serviceRef === undefined) throw new Error('portable restore service owner is absent');
          const service = new RecordingService(serviceRef.serviceKind, serviceRef.serviceId, serviceRef.definitionPath);
          const serviceDescriptor: CoreServiceDescriptor = {
            programArguments: [],
            environment: {},
            stdoutPath: '',
            stderrPath: '',
          };
          writeFileSync(fixture.archivePath, archive, { mode: 0o600 });

          const started = performance.now();
          const previewStarted = performance.now();
          const preview = await fixture.coordinator.preview({
            userId: fixture.userId,
            archivePath: fixture.archivePath,
            passphrase: PASSPHRASE,
            nowMs: 10 + ordinal * 10,
          });
          const previewAuthenticationMs = performance.now() - previewStarted;

          const confirmationStarted = performance.now();
          await fixture.coordinator.confirm({
            userId: fixture.userId,
            operationId: preview.operationId,
            previewBindingDigest: preview.previewBindingDigest,
            archivePath: fixture.archivePath,
            passphrase: PASSPHRASE,
            nowMs: 11 + ordinal * 10,
          });
          const confirmationValidationRestoreRebuildHandoffMs = performance.now() - confirmationStarted;
          const prepared = fixture.lifecycleStore.read();
          const targetPair = prepared?.launcherControl.launcherView?.targetPair;
          if (prepared?.coordinatorPayload.currentOperation?.kind !== 'PORTABLE_RESTORE_ACTIVATION' || targetPair === undefined)
            throw new Error('portable restore did not produce one lifecycle handoff');
          const restored = runtimePlatformPolicy.database.openDatabase(join(targetPair.dataDir, 'sapilume.db'), 5_000);
          try {
            if (restored.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')?.count !== CANONICAL_SOURCES) {
              throw new Error('portable restore performance corpus was not fully restored');
            }
            verifyPortableDerivedState(restored);
          } finally {
            restored.close();
          }

          const activationStarted = performance.now();
          ensurePortableScratchRoot(fixture.pair.dataDir, Error);
          fixture.database.close();
          if (process.platform === 'win32') transition(fixture, 'ACTIVATE_PREPARED_TARGET_WINDOWS');
          else {
            transition(fixture, 'ADVANCE_PREPARED');
            transition(fixture, 'ACTIVATE_TARGET');
          }
          const attemptId = randomUUID();
          transition(fixture, 'WRITE_TARGET_INTENT', attemptId);
          const activated = await attestStableCoreActivation({
            storePath: fixture.storePath,
            generationsRoot: fixture.generationsRoot,
            baton: fixture.baton,
            pair: targetPair,
            launchAttemptToken: attemptId,
            uiRoot: join(targetPair.executableRoot, targetPair.uiRootRelative),
            nowMs: 30 + ordinal * 10,
            service,
            serviceDescriptor,
          });
          const activationMs = performance.now() - activationStarted;
          const completed = fixture.lifecycleStore.read();
          if (
            !activated ||
            completed?.coordinatorPayload.currentOperation !== null ||
            completed.coordinatorPayload.terminalReceipts.at(-1)?.outcome !== 'COMPLETED'
          ) {
            throw new Error('portable restore activation did not reach one terminal owner');
          }
          return {
            activationMs,
            confirmationValidationRestoreRebuildHandoffMs,
            previewAuthenticationMs,
            totalMs: performance.now() - started,
          };
        } finally {
          fixture.cleanup();
        }
      };

      for (let warmup = 0; warmup < WARMUPS; warmup += 1) await run(warmup);
      const samples: Sample[] = [];
      for (let sample = 0; sample < SAMPLES; sample += 1) samples.push(await run(WARMUPS + sample));
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
      const previewAuthentication = summarize(samples, 'previewAuthenticationMs');
      const confirmationValidationRestoreRebuildHandoff = summarize(samples, 'confirmationValidationRestoreRebuildHandoffMs');
      const activation = summarize(samples, 'activationMs');
      const total = summarize(samples, 'totalMs');
      const passed =
        previewAuthentication.p95Ms <= BUDGETS.previewAuthenticationP95Ms &&
        confirmationValidationRestoreRebuildHandoff.p95Ms <= BUDGETS.confirmationValidationRestoreRebuildHandoffP95Ms &&
        activation.p95Ms <= BUDGETS.activationP95Ms &&
        total.p95Ms <= BUDGETS.totalP95Ms &&
        peakRssBytes <= BUDGETS.peakRssBytes;
      const cpu = cpus()[0];
      console.log(
        JSON.stringify({
          schema: 'P2_06D_PORTABLE_RESTORE_PERFORMANCE_RECEIPT_V1',
          result: passed ? 'PASSED' : 'FAILED',
          nodeVersion: process.version,
          pnpmVersion: '10.30.3',
          platform: process.platform,
          arch: process.arch,
          commit: commit(),
          hardware: {
            os: `${type()} ${release()}`,
            cpuModel: cpu?.model ?? 'unavailable',
            logicalCpuCount: cpus().length,
            memoryBytes: totalmem(),
          },
          archiveSha256,
          corpus: {
            canonicalSources: CANONICAL_SOURCES,
            boundedContentBytes: BOUNDED_CONTENT_BYTES,
            derivedIndexes: true,
          },
          warmupRuns: WARMUPS,
          measuredRuns: SAMPLES,
          previewAuthentication,
          confirmationValidationRestoreRebuildHandoff,
          activation,
          total,
          peakRssBytes,
          thresholds: BUDGETS,
          thresholdRationale: THRESHOLD_RATIONALE,
          samples,
        }),
      );
      requireBudget(previewAuthentication.p95Ms, BUDGETS.previewAuthenticationP95Ms, 'preview authentication p95');
      requireBudget(
        confirmationValidationRestoreRebuildHandoff.p95Ms,
        BUDGETS.confirmationValidationRestoreRebuildHandoffP95Ms,
        'confirmation validation restore rebuild handoff p95',
      );
      requireBudget(activation.p95Ms, BUDGETS.activationP95Ms, 'activation p95');
      requireBudget(total.p95Ms, BUDGETS.totalP95Ms, 'total p95');
      requireBudget(peakRssBytes, BUDGETS.peakRssBytes, 'peak RSS bytes');
    },
    TEST_TIMEOUT_MS,
  );
});
