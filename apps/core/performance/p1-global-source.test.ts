import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { EXCLUSIVE_SOURCE_CANDIDATE_PAGE_SQL, EXCLUSIVE_SOURCE_CTE } from '../src/adapters/sqlite/cognition-source-deletion-repository.js';
import { SqliteDataLifecycleRepository } from '../src/adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../src/adapters/sqlite/source-evidence-repository.js';
import { EXACT_QUOTE_CANDIDATES_SQL } from '../src/adapters/sqlite/source-evidence-sql.js';
import {
  EXACT_QUOTE_CLAIM_DUE_SQL,
  EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT,
  EXACT_QUOTE_SMALL_BATCH_SETTLE_SQL,
} from '../src/adapters/sqlite/source-exact-quote-index-repository.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { DataLifecycle } from '../src/modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../src/modules/source-evidence/source-evidence.js';
import type { SourceFileImportCommit } from '../src/modules/source-evidence/source-evidence-contract.js';
import { GARDEN_SUMMARY_SQL, GardenSummaryReadModel } from '../src/support/read-models/garden-summary-read-model.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { runAllCleanups } from '../src/support/resource-cleanup.js';
import { commitFileFixture } from '../src/test-support/source-evidence-fixture.js';
import { registerMeasurementCleanupCases } from './measurement-cleanup-cases.js';
import {
  expectLatency,
  type IsolatedCore,
  isolatedCoreResidentBytes,
  type Metrics,
  measureConcurrentHttp,
  percentile,
  startIsolatedCore,
} from './read-model-performance-harness.js';
import { buildCanonicalSourceCorpus, canonicalSourceOwnerDigest, convergeCanonicalSourceDerivation } from './source-performance-fixture.js';

const roots: string[] = [];
const SOURCE_CONVERGENCE_SAMPLES = process.platform === 'win32' ? 20 : 5;
const IMPORT_ISOLATED_SAMPLES = 120;
let database: SqliteDatabase | null = null;
const expectedPerformanceCase = (() => {
  const value = process.env['SAPILUME_SOURCE_PERFORMANCE_CASE'];
  if (value === undefined || value === 'source' || value === 'cascade') return value;
  throw new Error(`invalid SAPILUME_SOURCE_PERFORMANCE_CASE: ${value}`);
})();
const executedPerformanceCases = new Set<'source' | 'cascade'>();

interface LatencyBudget {
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly rss: number;
  readonly lag: number;
  readonly response: number;
}

interface SourceConvergenceBudget extends LatencyBudget {
  readonly bindMax: number;
}

interface CascadeSafetyBudget {
  readonly candidateOverflowMaxMs: number;
  readonly receiptOverflowMaxMs: number;
  readonly previewPageMaxBytes: number;
  readonly rejectionMaxBytes: number;
}

interface SourcePerformanceBudgets {
  readonly import: LatencyBudget;
  readonly exactIndex: SourceConvergenceBudget;
  readonly sources: SourceConvergenceBudget;
  readonly joint: SourceConvergenceBudget;
  readonly quote: LatencyBudget;
  readonly cascadePreview: LatencyBudget;
  readonly cascadeConfirm: LatencyBudget;
  readonly cascadeSafety: CascadeSafetyBudget;
}

const BASELINE_SOURCE_PERFORMANCE_BUDGETS = Object.freeze<SourcePerformanceBudgets>({
  import: { p95: 1_500, p99: 2_000, max: 2_500, rss: 192 * 1024 * 1024, lag: 75, response: 64 * 1024 },
  exactIndex: {
    p95: 45_000 * 1.2,
    p99: 60_000 * 1.2,
    max: 60_000 * 1.2,
    rss: 512 * 1024 * 1024 * 1.2,
    lag: 50 * 1.2,
    response: 64 * 1024,
    bindMax: 1_000 * 1.2,
  },
  sources: { p95: 45_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 },
  joint: { p95: 60_000 * 1.2, p99: 60_000 * 1.2, max: 60_000 * 1.2, rss: 512 * 1024 * 1024 * 1.2, lag: 50 * 1.2, response: 64 * 1024, bindMax: 1_000 * 1.2 },
  quote: { p95: 100 * 1.2, p99: 200 * 1.2, max: 350 * 1.2, rss: 64 * 1024 * 1024 * 1.2, lag: 25 * 1.2, response: 16 * 1024 },
  cascadePreview: { p95: 1_500, p99: 2_500, max: 3_000, rss: 256 * 1024 * 1024, lag: 75, response: 256 * 1024 },
  cascadeConfirm: { p95: 1_300, p99: 1_600, max: 1_800, rss: 192 * 1024 * 1024, lag: 800, response: 64 * 1024 },
  cascadeSafety: { candidateOverflowMaxMs: 500, receiptOverflowMaxMs: 500, previewPageMaxBytes: 256 * 1024, rejectionMaxBytes: 64 * 1024 },
});

const WINDOWS_SOURCE_PERFORMANCE_BUDGETS = Object.freeze<SourcePerformanceBudgets>({
  import: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.import, lag: 150 },
  exactIndex: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.exactIndex, lag: 75 * 1.2, bindMax: 2_500 * 1.2 },
  sources: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.sources, p95: 50_000 * 1.2, lag: 75 * 1.2, bindMax: 2_500 * 1.2 },
  joint: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.joint, lag: 75 * 1.2, bindMax: 2_500 * 1.2 },
  quote: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.quote, p95: 220 * 1.2, p99: 250 * 1.2, max: 400 * 1.2, rss: 80 * 1024 * 1024 * 1.2, lag: 35 * 1.2 },
  cascadePreview: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadePreview, lag: 150 },
  cascadeConfirm: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadeConfirm, p95: 2_500, p99: 2_600, max: 2_800, lag: 1_600 },
  cascadeSafety: { ...BASELINE_SOURCE_PERFORMANCE_BUDGETS.cascadeSafety, candidateOverflowMaxMs: 600 },
});

const SOURCE_PERFORMANCE_BUDGETS = process.platform === 'win32' ? WINDOWS_SOURCE_PERFORMANCE_BUDGETS : BASELINE_SOURCE_PERFORMANCE_BUDGETS;
// 2026-11-11: user authorizes 120% of the original 300k Source time/RSS ceilings.
// Corpus, samples, response bounds, semantic checks, import and cascade gates are unchanged.
const SOURCE_PERFORMANCE_BUDGET_RATIONALE =
  process.platform === 'win32'
    ? [
        'Locked Node 24 Windows x64 on SSD-backed NTFS: one complete 300k Source denominator and two independent 10k cascade denominators',
        'showed stable platform-specific process-bind, loopback, SQLite write, and event-loop costs.',
        'The user-approved 2500ms bind ceiling covers observed first starts of 1962-2084ms; first samples remain included.',
        'The 400ms exact-quote maximum covers one 367.8ms Windows tail while the 960-request P95/P99 stay fixed.',
        'Original corpus, sample counts, semantic proofs, 60-second convergence ceiling,',
        'and response-size bounds remain unchanged; the dated 2026-11-11 authorization below supersedes the listed historical performance ceilings.',
      ].join(' ')
    : [
        '2026-11-11 user authorization: 300k exact-index, Sources, joint and quote time/RSS ceilings are 120% of the original values.',
        'Import and cascade gates, response bounds and all functional assertions are unchanged.',
      ].join(' ');

function reportSourcePerformanceBudgets(): void {
  process.stdout.write(
    `P1 global Source performance budgets: ${JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      budgets: SOURCE_PERFORMANCE_BUDGETS,
      rationale: SOURCE_PERFORMANCE_BUDGET_RATIONALE,
    })}\n`,
  );
}

afterAll(async () => {
  if (process.platform === 'win32') {
    runAllCleanups('Source performance fixture cleanup failed', [
      () => {
        if (database?.isOpen) database.close();
      },
      ...roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
  } else {
    if (database?.isOpen) database.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
  if (expectedPerformanceCase !== undefined && (executedPerformanceCases.size !== 1 || !executedPerformanceCases.has(expectedPerformanceCase))) {
    throw new Error(`expected performance case ${expectedPerformanceCase}, executed ${[...executedPerformanceCases].join(', ') || 'none'}`);
  }
});

function tenMiBParagraphCorpus(): Buffer {
  const target = 10 * 1024 * 1024;
  const paragraphs = Array.from({ length: 5_120 }, (_, index) => `${index.toString().padStart(4, '0')} 中文🙂 ${'x'.repeat(2_020)}`);
  const prefix = Buffer.from(`${paragraphs.join('\r\n\r\n')}\r\n\r\n`, 'utf8');
  if (prefix.byteLength >= target) throw new Error('performance fixture exceeds the 10 MiB boundary');
  return Buffer.concat([prefix, Buffer.alloc(target - prefix.byteLength, 0x79)]);
}

async function importFile(
  core: IsolatedCore,
  payloadFile: File,
  importRequestId: string,
): Promise<{ bytes: Buffer; body: { sourceId: string; sourceRevisionId: string } }> {
  const form = new FormData();
  form.append('importRequestId', importRequestId);
  form.append('mode', 'IMPORT_ONLY');
  form.append('file', payloadFile, `${importRequestId}.txt`);
  const response = await fetch(`${core.origin}/api/v1/sources/files`, {
    method: 'POST',
    headers: {
      origin: core.origin,
      'x-sapilume-web-session': core.sessionToken,
      'x-sapilume-csrf': core.csrfToken,
    },
    body: form,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  return {
    bytes,
    body: JSON.parse(bytes.toString('utf8')) as { sourceId: string; sourceRevisionId: string },
  };
}

async function resolveExactQuoteThroughHttp(
  core: IsolatedCore,
  quote: string,
  ordinal: number,
): Promise<{ readonly bytes: number; readonly body: Record<string, unknown> }> {
  const response = await fetch(`${core.origin}/api/v1/cognition-commands`, {
    method: 'POST',
    headers: {
      origin: core.origin,
      'content-type': 'application/json',
      'x-sapilume-web-session': core.sessionToken,
      'x-sapilume-csrf': core.csrfToken,
    },
    body: JSON.stringify({
      operation: 'DISTILL',
      commandText: 'Resolve this exact quote for the performance gate.',
      evidenceRefs: null,
      exactQuote: quote,
      cognitionId: null,
      expectedRevisionId: null,
      idempotencyKey: `quote-performance-${ordinal}-${randomUUID()}`,
    }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  return { bytes: bytes.byteLength, body: JSON.parse(bytes.toString('utf8')) as Record<string, unknown> };
}

async function sourceReadinessThroughHttp(core: IsolatedCore): Promise<{
  readonly bytes: number;
  readonly exactQuote: 'CURRENT' | 'UPDATING' | 'FAILED';
  readonly sources: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED';
}> {
  const response = await fetch(`${core.origin}/api/v1/sources?limit=1`, {
    headers: {
      origin: core.origin,
      'x-sapilume-web-session': core.sessionToken,
    },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  const body = JSON.parse(bytes.toString('utf8')) as {
    exactQuoteReadiness?: unknown;
    readModel?: { readiness?: unknown };
  };
  if (
    !['CURRENT', 'UPDATING', 'FAILED'].includes(String(body.exactQuoteReadiness)) ||
    !['CURRENT', 'UPDATING', 'DEGRADED', 'FAILED'].includes(String(body.readModel?.readiness))
  ) {
    throw new Error('Source readiness response is invalid');
  }
  return {
    bytes: bytes.byteLength,
    exactQuote: body.exactQuoteReadiness as 'CURRENT' | 'UPDATING' | 'FAILED',
    sources: body.readModel!.readiness as 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED',
  };
}
type SourceDerivation = 'exact-quote' | 'sources' | 'joint';
type SourceConvergenceMetric = Awaited<ReturnType<typeof waitForSourceDerivation>>;

function expectSourceConvergence(label: string, metrics: readonly SourceConvergenceMetric[], limits: SourceConvergenceBudget): void {
  const elapsed = metrics.map((metric) => metric.elapsedMs);
  const result = {
    p95: percentile(elapsed, 0.95),
    p99: percentile(elapsed, 0.99),
    max: Math.max(...elapsed),
    peakRssBytes: Math.max(...metrics.map((metric) => metric.peakRssBytes)),
    worstLagP99Ms: Math.max(...metrics.map((metric) => metric.lagP99Ms)),
    maxResponseBytes: Math.max(...metrics.map((metric) => metric.maxResponseBytes)),
    maxBindMs: Math.max(...metrics.map((metric) => metric.bindMs)),
  };
  process.stdout.write(`${label}: ${JSON.stringify(result)}\n`);
  expect.soft(result.p95, `${label} p95`).toBeLessThanOrEqual(limits.p95);
  expect.soft(result.p99, `${label} p99`).toBeLessThanOrEqual(limits.p99);
  expect.soft(result.max, `${label} max`).toBeLessThanOrEqual(limits.max);
  expect.soft(result.peakRssBytes, `${label} peak RSS`).toBeLessThanOrEqual(limits.rss);
  expect.soft(result.worstLagP99Ms, `${label} worst event-loop lag p99`).toBeLessThanOrEqual(limits.lag);
  expect.soft(result.maxResponseBytes, `${label} response bytes`).toBeLessThanOrEqual(limits.response);
  expect.soft(result.maxBindMs, `${label} Core HTTP bind max`).toBeLessThanOrEqual(limits.bindMax);
}

async function waitForSourceDerivation(
  core: IsolatedCore,
  derivation: SourceDerivation,
  run: number,
): Promise<{
  readonly elapsedMs: number;
  readonly peakRssBytes: number;
  readonly lagP99Ms: number;
  readonly maxResponseBytes: number;
  readonly bindMs: number;
}> {
  let peakRssBytes = await isolatedCoreResidentBytes(core);
  let maxResponseBytes = 0;
  let elapsedMs = 0;
  let sampling = true;
  let samplingLoop: Promise<void> | undefined;
  const failures: unknown[] = [];
  try {
    samplingLoop = (async () => {
      while (sampling) {
        peakRssBytes = Math.max(peakRssBytes, await isolatedCoreResidentBytes(core));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    void samplingLoop.catch(() => undefined);
    await core.startLagMeasurement();
    for (;;) {
      const readiness = await sourceReadinessThroughHttp(core);
      maxResponseBytes = Math.max(maxResponseBytes, readiness.bytes);
      if (readiness.exactQuote === 'FAILED' || readiness.sources === 'FAILED') {
        throw new Error('Source owner-receipt convergence failed');
      }
      const converged =
        derivation === 'exact-quote'
          ? readiness.exactQuote === 'CURRENT'
          : derivation === 'sources'
            ? readiness.sources === 'CURRENT'
            : readiness.exactQuote === 'CURRENT' && readiness.sources === 'CURRENT';
      if (converged) break;
      if (performance.now() - core.startedAtMs > 60_000) {
        const diagnostic = openDatabase(join(core.dataDir, 'sapilume.db'), 5_000);
        try {
          const exactQuote = diagnostic.all<{ status: string; count: number }>(
            `SELECT status, count(*) AS count FROM se_exact_quote_index_work
             GROUP BY status ORDER BY status`,
          );
          const projections = diagnostic.all<{
            projection_kind: string;
            status: string;
            count: number;
          }>(
            `SELECT projection_kind, status, count(*) AS count
             FROM app_projection_work_receipts
             GROUP BY projection_kind, status ORDER BY projection_kind, status`,
          );
          const rows = diagnostic.get<{
            sources: number;
            gardenSources: number;
            exactQuoteDocuments: number;
          }>(
            `SELECT
               (SELECT count(*) FROM app_source_library_rows) AS sources,
               (SELECT garden_source_count FROM app_projection_watermarks
                WHERE projection_kind = 'SOURCES') AS gardenSources,
               (SELECT count(*) FROM se_exact_quote_documents) AS exactQuoteDocuments`,
          );
          throw new Error(
            `${derivation} convergence run ${run} exceeded 60 seconds: ${JSON.stringify({
              exactQuote,
              projections,
              rows,
            })}`,
          );
        } finally {
          diagnostic.close();
        }
      }
      // G2 §6.3 freezes readiness observation at 10 GET/s.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    elapsedMs = performance.now() - core.startedAtMs;
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    sampling = false;
    try {
      await samplingLoop;
    } catch (error) {
      if (failures.length > 0) {
        throw new AggregateError([...failures, error], 'source convergence and RSS sampler both failed');
      }
      throw error;
    }
  }
  return {
    elapsedMs,
    peakRssBytes,
    lagP99Ms: await core.readLagP99Ms(),
    maxResponseBytes,
    bindMs: core.bindMs,
  };
}

interface CascadePreviewBody {
  readonly mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS';
  readonly previewId: string;
  readonly sourceId: string;
  readonly sourceGeneration: number;
  readonly candidateCount: number;
}

async function cascadePreviewThroughHttp(
  core: IsolatedCore,
  sourceId: string,
  ordinal: number,
): Promise<{ readonly bytes: number; readonly body: CascadePreviewBody }> {
  const response = await fetch(`${core.origin}/api/v1/sources/${encodeURIComponent(sourceId)}/deletion-previews`, {
    method: 'POST',
    headers: {
      origin: core.origin,
      'content-type': 'application/json',
      'x-sapilume-web-session': core.sessionToken,
      'x-sapilume-csrf': core.csrfToken,
    },
    body: JSON.stringify({
      requestId: `cascade-performance-${ordinal}-${randomUUID()}`,
      mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
      expectedSourceGeneration: 1,
    }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  return { bytes: bytes.byteLength, body: JSON.parse(bytes.toString('utf8')) as CascadePreviewBody };
}

async function cascadePreviewPageThroughHttp(core: IsolatedCore, previewId: string, candidateCount: number): Promise<number> {
  const response = await fetch(`${core.origin}/api/v1/source-deletion-previews/${encodeURIComponent(previewId)}/items?afterOrdinal=-1&limit=100`, {
    headers: {
      origin: core.origin,
      'x-sapilume-web-session': core.sessionToken,
    },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  const body = JSON.parse(bytes.toString('utf8')) as { items?: unknown[]; nextOrdinal?: unknown };
  expect(body.items).toHaveLength(Math.min(candidateCount, 100));
  expect(body.nextOrdinal === null ? null : typeof body.nextOrdinal).toBe(candidateCount > 100 ? 'number' : null);
  return bytes.byteLength;
}

async function confirmCascadeThroughHttp(core: IsolatedCore, preview: CascadePreviewBody): Promise<number> {
  const response = await fetch(`${core.origin}/api/v1/sources/${encodeURIComponent(preview.sourceId)}`, {
    method: 'DELETE',
    headers: {
      origin: core.origin,
      'content-type': 'application/json',
      'x-sapilume-web-session': core.sessionToken,
      'x-sapilume-csrf': core.csrfToken,
    },
    body: JSON.stringify({
      mode: preview.mode,
      previewId: preview.previewId,
      confirm: true,
    }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({
    sourceId: preview.sourceId,
    completed: true,
    status: 'completed',
  });
  return bytes.byteLength;
}

async function rejectedCascadePreviewThroughHttp(
  core: IsolatedCore,
  sourceId: string,
  ordinal: number,
): Promise<{ readonly elapsedMs: number; readonly bytes: number }> {
  const started = performance.now();
  const response = await fetch(`${core.origin}/api/v1/sources/${encodeURIComponent(sourceId)}/deletion-previews`, {
    method: 'POST',
    headers: {
      origin: core.origin,
      'content-type': 'application/json',
      'x-sapilume-web-session': core.sessionToken,
      'x-sapilume-csrf': core.csrfToken,
    },
    body: JSON.stringify({
      requestId: `cascade-overcap-${ordinal}-${randomUUID()}`,
      mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
      expectedSourceGeneration: 1,
    }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(413);
  expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({
    error: { code: 'SOURCE_DELETION_PREVIEW_TOO_LARGE' },
  });
  return { elapsedMs: performance.now() - started, bytes: bytes.byteLength };
}

function verifyImportedSpans(dataDir: string, sourceRevisionId: string, payload: Buffer): void {
  const db = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
  try {
    const spans = db.all<{
      start_utf8_byte: number;
      end_utf8_byte: number;
      quote_sha256: string;
    }>(
      `SELECT span.start_utf8_byte, span.end_utf8_byte, span.quote_sha256
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence USING (evidence_id)
       WHERE evidence.source_revision_id = ?
       ORDER BY span.start_utf8_byte, span.end_utf8_byte`,
      sourceRevisionId,
    );
    expect(spans.length).toBeGreaterThanOrEqual(5_120);
    for (const span of spans) {
      const bytes = payload.subarray(span.start_utf8_byte, span.end_utf8_byte);
      expect(span.quote_sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
  } finally {
    db.close();
  }
}

async function measureIsolatedImportSample(
  payload: Buffer,
  payloadFile: File,
  ordinal: number,
  warmups: number,
): Promise<{
  elapsedMs: number;
  rssDeltaBytes: number;
  lagMs: number;
  responseBytes: number;
  maxHealthLatencyMs: number;
  maxHealthResponseBytes: number;
}> {
  const root = mkdtempSync(join(tmpdir(), `sapilume-source-import-${warmups === 0 ? 'cold' : 'hot'}-${ordinal}-`));
  roots.push(root);
  const dataDir = join(root, 'data');
  const core = await startIsolatedCore(dataDir);
  const sampleFailures: unknown[] = [];
  try {
    for (let index = 0; index < warmups; index += 1) {
      await importFile(core, payloadFile, `sample-${ordinal}-warmup-${index}`);
    }
    // Measure a genuinely hot steady state, not a timed request racing the
    // warmups' exact-quote and Sources owners behind an arbitrary sleep.
    const quiescenceDeadline = performance.now() + 30_000;
    for (;;) {
      const readiness = await sourceReadinessThroughHttp(core);
      if (readiness.exactQuote === 'FAILED' || readiness.sources === 'FAILED') throw new Error('Source warmup convergence failed');
      if (readiness.exactQuote === 'CURRENT' && readiness.sources === 'CURRENT') break;
      if (performance.now() >= quiescenceDeadline) throw new Error('Source warmup convergence exceeded 30 seconds');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Use the same owned-tree population before and during the import.
    const baselineRss = await isolatedCoreResidentBytes(core);
    let peakRss = baselineRss;
    const healthLatencies: number[] = [];
    let maxHealthResponseBytes = 0;
    let sampling = true;
    let samplingLoop: Promise<void> | undefined;
    let imported: Awaited<ReturnType<typeof importFile>>;
    let elapsedMs: number;
    let sampleStartedAt: string;
    let measurementFailed = false;
    let measurementError: unknown;
    try {
      await core.startLagMeasurement();
      samplingLoop = (async () => {
        while (sampling) {
          const started = performance.now();
          const [health, rss] = await Promise.all([fetch(`${core.origin}/health/live`), isolatedCoreResidentBytes(core)]);
          const bytes = Buffer.from(await health.arrayBuffer());
          expect(health.status).toBe(200);
          maxHealthResponseBytes = Math.max(maxHealthResponseBytes, bytes.byteLength);
          healthLatencies.push(performance.now() - started);
          peakRss = Math.max(peakRss, rss);
          const remaining = 50 - (performance.now() - started);
          if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
        }
      })();
      void samplingLoop.catch(() => undefined);
      sampleStartedAt = new Date().toISOString();
      await new Promise((resolve) => setTimeout(resolve, 60));
      const started = performance.now();
      imported = await importFile(core, payloadFile, `sample-${ordinal}-timed`);
      elapsedMs = performance.now() - started;
    } catch (error) {
      measurementFailed = true;
      measurementError = error;
      throw error;
    } finally {
      sampling = false;
      try {
        await samplingLoop;
      } catch (samplingError) {
        if (measurementFailed) {
          throw new AggregateError([measurementError, samplingError], 'Source import and sampling failed');
        }
        throw samplingError;
      }
    }
    const lagMs = await core.readLagP99Ms();
    await core.close();
    verifyImportedSpans(dataDir, imported.body.sourceRevisionId, payload);
    console.info(
      JSON.stringify({
        kind: 'source-import-sample',
        ordinal,
        warmups,
        pid: core.child.pid,
        startedAt: sampleStartedAt,
        elapsedMs,
        lagMs,
        rssDeltaBytes: Math.max(0, peakRss - baselineRss),
        responseBytes: imported.bytes.byteLength,
        maxHealthLatencyMs: Math.max(...healthLatencies, 0),
      }),
    );
    return {
      elapsedMs,
      rssDeltaBytes: Math.max(0, peakRss - baselineRss),
      lagMs,
      responseBytes: imported.bytes.byteLength,
      maxHealthLatencyMs: Math.max(...healthLatencies, 0),
      maxHealthResponseBytes,
    };
  } catch (error) {
    sampleFailures.push(error);
    throw error;
  } finally {
    try {
      if (core.child.exitCode === null) await core.close();
      rmSync(root, { recursive: true, force: true });
    } catch (cleanupError) {
      if (sampleFailures.length > 0) {
        throw new AggregateError([...sampleFailures, cleanupError], 'Source import sample and Core cleanup both failed');
      }
      throw cleanupError;
    }
  }
}

async function measureIsolatedImports(
  payload: Buffer,
  warmups: number,
): Promise<Metrics & { readonly maxHealthLatencyMs: number; readonly maxHealthResponseBytes: number }> {
  const measured = [];
  const payloadFile = new File([new Uint8Array(payload)], 'source-performance.txt', { type: 'text/plain' });
  for (let index = 0; index < IMPORT_ISOLATED_SAMPLES; index += 1) {
    measured.push(await measureIsolatedImportSample(payload, payloadFile, index, warmups));
  }
  return {
    samples: measured.map(({ elapsedMs }) => elapsedMs),
    rssDeltaBytes: Math.max(...measured.map(({ rssDeltaBytes }) => rssDeltaBytes)),
    lagP99Ms: percentile(
      measured.map(({ lagMs }) => lagMs),
      0.99,
    ),
    maxResponseBytes: Math.max(...measured.map(({ responseBytes }) => responseBytes), 0),
    maxHealthLatencyMs: Math.max(...measured.map(({ maxHealthLatencyMs }) => maxHealthLatencyMs), 0),
    maxHealthResponseBytes: Math.max(...measured.map(({ maxHealthResponseBytes }) => maxHealthResponseBytes), 0),
  };
}

// Formal source/cascade runs keep their original measurement denominator.
// Focused harness tests exercise these same private owners with virtual inputs.
if (expectedPerformanceCase === undefined) {
  registerMeasurementCleanupCases({ waitForSourceDerivation, measureIsolatedImportSample });
}

// Cold import, hot import and large-corpus convergence have independent
// fixture lifetimes. Keep every sample and every owner/resource bound; the
// canonical Source command still owns the complete set and its outer deadline.
for (const [label, warmups] of [
  ['cold', 0],
  ['hot', 3],
] as const) {
  it.runIf(expectedPerformanceCase === undefined || expectedPerformanceCase === 'source')(
    `meets the isolated 10 MiB HTTP import gates (${label})`,
    { timeout: 30 * 60_000 },
    async () => {
      executedPerformanceCases.add('source');
      reportSourcePerformanceBudgets();
      const metrics = await measureIsolatedImports(tenMiBParagraphCorpus(), warmups);
      const name = `10 MiB HTTP import (${label})`;
      expectLatency(name, metrics, SOURCE_PERFORMANCE_BUDGETS.import);
      expect.soft(metrics.maxHealthLatencyMs, `${name} health max`).toBeLessThanOrEqual(2_500);
      expect.soft(metrics.maxHealthResponseBytes, `${name} health response bytes`).toBeLessThanOrEqual(64 * 1024);
    },
  );
}

it.runIf(expectedPerformanceCase === undefined || expectedPerformanceCase === 'source')(
  'meets the 300k Source exact-quote, projection and canonical-read gates',
  { timeout: 30 * 60_000 },
  async () => {
    executedPerformanceCases.add('source');
    reportSourcePerformanceBudgets();
    const root = mkdtempSync(join(tmpdir(), 'sapilume-source-performance-'));
    roots.push(root);
    const corpusDataDir = join(root, 'corpus');
    let dataDir = corpusDataDir;
    mkdirSync(corpusDataDir);
    const corpus = await buildCanonicalSourceCorpus(corpusDataDir, 300_000);
    const { quote, repeatedQuote, quoteSource } = corpus;

    const exactIndexBase = join(root, 'exact-index-base');
    mkdirSync(exactIndexBase);
    copyFileSync(join(corpusDataDir, 'sapilume.db'), join(exactIndexBase, 'sapilume.db'));
    await convergeCanonicalSourceDerivation(exactIndexBase, 'sources');
    const exactIndexRuns: Awaited<ReturnType<typeof waitForSourceDerivation>>[] = [];
    for (let run = 1; run <= SOURCE_CONVERGENCE_SAMPLES; run += 1) {
      const runDataDir = join(root, `exact-index-run-${run}`);
      mkdirSync(runDataDir);
      copyFileSync(join(exactIndexBase, 'sapilume.db'), join(runDataDir, 'sapilume.db'));
      const core = await startIsolatedCore(runDataDir);
      const coreFailures: unknown[] = [];
      try {
        const metric = await waitForSourceDerivation(core, 'exact-quote', run);
        exactIndexRuns.push(metric);
        process.stdout.write(`300k exact-quote index run ${run}: ${JSON.stringify(metric)}\n`);
      } catch (error) {
        coreFailures.push(error);
        throw error;
      } finally {
        try {
          await core.close();
        } catch (cleanupError) {
          if (coreFailures.length > 0) {
            throw new AggregateError([...coreFailures, cleanupError], 'Source measurement and Core shutdown both failed');
          }
          throw cleanupError;
        }
      }
      rmSync(runDataDir, { recursive: true, force: true });
    }
    expectSourceConvergence('300k exact-quote index owner regression ceiling', exactIndexRuns, SOURCE_PERFORMANCE_BUDGETS.exactIndex);

    const sourceProjectionBase = join(root, 'source-projection-base');
    mkdirSync(sourceProjectionBase);
    copyFileSync(join(corpusDataDir, 'sapilume.db'), join(sourceProjectionBase, 'sapilume.db'));
    await convergeCanonicalSourceDerivation(sourceProjectionBase, 'exact-quote');
    const sourceProjectionRuns: Awaited<ReturnType<typeof waitForSourceDerivation>>[] = [];
    for (let run = 1; run <= SOURCE_CONVERGENCE_SAMPLES; run += 1) {
      const runDataDir = join(root, `source-projection-run-${run}`);
      mkdirSync(runDataDir);
      copyFileSync(join(sourceProjectionBase, 'sapilume.db'), join(runDataDir, 'sapilume.db'));
      const core = await startIsolatedCore(runDataDir);
      const coreFailures: unknown[] = [];
      try {
        const metric = await waitForSourceDerivation(core, 'sources', run);
        sourceProjectionRuns.push(metric);
        process.stdout.write(`300k Sources projection run ${run}: ${JSON.stringify(metric)}\n`);
      } catch (error) {
        coreFailures.push(error);
        throw error;
      } finally {
        try {
          await core.close();
        } catch (cleanupError) {
          if (coreFailures.length > 0) {
            throw new AggregateError([...coreFailures, cleanupError], 'Source measurement and Core shutdown both failed');
          }
          throw cleanupError;
        }
      }
      if (run === SOURCE_CONVERGENCE_SAMPLES) dataDir = runDataDir;
      else rmSync(runDataDir, { recursive: true, force: true });
    }
    expectSourceConvergence('300k Source owner-receipt to Sources CURRENT', sourceProjectionRuns, SOURCE_PERFORMANCE_BUDGETS.sources);

    const jointDataDir = join(root, 'joint-run');
    mkdirSync(jointDataDir);
    copyFileSync(join(corpusDataDir, 'sapilume.db'), join(jointDataDir, 'sapilume.db'));
    const jointCore = await startIsolatedCore(jointDataDir);
    const jointFailures: unknown[] = [];
    try {
      const joint = await waitForSourceDerivation(jointCore, 'joint', 1);
      expectSourceConvergence('300k Source exact-index and projection linkage', [joint], SOURCE_PERFORMANCE_BUDGETS.joint);
    } catch (error) {
      jointFailures.push(error);
      throw error;
    } finally {
      try {
        await jointCore.close();
      } catch (cleanupError) {
        if (jointFailures.length > 0) {
          throw new AggregateError([...jointFailures, cleanupError], 'Source measurement and Core shutdown both failed');
        }
        throw cleanupError;
      }
    }

    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    expect(new ReadModelStore(database).status('sources')).toMatchObject({
      readiness: 'CURRENT',
      backlogCount: 0,
      ownerWatermark: 300_000,
    });
    expect(database.get(`SELECT status, count(*) AS count FROM se_exact_quote_index_work GROUP BY status`)).toEqual({
      status: 'done',
      count: 300_000,
    });
    expect(new ReadModelStore(database).status('garden')).toMatchObject({
      readiness: 'CURRENT',
      backlogCount: 0,
      ownerWatermark: 0,
    });
    const garden = new GardenSummaryReadModel(database);
    expect(garden.read().allowedSources).toBe(300_000);
    const gardenSamples = Array.from({ length: 30 }, () => {
      const started = performance.now();
      garden.read();
      return performance.now() - started;
    });
    expect.soft(percentile(gardenSamples, 0.99), '300k Garden summary p99').toBeLessThanOrEqual(5);
    expect.soft(Math.max(...gardenSamples), '300k Garden summary max').toBeLessThanOrEqual(10);
    const gardenSummaryPlan = database
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${GARDEN_SUMMARY_SQL}`)
      .map((row) => row.detail)
      .join('\n');
    expect(gardenSummaryPlan).toContain('SEARCH garden USING INTEGER PRIMARY KEY (rowid=?)');
    expect(gardenSummaryPlan).toContain('SEARCH sources USING INDEX sqlite_autoindex_app_projection_watermarks_1 (projection_kind=?)');
    expect(canonicalSourceOwnerDigest(database), 'derived owners must not mutate canonical Source facts').toBe(corpus.ownerDigest);
    const mutationReadModels = new ReadModelStore(database);
    const mutationDataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, mutationReadModels));
    const mutationSourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, mutationReadModels), mutationDataLifecycle);
    const quoteDocumentId = database.get<{ document_id: number }>(
      'SELECT document_id FROM se_exact_quote_documents WHERE evidence_id = ?',
      quoteSource.evidenceId,
    )?.document_id;
    if (quoteDocumentId === undefined) throw new Error('quote fixture has no derived document');
    database.run('DELETE FROM se_exact_quote_index WHERE rowid = ?', quoteDocumentId);
    await expect(mutationSourceEvidence.resolveExactQuote({ quote })).resolves.toEqual({ outcome: 'NOT_FOUND' });
    database.run(
      'INSERT INTO se_exact_quote_index (rowid, content) VALUES (?, ?)',
      quoteDocumentId,
      `${quote} corpus; ${repeatedQuote}; separator; ${repeatedQuote}`,
    );
    await expect(mutationSourceEvidence.resolveExactQuote({ quote })).resolves.toMatchObject({ outcome: 'UNIQUE' });
    database.close();
    database = null;

    const quoteCore = await startIsolatedCore(dataDir);
    const quoteFailures: unknown[] = [];
    try {
      const short = await resolveExactQuoteThroughHttp(quoteCore, '短', -4);
      expect(short.body).toMatchObject({
        outcome: 'FINAL',
        finalResult: 'NEEDS_TARGET',
        detailCode: 'TARGET_QUOTE_TOO_SHORT',
      });
      const threeScalar = await resolveExactQuoteThroughHttp(quoteCore, 'ζet', -3);
      expect(threeScalar.body['outcome']).toBe('FINAL');
      const missing = await resolveExactQuoteThroughHttp(quoteCore, 'not present anywhere', -2);
      expect(missing.body).toMatchObject({ outcome: 'PROCESSING', finalResult: null });
      const ambiguous = await resolveExactQuoteThroughHttp(quoteCore, repeatedQuote, -1);
      expect(ambiguous.body).toMatchObject({
        outcome: 'FINAL',
        finalResult: 'NEEDS_TARGET',
        detailCode: 'TARGET_QUOTE_AMBIGUOUS',
      });

      const quoteMetrics = await measureConcurrentHttp(quoteCore, 3, 30, 32, async (ordinal) => {
        const resolved = await resolveExactQuoteThroughHttp(quoteCore, quote, ordinal);
        expect(resolved.body).toMatchObject({ outcome: 'FINAL', finalResult: 'MODEL_SETUP_REQUIRED' });
        return resolved.bytes;
      });
      expectLatency('300k Source exact quote (32 concurrent HTTP requests)', quoteMetrics, SOURCE_PERFORMANCE_BUDGETS.quote);
    } catch (error) {
      quoteFailures.push(error);
      throw error;
    } finally {
      try {
        await quoteCore.close();
      } catch (cleanupError) {
        if (quoteFailures.length > 0) {
          throw new AggregateError([...quoteFailures, cleanupError], 'Source measurement and Core shutdown both failed');
        }
        throw cleanupError;
      }
    }

    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    const quotePlan = database
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${EXACT_QUOTE_CANDIDATES_SQL}`, `"${quote}"`)
      .map(({ detail }) => detail)
      .join('\n');
    expect(quotePlan).toContain('SCAN search VIRTUAL TABLE INDEX');
    expect(quotePlan).not.toMatch(/SCAN (?:evidence|revision|source|content|work)\b/u);
    expect(quotePlan.match(/USE TEMP B-TREE/g)).toEqual(['USE TEMP B-TREE']);
    database.close();
    database = null;
  },
);

it.runIf(expectedPerformanceCase === undefined || expectedPerformanceCase === 'cascade')(
  'meets the high-fanout Source cascade preview and confirm gates',
  { timeout: 20 * 60_000 },
  async () => {
    executedPerformanceCases.add('cascade');
    reportSourcePerformanceBudgets();
    class RollbackMutation extends Error {}
    const root = mkdtempSync(join(tmpdir(), 'sapilume-source-cascade-performance-'));
    roots.push(root);

    const cascadeDataDir = join(root, 'cascade');
    mkdirSync(cascadeDataDir);
    const dataDir = cascadeDataDir;
    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const cascadeReadModels = new ReadModelStore(database);
    const cascadeDataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, cascadeReadModels));
    const cascadeSourceRepository = new SqliteSourceEvidenceRepository(database, cascadeReadModels);
    const cascadeSourceEvidence = new SourceEvidence(cascadeSourceRepository, cascadeDataLifecycle);
    const cognitionRepository = new SqliteCognitionRepository(database, cascadeReadModels);
    const cascadeSources: SourceFileImportCommit[] = [];
    for (let index = 0; index < 40; index += 1) {
      const bytes = Buffer.from(`cascade source ${index}`);
      cascadeSources.push(
        await commitFileFixture(cascadeSourceEvidence, {
          importRequestId: `cascade-source-import-${index}`,
          fileOriginId: `cascade-source-origin-${index}`,
          userId: 'user-1',
          mode: 'IMPORT_ONLY',
          displayName: `cascade-${index}.txt`,
          permissionGeneration: 1,
          originalBytes: bytes,
          target: null,
          receivedAtMs: 400_000 + index,
        }),
      );
    }
    cognitionRepository.insertTrigger({
      triggerId: 'perf-trigger',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: cascadeSources[0]!.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'perf-v1',
      priority: 1,
      createdAtMs: 1,
      requestIdFingerprint: null,
    });
    cognitionRepository.insertOperation({
      operationId: 'perf-operation',
      operationKind: 'INTERPRETATION',
      triggerId: 'perf-trigger',
      state: 'completed',
      inputDigest: 'perf',
      permissionSnapshot: null,
      interpretationRounds: 0,
      retryCount: 0,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: 1,
      updatedAtMs: 1,
      terminalAtMs: 1,
    });
    const seedCognitions = (sourceIndex: number, count: number, statement: (index: number) => string, additionalBasisSourceIndex: number | null = null) =>
      cognitionRepository.transact(() => {
        const source = cascadeSources[sourceIndex]!;
        const additionalBasis = additionalBasisSourceIndex === null ? null : cascadeSources[additionalBasisSourceIndex]!;
        for (let index = 0; index < count; index += 1) {
          cognitionRepository.insertCognitionWithFirstRevision({
            cognitionId: `fanout-cognition-${sourceIndex}-${index}`,
            revisionId: `fanout-revision-${sourceIndex}-${index}`,
            statement: statement(index),
            type: 'WorldClaim',
            applicability: {
              summary: 'performance',
              activities: [],
              objects: [],
              toolsTechnologies: [],
              environments: [],
              audiences: [],
            },
            allowedInfluence: ['RETRIEVAL'],
            temporalValidity: { kind: 'STANDING' },
            uncertainty: 0.1,
            assertion: 'AUTO_DERIVED',
            createdByOperationId: 'perf-operation',
            basisSpanRefs: [
              {
                sourceId: source.sourceId,
                sourceRevisionId: source.sourceRevisionId,
                evidenceSpanId: source.evidenceSpanId,
                ordinal: 0,
              },
              ...(additionalBasis === null
                ? []
                : [
                    {
                      sourceId: additionalBasis.sourceId,
                      sourceRevisionId: additionalBasis.sourceRevisionId,
                      evidenceSpanId: additionalBasis.evidenceSpanId,
                      ordinal: 1,
                    },
                  ]),
            ],
            createdAtMs: index + 2,
          });
        }
      });
    // The four preview corpora are immutable owner truth and can be sampled by
    // distinct request receipts without cloning their Cognitions. Confirm is a
    // mutation, so its three warmups and thirty samples keep distinct Sources.
    seedCognitions(0, 10_000, (index) => `exclusive fanout cognition ${index}`);
    seedCognitions(1, 10_000, (index) => `mixed fanout cognition ${index}`, 39);
    seedCognitions(3, 50_001, () => 'x');
    for (let sourceIndex = 4; sourceIndex < 37; sourceIndex += 1) {
      seedCognitions(sourceIndex, 10_000, (index) => `confirm fanout cognition ${index}`);
    }
    seedCognitions(37, 50_000, () => 'x');
    seedCognitions(38, 50_000, () => '界'.repeat(171));
    database.close();
    database = null;

    const cascadeCore = await startIsolatedCore(dataDir);
    const cascadeFailures: unknown[] = [];
    const previewSamples: CascadePreviewBody[] = [];
    const overCapSamples: Array<{ readonly elapsedMs: number; readonly bytes: number }> = [];
    try {
      const previewMetrics = await measureConcurrentHttp(cascadeCore, 3, 32, 1, async (ordinal) => {
        const sourceIndex = ordinal % 4;
        const source = cascadeSources[sourceIndex]!;
        if (sourceIndex === 3) {
          const rejected = await rejectedCascadePreviewThroughHttp(cascadeCore, source.sourceId, ordinal);
          overCapSamples.push(rejected);
          return rejected.bytes;
        }
        const preview = await cascadePreviewThroughHttp(cascadeCore, source.sourceId, ordinal);
        const expectedCount = sourceIndex === 0 ? 10_000 : 0;
        expect(preview.body.candidateCount).toBe(expectedCount);
        previewSamples.push(preview.body);
        const pageBytes = await cascadePreviewPageThroughHttp(cascadeCore, preview.body.previewId, expectedCount);
        return Math.max(preview.bytes, pageBytes);
      });
      expectLatency('four-corpus cascade preview (production HTTP)', previewMetrics, SOURCE_PERFORMANCE_BUDGETS.cascadePreview);
      expect(previewSamples).toHaveLength(27);
      expect(overCapSamples).toHaveLength(8);
      const candidateOverflowMaxMs = Math.max(...overCapSamples.map(({ elapsedMs }) => elapsedMs));

      const limitPreview = await cascadePreviewThroughHttp(cascadeCore, cascadeSources[37]!.sourceId, 50_000);
      expect(limitPreview.body.candidateCount).toBe(50_000);
      const previewPageBytes = await cascadePreviewPageThroughHttp(cascadeCore, limitPreview.body.previewId, 50_000);
      const bytesOverCap = await rejectedCascadePreviewThroughHttp(cascadeCore, cascadeSources[38]!.sourceId, 50_002);
      const rejectionMaxBytes = Math.max(...overCapSamples.map(({ bytes }) => bytes), bytesOverCap.bytes);
      const safetyMetrics = {
        candidateOverflowMaxMs,
        receiptOverflowMs: bytesOverCap.elapsedMs,
        previewPageBytes,
        rejectionMaxBytes,
      };
      process.stdout.write(`Source cascade safety metrics: ${JSON.stringify(safetyMetrics)}\n`);
      expect
        .soft(safetyMetrics.candidateOverflowMaxMs, '50,001 candidate fail-fast')
        .toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.candidateOverflowMaxMs);
      expect
        .soft(safetyMetrics.receiptOverflowMs, '32 MiB receipt fail-fast')
        .toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.receiptOverflowMaxMs);
      expect
        .soft(safetyMetrics.previewPageBytes, '50,000 candidate preview page bytes')
        .toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.previewPageMaxBytes);
      expect
        .soft(safetyMetrics.rejectionMaxBytes, 'cascade rejection response bytes')
        .toBeLessThanOrEqual(SOURCE_PERFORMANCE_BUDGETS.cascadeSafety.rejectionMaxBytes);

      const confirmMetrics = await measureConcurrentHttp(cascadeCore, 3, 30, 1, async (ordinal) => {
        const source = cascadeSources[ordinal + 4]!;
        const preview = await cascadePreviewThroughHttp(cascadeCore, source.sourceId, 60_000 + ordinal);
        const confirmedBytes = await confirmCascadeThroughHttp(cascadeCore, preview.body);
        return Math.max(preview.bytes, confirmedBytes);
      });
      // Confirm must synchronously commit 10k canonical successors, their
      // parents/evidence and the Source barrier. This gate prevents regression
      // beyond the audited atomic-write envelope without faking async success.
      expectLatency('10k cascade confirm (production HTTP)', confirmMetrics, SOURCE_PERFORMANCE_BUDGETS.cascadeConfirm);
    } catch (error) {
      cascadeFailures.push(error);
      throw error;
    } finally {
      try {
        await cascadeCore.close();
      } catch (cleanupError) {
        if (cascadeFailures.length > 0) {
          throw new AggregateError([...cascadeFailures, cleanupError], 'Source measurement and Core shutdown both failed');
        }
        throw cleanupError;
      }
    }

    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM dl_source_deletion_previews AS preview
       JOIN json_each(?) AS rejected ON CAST(rejected.value AS TEXT) = preview.source_id`,
        JSON.stringify([cascadeSources[3]!.sourceId, cascadeSources[38]!.sourceId]),
      )?.count,
    ).toBe(0);
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_cognitions WHERE lifecycle_state = 'WITHDRAWN'`)?.count).toBe(330_000);

    const plan = (sql: string, ...parameters: Array<string | number>) =>
      database!
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters)
        .map(({ detail }) => detail)
        .join('\n');
    const sourceListCases = [
      {
        sql: `SELECT source_id FROM app_source_library_rows
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: [81],
        index: 'app_source_library_rows_received',
      },
      {
        sql: `SELECT source_id FROM app_source_library_rows WHERE source_kind = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['FILE', 81],
        index: 'app_source_library_rows_kind',
      },
      {
        sql: `SELECT source_id FROM app_source_library_rows WHERE coverage_state = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['WAITING', 81],
        index: 'app_source_library_rows_coverage',
      },
      {
        sql: `SELECT source_id FROM app_source_library_rows WHERE folder_id = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['folder-1', 81],
        index: 'app_source_library_rows_folder',
      },
    ] as const;
    for (const query of sourceListCases) {
      const details = plan(query.sql, ...query.parameters);
      expect(details).toContain(query.index);
      expect(details).not.toContain('USE TEMP B-TREE');
    }
    const importPlan = plan(
      `SELECT file_origin_id FROM se_import_receipts
       WHERE source_id = ? ORDER BY created_at_ms, import_request_id LIMIT 1`,
      cascadeSources[0]!.sourceId,
    );
    expect(importPlan).toContain('se_import_receipts_source');
    expect(importPlan).not.toContain('USE TEMP B-TREE');
    const sourceSpanPlan = plan(
      `SELECT span.evidence_span_id
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence USING (evidence_id)
       JOIN se_source_revisions AS revision USING (source_revision_id)
       JOIN se_sources AS source USING (source_id)
       LEFT JOIN se_connector_turns AS turn
         ON turn.source_revision_id = revision.source_revision_id
       LEFT JOIN se_connector_inbox AS inbox USING (connector_turn_id)
       WHERE revision.source_id = ?
       ORDER BY revision.revision_seq, evidence.fragment_ordinal,
                span.start_utf8_byte, span.end_utf8_byte, span.evidence_span_id
       LIMIT ?`,
      cascadeSources[0]!.sourceId,
      101,
    );
    expect(sourceSpanPlan).toContain('se_connector_turns_revision');
    expect(sourceSpanPlan).not.toContain('AUTOMATIC');
    expect(sourceSpanPlan).not.toContain('USE TEMP B-TREE');
    const sourceOperationPlan = plan(
      `SELECT COUNT(*)
       FROM cg_triggers AS trigger
       JOIN se_source_revisions AS revision
         ON revision.source_revision_id = trigger.source_revision_id
       JOIN cg_operations AS operation ON operation.trigger_id = trigger.trigger_id
       WHERE revision.source_id = ?`,
      cascadeSources[0]!.sourceId,
    );
    expect(sourceOperationPlan).toContain('cg_triggers_source_revision');
    expect(sourceOperationPlan).toContain('cg_operations_trigger');
    expect(sourceOperationPlan).not.toContain('AUTOMATIC');
    expect(sourceOperationPlan).not.toContain('USE TEMP B-TREE');
    const quotePlan = plan(EXACT_QUOTE_CANDIDATES_SQL, '"cascade source 0"');
    expect(quotePlan).toContain('SCAN search VIRTUAL TABLE INDEX');
    expect(quotePlan).not.toMatch(/SCAN (?:evidence|revision|source|content|work)\b/u);
    // DISTINCT is the intentional bounded de-duplication of overlapping chunks;
    // the FTS virtual index remains the driving table and the result stops at 2.
    expect(quotePlan.match(/USE TEMP B-TREE/g)).toEqual(['USE TEMP B-TREE']);
    const quoteWorkPlan = plan(EXACT_QUOTE_CLAIM_DUE_SQL, 'claim-token', Date.now() + 60_000, Date.now(), 100);
    expect(quoteWorkPlan).toContain('se_exact_quote_index_work_due');
    expect(quoteWorkPlan).not.toContain('USE TEMP B-TREE');
    const quoteBatchPlan = plan(
      `${EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT}
       WHERE work.status = 'pending' AND work.due_at_ms <= ?
         AND work.next_utf8_byte_offset = 0 AND work.next_chunk_ordinal = 0
       ORDER BY work.due_at_ms, work.receipt_id LIMIT ?`,
      Date.now(),
      127,
    );
    expect(quoteBatchPlan).toContain('se_exact_quote_index_work_due');
    expect(quoteBatchPlan).not.toMatch(/SCAN work\b/u);
    expect(quoteBatchPlan).not.toContain('USE TEMP B-TREE');
    const quoteSettlePlan = plan(
      EXACT_QUOTE_SMALL_BATCH_SETTLE_SQL,
      JSON.stringify(['receipt-1', 'receipt-2']),
      Date.now(),
      'receipt-1',
      'claim-token',
      'receipt-1',
      Date.now(),
    );
    expect(quoteSettlePlan).toContain('sqlite_autoindex_se_exact_quote_index_work_1');
    expect(quoteSettlePlan).toContain('USING INTEGER PRIMARY KEY (rowid=?)');
    expect(quoteSettlePlan).not.toContain('se_exact_quote_index_work_due');
    expect(quoteSettlePlan).not.toMatch(/SCAN se_exact_quote_index_work\b/u);
    const cascadeCandidatePlan = plan(
      `${EXCLUSIVE_SOURCE_CTE}
       SELECT exclusive.cognition_id, exclusive.current_revision_id,
              revision.statement, revision.cognition_type, exclusive.basis_count
       FROM exclusive
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = exclusive.current_revision_id
       ORDER BY exclusive.cognition_id LIMIT 50001`,
      JSON.stringify([cascadeSources[0]!.sourceRevisionId]),
    );
    expect(cascadeCandidatePlan).toContain('cg_revision_evidence_source_basis');
    expect(cascadeCandidatePlan).not.toMatch(/SCAN (?:target_basis|cognition|other_basis|counted)\b/u);
    // GROUP BY de-duplicates/counts target BASIS links and ORDER BY freezes the
    // receipt order. Both stages are bounded by the exact 50,001 safety cap.
    expect(cascadeCandidatePlan.match(/USE TEMP B-TREE FOR (?:GROUP BY|ORDER BY)/g)).toEqual(['USE TEMP B-TREE FOR GROUP BY', 'USE TEMP B-TREE FOR ORDER BY']);
    const cascadeOverflowPlan = plan(EXCLUSIVE_SOURCE_CANDIDATE_PAGE_SQL, JSON.stringify([cascadeSources[3]!.sourceRevisionId]), '', 4_096);
    expect(cascadeOverflowPlan).toContain('cg_revision_evidence_source_basis');
    expect(cascadeOverflowPlan).not.toMatch(/SCAN (?:target_basis|cognition|other_basis)\b/u);
    expect(cascadeOverflowPlan.match(/USE TEMP B-TREE FOR (?:GROUP BY|ORDER BY)/g)).toEqual(['USE TEMP B-TREE FOR GROUP BY']);
    const previewMaintenancePlan = plan(
      `SELECT preview_id FROM dl_source_deletion_previews
       WHERE status = 'ACTIVE' AND expires_at_ms <= ?
       ORDER BY expires_at_ms, preview_id LIMIT ?`,
      Date.now(),
      100,
    );
    expect(previewMaintenancePlan).toContain('dl_source_deletion_previews_maintenance');
    expect(previewMaintenancePlan).not.toContain('USE TEMP B-TREE');
    const completedOperationsPlan = plan(
      `SELECT operation_id FROM dl_lifecycle_operations
       WHERE status = 'COMPLETED' AND completed_at_ms <= ?
       ORDER BY completed_at_ms, operation_id LIMIT ?`,
      Date.now(),
      100,
    );
    expect(completedOperationsPlan).toContain('dl_lifecycle_operations_completed');
    expect(completedOperationsPlan).not.toContain('USE TEMP B-TREE');
    expect(plan(`SELECT preview_id FROM dl_source_deletion_previews WHERE lifecycle_operation_id = ?`, 'operation-1')).toContain(
      'dl_source_deletion_previews_operation',
    );

    const planSql = `EXPLAIN QUERY PLAN SELECT cognitive_revision_id FROM cg_revision_evidence
      WHERE source_revision_id = ? AND link_role = 'BASIS'`;
    const baselinePlan = database
      .all<{ detail: string }>(planSql, cascadeSources[0]!.sourceRevisionId)
      .map(({ detail }) => detail)
      .join('\n');
    expect(baselinePlan).toContain('cg_revision_evidence_source_basis');
    try {
      database.transaction(() => {
        database!.exec('DROP INDEX cg_revision_evidence_source_basis');
        const mutated = database!
          .all<{ detail: string }>(planSql, cascadeSources[0]!.sourceRevisionId)
          .map(({ detail }) => detail)
          .join('\n');
        expect(mutated).not.toContain('cg_revision_evidence_source_basis');
        throw new RollbackMutation();
      });
    } catch (error) {
      if (!(error instanceof RollbackMutation)) throw error;
    }
    expect(
      database
        .all<{ detail: string }>(planSql, cascadeSources[0]!.sourceRevisionId)
        .map(({ detail }) => detail)
        .join('\n'),
    ).toContain('cg_revision_evidence_source_basis');
  },
);
