import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterAll, expect, it } from 'vitest';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { EXCLUSIVE_SOURCE_CTE } from '../src/adapters/sqlite/cognition-source-deletion-repository.js';
import { SqliteDataLifecycleRepository } from '../src/adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../src/adapters/sqlite/source-evidence-repository.js';
import {
  EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT,
  exactQuotePendingSettleSql,
} from '../src/adapters/sqlite/source-exact-quote-index-repository.js';
import { EXACT_QUOTE_CANDIDATES_SQL } from '../src/adapters/sqlite/source-evidence-sql.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { DataLifecycle } from '../src/modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../src/modules/source-evidence/source-evidence.js';
import type { SourceFileImportCommit } from '../src/modules/source-evidence/source-evidence-contract.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { commitFileFixture } from '../src/test-support/source-evidence-fixture.js';

const roots: string[] = [];
let database: SqliteDatabase | null = null;
const expectedPerformanceCase = (() => {
  const value = process.env['SAPILUME_SOURCE_PERFORMANCE_CASE'];
  if (value === undefined || value === 'source' || value === 'cascade') return value;
  throw new Error(`invalid SAPILUME_SOURCE_PERFORMANCE_CASE: ${value}`);
})();
const executedPerformanceCases = new Set<'source' | 'cascade'>();

afterAll(async () => {
  if (database?.isOpen) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (expectedPerformanceCase !== undefined &&
      (executedPerformanceCases.size !== 1 || !executedPerformanceCases.has(expectedPerformanceCase))) {
    throw new Error(
      `expected performance case ${expectedPerformanceCase}, executed ${
        [...executedPerformanceCases].join(', ') || 'none'
      }`,
    );
  }
});

const percentile = (values: readonly number[], fraction: number) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]!;
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

interface IsolatedCore {
  readonly child: ChildProcess;
  readonly origin: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly startedAtMs: number;
  readonly bindMs: number;
  startLagMeasurement(): Promise<void>;
  readLagP99Ms(): Promise<number>;
  close(): Promise<void>;
}

function childRequest<T>(
  child: ChildProcess,
  request: Record<string, unknown>,
  responseKind: string,
  read: (message: Record<string, unknown>) => T,
): Promise<T> {
  const requestId = randomUUID();
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`isolated Core ${responseKind} timed out`)), 5_000);
    const onMessage = (message: unknown) => {
      if (typeof message !== 'object' || message === null) return;
      const record = message as Record<string, unknown>;
      if (record['kind'] !== responseKind || record['requestId'] !== requestId) return;
      clearTimeout(timeout);
      child.off('message', onMessage);
      resolve(read(record));
    };
    child.on('message', onMessage);
    child.send({ ...request, requestId }, (error) => {
      if (error === null) return;
      clearTimeout(timeout);
      child.off('message', onMessage);
      reject(error);
    });
  });
}

async function startIsolatedCore(dataDir: string): Promise<IsolatedCore> {
  const port = await freePort();
  const startedAtMs = performance.now();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./source-core-process.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      SAPILUME_PERFORMANCE_DATA_DIR: dataDir,
      SAPILUME_PERFORMANCE_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const stderr: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  const ready = await new Promise<{ canonicalUrl: string; openUrl: string }>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('isolated Core startup timed out')), 15_000);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(
      `isolated Core exited during startup (${code}): ${Buffer.concat(stderr).toString('utf8')}`,
    )));
    child.on('message', (message: unknown) => {
      if (typeof message !== 'object' || message === null || !('kind' in message)) return;
      if ((message as { kind: unknown }).kind !== 'ready') return;
      if (!('canonicalUrl' in message) || typeof message.canonicalUrl !== 'string' ||
          !('openUrl' in message) || typeof message.openUrl !== 'string') return;
      clearTimeout(timeout);
      resolve({ canonicalUrl: message.canonicalUrl, openUrl: message.openUrl });
    });
  });
  const bindMs = performance.now() - startedAtMs;
  const origin = new URL(ready.canonicalUrl).origin;
  const ticket = new URLSearchParams(new URL(ready.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('isolated Core did not issue a bootstrap ticket');
  const bootstrap = await fetch(`${origin}/api/v1/session/bootstrap`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  if (!bootstrap.ok) throw new Error(`isolated Core bootstrap failed: ${bootstrap.status}`);
  const session = await bootstrap.json() as { sessionToken: string; csrfToken: string };
  return {
    child,
    origin,
    ...session,
    startedAtMs,
    bindMs,
    startLagMeasurement: () => childRequest(
      child,
      { kind: 'start-lag' },
      'lag-started',
      () => undefined,
    ),
    readLagP99Ms: () => childRequest(
      child,
      { kind: 'read-lag' },
      'lag-result',
      (message) => {
        const value = message['p99Ms'];
        if (typeof value !== 'number') throw new Error('isolated Core returned invalid lag');
        return value;
      },
    ),
    close: () => new Promise<void>((resolve, reject) => {
      if (child.exitCode !== null) return resolve();
      const timeout = setTimeout(() => reject(new Error('isolated Core shutdown timed out')), 15_000);
      child.once('error', reject);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        code === 0 ? resolve() : reject(new Error(
          `isolated Core shutdown failed (${code}): ${Buffer.concat(stderr).toString('utf8')}`,
        ));
      });
      child.send('close');
    }),
  };
}

async function residentBytes(pid: number): Promise<number> {
  const output = await new Promise<string>((resolve, reject) => {
    const ps = spawn('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    ps.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    ps.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    ps.once('error', reject);
    ps.once('exit', (code) => code === 0
      ? resolve(Buffer.concat(stdout).toString('utf8'))
      : reject(new Error(Buffer.concat(stderr).toString('utf8'))));
  });
  const kib = Number(output.trim());
  if (!Number.isFinite(kib)) throw new Error(`invalid Core RSS sample: ${output}`);
  return kib * 1024;
}

interface Metrics {
  samples: number[];
  rssDeltaBytes: number;
  lagP99Ms: number;
  maxResponseBytes: number;
}

async function measureConcurrentHttp(
  core: IsolatedCore,
  warmupGroups: number,
  sampleGroups: number,
  concurrency: number,
  operation: (ordinal: number) => Promise<number>,
): Promise<Metrics> {
  let ordinal = 0;
  const runGroup = async (record: boolean, samples: number[]): Promise<number> => {
    const measurements = await Promise.all(Array.from({ length: concurrency }, async () => {
      const current = ordinal;
      ordinal += 1;
      const started = performance.now();
      const responseBytes = await operation(current);
      const elapsedMs = performance.now() - started;
      if (record) samples.push(elapsedMs);
      return responseBytes;
    }));
    return Math.max(...measurements);
  };
  for (let index = 0; index < warmupGroups; index += 1) await runGroup(false, []);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const pid = core.child.pid;
  if (pid === undefined) throw new Error('isolated Core has no process id');
  const baselineRss = await residentBytes(pid);
  let peakRss = baselineRss;
  let sampling = true;
  const samplingLoop = (async () => {
    while (sampling) {
      peakRss = Math.max(peakRss, await residentBytes(pid));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  const samples: number[] = [];
  let maxResponseBytes = 0;
  await core.startLagMeasurement();
  try {
    for (let group = 0; group < sampleGroups; group += 1) {
      maxResponseBytes = Math.max(maxResponseBytes, await runGroup(true, samples));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    sampling = false;
    await samplingLoop;
  }
  return {
    samples,
    rssDeltaBytes: Math.max(0, peakRss - baselineRss),
    lagP99Ms: await core.readLagP99Ms(),
    maxResponseBytes,
  };
}

function expectLatency(
  label: string,
  metrics: Metrics,
  limits: { p95: number; p99: number; max: number; rss: number; lag: number; response: number },
): void {
  const result = {
    p50: percentile(metrics.samples, 0.5),
    p95: percentile(metrics.samples, 0.95),
    p99: percentile(metrics.samples, 0.99),
    max: Math.max(...metrics.samples),
    rssDeltaBytes: metrics.rssDeltaBytes,
    lagP99Ms: metrics.lagP99Ms,
    maxResponseBytes: metrics.maxResponseBytes,
  };
  console.info(`${label}: ${JSON.stringify(result)}`);
  expect(result.p95, `${label} p95`).toBeLessThanOrEqual(limits.p95);
  expect(result.p99, `${label} p99`).toBeLessThanOrEqual(limits.p99);
  expect(result.max, `${label} max`).toBeLessThanOrEqual(limits.max);
  expect(result.rssDeltaBytes, `${label} RSS delta`).toBeLessThanOrEqual(limits.rss);
  expect(result.lagP99Ms, `${label} event-loop lag p99`).toBeLessThanOrEqual(limits.lag);
  expect(result.maxResponseBytes, `${label} response bytes`).toBeLessThanOrEqual(limits.response);
}

function reportLatency(label: string, metrics: Metrics): void {
  console.info(`${label}: ${JSON.stringify({
    p50: percentile(metrics.samples, 0.5),
    p95: percentile(metrics.samples, 0.95),
    p99: percentile(metrics.samples, 0.99),
    max: Math.max(...metrics.samples),
    rssDeltaBytes: metrics.rssDeltaBytes,
    lagP99Ms: metrics.lagP99Ms,
    maxResponseBytes: metrics.maxResponseBytes,
  })}`);
}

function tenMiBParagraphCorpus(): Buffer {
  const target = 10 * 1024 * 1024;
  const paragraphs = Array.from({ length: 5_120 }, (_, index) =>
    `${index.toString().padStart(4, '0')} 中文🙂 ${'x'.repeat(2_020)}`);
  const prefix = Buffer.from(`${paragraphs.join('\r\n\r\n')}\r\n\r\n`, 'utf8');
  if (prefix.byteLength >= target) throw new Error('performance fixture exceeds the 10 MiB boundary');
  return Buffer.concat([prefix, Buffer.alloc(target - prefix.byteLength, 0x79)]);
}

async function importFile(
  core: IsolatedCore,
  payload: Buffer,
  importRequestId: string,
): Promise<{ bytes: Buffer; body: { sourceId: string; sourceRevisionId: string } }> {
  const form = new FormData();
  form.append('importRequestId', importRequestId);
  form.append('mode', 'IMPORT_ONLY');
  form.append('file', new File([payload], `${importRequestId}.txt`, { type: 'text/plain' }));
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
  readonly readiness: 'CURRENT' | 'UPDATING' | 'FAILED';
}> {
  const response = await fetch(`${core.origin}/api/v1/sources?limit=1`, {
    headers: {
      origin: core.origin,
      'x-sapilume-web-session': core.sessionToken,
    },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  const body = JSON.parse(bytes.toString('utf8')) as { exactQuoteReadiness?: unknown };
  if (!['CURRENT', 'UPDATING', 'FAILED'].includes(String(body.exactQuoteReadiness))) {
    throw new Error('Source readiness response is invalid');
  }
  return {
    bytes: bytes.byteLength,
    readiness: body.exactQuoteReadiness as 'CURRENT' | 'UPDATING' | 'FAILED',
  };
}

async function waitForExactQuoteConvergence(core: IsolatedCore, run: number): Promise<{
  readonly elapsedMs: number;
  readonly rssDeltaBytes: number;
  readonly lagP99Ms: number;
  readonly maxResponseBytes: number;
}> {
  const pid = core.child.pid;
  if (pid === undefined) throw new Error('isolated Core has no process id');
  expect(core.bindMs, '300k Source Core HTTP bind').toBeLessThanOrEqual(1_000);
  const baselineRss = await residentBytes(pid);
  let peakRss = baselineRss;
  let maxResponseBytes = 0;
  await core.startLagMeasurement();
  for (;;) {
    const [readiness, rss] = await Promise.all([
      sourceReadinessThroughHttp(core),
      residentBytes(pid),
    ]);
    peakRss = Math.max(peakRss, rss);
    maxResponseBytes = Math.max(maxResponseBytes, readiness.bytes);
    if (readiness.readiness === 'FAILED') throw new Error('exact quote index convergence failed');
    if (readiness.readiness === 'CURRENT') break;
    if (performance.now() - core.startedAtMs > 60_000) {
      throw new Error(`exact quote index convergence run ${run} exceeded 60 seconds`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return {
    elapsedMs: performance.now() - core.startedAtMs,
    rssDeltaBytes: Math.max(0, peakRss - baselineRss),
    lagP99Ms: await core.readLagP99Ms(),
    maxResponseBytes,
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
  const response = await fetch(
    `${core.origin}/api/v1/sources/${encodeURIComponent(sourceId)}/deletion-previews`,
    {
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
    },
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  return { bytes: bytes.byteLength, body: JSON.parse(bytes.toString('utf8')) as CascadePreviewBody };
}

async function cascadePreviewPageThroughHttp(
  core: IsolatedCore,
  previewId: string,
  candidateCount: number,
): Promise<number> {
  const response = await fetch(
    `${core.origin}/api/v1/source-deletion-previews/${encodeURIComponent(previewId)}/items?afterOrdinal=-1&limit=100`,
    {
      headers: {
        origin: core.origin,
        'x-sapilume-web-session': core.sessionToken,
      },
    },
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status, bytes.toString('utf8')).toBe(200);
  const body = JSON.parse(bytes.toString('utf8')) as { items?: unknown[]; nextOrdinal?: unknown };
  expect(body.items).toHaveLength(Math.min(candidateCount, 100));
  expect(body.nextOrdinal === null ? null : typeof body.nextOrdinal)
    .toBe(candidateCount > 100 ? 'number' : null);
  return bytes.byteLength;
}

async function confirmCascadeThroughHttp(
  core: IsolatedCore,
  preview: CascadePreviewBody,
): Promise<number> {
  const response = await fetch(
    `${core.origin}/api/v1/sources/${encodeURIComponent(preview.sourceId)}`,
    {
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
    },
  );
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
  const response = await fetch(
    `${core.origin}/api/v1/sources/${encodeURIComponent(sourceId)}/deletion-previews`,
    {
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
    },
  );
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
  ordinal: number,
  warmups: number,
): Promise<{ elapsedMs: number; rssDeltaBytes: number; lagMs: number; responseBytes: number }> {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-source-import-sample-'));
  const dataDir = join(root, 'data');
  const core = await startIsolatedCore(dataDir);
  try {
    for (let index = 0; index < warmups; index += 1) {
      await importFile(core, payload, `sample-${ordinal}-warmup-${index}`);
    }
    // The timed request starts only after boot and warmup-derived maintenance
    // have quiesced; cold means an untouched import path, not unfinished boot.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const pid = core.child.pid;
    if (pid === undefined) throw new Error('isolated Core has no process id');
    const baselineRss = await residentBytes(pid);
    let peakRss = baselineRss;
    const healthLatencies: number[] = [];
    await core.startLagMeasurement();
    let sampling = true;
    const samplingLoop = (async () => {
      while (sampling) {
        const started = performance.now();
        const [health, rss] = await Promise.all([
          fetch(`${core.origin}/health/live`),
          residentBytes(pid),
        ]);
        const bytes = Buffer.from(await health.arrayBuffer());
        expect(health.status).toBe(200);
        expect(bytes.byteLength).toBeLessThanOrEqual(64 * 1024);
        healthLatencies.push(performance.now() - started);
        peakRss = Math.max(peakRss, rss);
        const remaining = 50 - (performance.now() - started);
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const started = performance.now();
    const imported = await importFile(core, payload, `sample-${ordinal}-timed`);
    const elapsedMs = performance.now() - started;
    sampling = false;
    await samplingLoop;
    const lagMs = await core.readLagP99Ms();
    expect(Math.max(...healthLatencies)).toBeLessThanOrEqual(2_500);
    await core.close();
    verifyImportedSpans(dataDir, imported.body.sourceRevisionId, payload);
    return {
      elapsedMs,
      rssDeltaBytes: Math.max(0, peakRss - baselineRss),
      lagMs,
      responseBytes: imported.bytes.byteLength,
    };
  } finally {
    if (core.child.exitCode === null) await core.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function measureIsolatedImports(payload: Buffer, warmups: number): Promise<Metrics> {
  const measured = [];
  for (let index = 0; index < 30; index += 1) {
    measured.push(await measureIsolatedImportSample(payload, index, warmups));
  }
  return {
    samples: measured.map(({ elapsedMs }) => elapsedMs),
    rssDeltaBytes: Math.max(...measured.map(({ rssDeltaBytes }) => rssDeltaBytes)),
    lagP99Ms: percentile(measured.map(({ lagMs }) => lagMs), 0.99),
    maxResponseBytes: Math.max(...measured.map(({ responseBytes }) => responseBytes), 0),
  };
}

it.runIf(expectedPerformanceCase === undefined || expectedPerformanceCase === 'source')(
  'meets the global Source import and 300k exact-quote gates',
  { timeout: 30 * 60_000 },
  async () => {
    executedPerformanceCases.add('source');
    const payload = tenMiBParagraphCorpus();
    const coldImportMetrics = await measureIsolatedImports(payload, 0);
    expectLatency('10 MiB HTTP import (cold)', coldImportMetrics, {
      p95: 1_500, p99: 2_000, max: 2_500,
      rss: 192 * 1024 * 1024, lag: 75, response: 64 * 1024,
    });
    const hotImportMetrics = await measureIsolatedImports(payload, 3);
    expectLatency('10 MiB HTTP import (hot)', hotImportMetrics, {
      p95: 1_500, p99: 2_000, max: 2_500,
      rss: 192 * 1024 * 1024, lag: 75, response: 64 * 1024,
    });

    const root = mkdtempSync(join(tmpdir(), 'sapilume-source-performance-'));
    roots.push(root);
    const corpusDataDir = join(root, 'corpus');
    let dataDir = corpusDataDir;
    mkdirSync(corpusDataDir);
    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const readModels = new ReadModelStore(database);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database));
    const sourceRepository = new SqliteSourceEvidenceRepository(database, readModels);
    const sourceEvidence = new SourceEvidence(sourceRepository, dataLifecycle);
    const existingSources = database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')!.count;
    const quote = 'unique exact quote ζeta';
    const repeatedQuote = 'repeated exact quote λambda';
    const quoteSourceHolder: {
      value: SourceFileImportCommit | null;
    } = { value: null };
    for (let batchStart = existingSources; batchStart < 300_000; batchStart += 1_000) {
      const prepared = await Promise.all(Array.from(
        { length: Math.min(1_000, 300_000 - batchStart) },
        (_, offset) => {
          const index = batchStart + offset;
          const bytes = Buffer.from(index === existingSources
            ? `${quote} corpus; ${repeatedQuote}; separator; ${repeatedQuote}`
            : `corpus item ${index}`);
          const sha = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
          return sourceEvidence.prepareFileIngestion({
            importRequestId: `corpus-import-${index}`,
            fileOriginId: `corpus-origin-${index}`,
            userId: 'user-1',
            mode: 'IMPORT_ONLY',
            displayName: `corpus-${index}.txt`,
            permissionGeneration: 1,
            originalSha256: sha,
            canonicalSha256: sha,
            canonicalBytes: bytes,
            target: null,
            receivedAtMs: index + 100,
          });
        },
      ));
      sourceEvidence.transact(() => {
        for (let offset = 0; offset < prepared.length; offset += 1) {
          const committed = sourceEvidence.commitPreparedFile(prepared[offset]!);
          if (batchStart + offset === existingSources) quoteSourceHolder.value = committed;
        }
      });
    }
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')?.count).toBe(300_000);
    const quoteSource = quoteSourceHolder.value;
    if (quoteSource === null) throw new Error('quote fixture was not created');
    database.close();
    database = null;

    const convergenceRuns: Awaited<ReturnType<typeof waitForExactQuoteConvergence>>[] = [];
    for (let run = 0; run < 5; run += 1) {
      const runDataDir = join(root, `convergence-${run + 1}`);
      mkdirSync(runDataDir);
      copyFileSync(join(corpusDataDir, 'sapilume.db'), join(runDataDir, 'sapilume.db'));
      const convergenceCore = await startIsolatedCore(runDataDir);
      try {
        const metrics = await waitForExactQuoteConvergence(convergenceCore, run + 1);
        convergenceRuns.push(metrics);
        process.stdout.write(`exact quote convergence run ${run + 1}: ${JSON.stringify(metrics)}\n`);
      } finally {
        await convergenceCore.close();
      }
      dataDir = runDataDir;
    }
    expectLatency('300k Source exact quote owner-receipt convergence', {
      samples: convergenceRuns.map((run) => run.elapsedMs),
      rssDeltaBytes: Math.max(...convergenceRuns.map((run) => run.rssDeltaBytes)),
      lagP99Ms: Math.max(...convergenceRuns.map((run) => run.lagP99Ms)),
      maxResponseBytes: Math.max(...convergenceRuns.map((run) => run.maxResponseBytes)),
    }, {
      p95: 45_000, p99: 60_000, max: 60_000,
      rss: 512 * 1024 * 1024, lag: 50, response: 64 * 1024,
    });

    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    const mutationReadModels = new ReadModelStore(database);
    const mutationDataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database));
    const mutationSourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(database, mutationReadModels),
      mutationDataLifecycle,
    );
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
    try {
      const short = await resolveExactQuoteThroughHttp(quoteCore, '短', -4);
      expect(short.body).toMatchObject({ outcome: 'FINAL', finalResult: 'NEEDS_TARGET', detailCode: 'TARGET_QUOTE_TOO_SHORT' });
      const threeScalar = await resolveExactQuoteThroughHttp(quoteCore, 'ζet', -3);
      expect(threeScalar.body['outcome']).toBe('FINAL');
      const missing = await resolveExactQuoteThroughHttp(quoteCore, 'not present anywhere', -2);
      expect(missing.body).toMatchObject({ outcome: 'PROCESSING', finalResult: null });
      const ambiguous = await resolveExactQuoteThroughHttp(quoteCore, repeatedQuote, -1);
      expect(ambiguous.body).toMatchObject({ outcome: 'FINAL', finalResult: 'NEEDS_TARGET', detailCode: 'TARGET_QUOTE_AMBIGUOUS' });

      const quoteMetrics = await measureConcurrentHttp(
        quoteCore,
        3,
        30,
        32,
        async (ordinal) => {
          const resolved = await resolveExactQuoteThroughHttp(quoteCore, quote, ordinal);
          expect(resolved.body).toMatchObject({ outcome: 'FINAL', finalResult: 'MODEL_SETUP_REQUIRED' });
          return resolved.bytes;
        },
      );
      expectLatency('300k Source exact quote (32 concurrent HTTP requests)', quoteMetrics, {
        p95: 100, p99: 200, max: 350,
        rss: 64 * 1024 * 1024, lag: 25, response: 16 * 1024,
      });
    } finally {
      await quoteCore.close();
    }

    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    const quotePlan = database.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${EXACT_QUOTE_CANDIDATES_SQL}`,
      `"${quote}"`,
    ).map(({ detail }) => detail).join('\n');
    expect(quotePlan).toContain('SCAN search VIRTUAL TABLE INDEX');
    expect(quotePlan).not.toMatch(/SCAN (?:evidence|revision|source|content|work)\b/u);
    expect(quotePlan.match(/USE TEMP B-TREE/g)).toEqual(['USE TEMP B-TREE']);
    database.close();
    database = null;
});

it.runIf(expectedPerformanceCase === undefined || expectedPerformanceCase === 'cascade')(
  'meets the high-fanout Source cascade preview and confirm gates',
  { timeout: 20 * 60_000 },
  async () => {
    executedPerformanceCases.add('cascade');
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
    const cascadeDataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database));
    const cascadeSourceRepository = new SqliteSourceEvidenceRepository(database, cascadeReadModels);
    const cascadeSourceEvidence = new SourceEvidence(cascadeSourceRepository, cascadeDataLifecycle);
    const cognitionRepository = new SqliteCognitionRepository(database, cascadeReadModels);
    const cascadeSources: SourceFileImportCommit[] = [];
    for (let index = 0; index < 40; index += 1) {
      const bytes = Buffer.from(`cascade source ${index}`);
      const sha = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      cascadeSources.push(await commitFileFixture(cascadeSourceEvidence, {
        importRequestId: `cascade-source-import-${index}`,
        fileOriginId: `cascade-source-origin-${index}`,
        userId: 'user-1',
        mode: 'IMPORT_ONLY',
        displayName: `cascade-${index}.txt`,
        permissionGeneration: 1,
        originalSha256: sha,
        canonicalSha256: sha,
        canonicalBytes: bytes,
        target: null,
        receivedAtMs: 400_000 + index,
      }));
    }
    cognitionRepository.insertTrigger({
      triggerId: 'perf-trigger', kind: 'EXPLICIT_COMMAND', sourceRevisionId: cascadeSources[0]!.sourceRevisionId,
      observedDeletionGeneration: 0, processorVersion: 'perf-v1', priority: 1, createdAtMs: 1,
      requestIdFingerprint: null,
    });
    cognitionRepository.insertOperation({
      operationId: 'perf-operation', triggerId: 'perf-trigger', state: 'completed', inputDigest: 'perf',
      permissionSnapshot: null, interpretationRounds: 0, retryCount: 0, nextRunAtMs: null,
      waitingDeadlineMs: null, lastErrorCode: null, claimToken: null, claimedAtMs: null,
      leaseUntilMs: null, resultRevisionId: null, failureCode: null, createdAtMs: 1,
      updatedAtMs: 1, terminalAtMs: 1,
    });
    const seedCognitions = (
      sourceIndex: number,
      count: number,
      statement: (index: number) => string,
      additionalBasisSourceIndex: number | null = null,
    ) => cognitionRepository.transact(() => {
      const source = cascadeSources[sourceIndex]!;
      const additionalBasis = additionalBasisSourceIndex === null
        ? null
        : cascadeSources[additionalBasisSourceIndex]!;
      for (let index = 0; index < count; index += 1) {
        cognitionRepository.insertCognitionWithFirstRevision({
          cognitionId: `fanout-cognition-${sourceIndex}-${index}`,
          revisionId: `fanout-revision-${sourceIndex}-${index}`,
          statement: statement(index),
          type: 'WorldClaim',
          applicability: { summary: 'performance', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] },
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
            ...(additionalBasis === null ? [] : [{
              sourceId: additionalBasis.sourceId,
              sourceRevisionId: additionalBasis.sourceRevisionId,
              evidenceSpanId: additionalBasis.evidenceSpanId,
              ordinal: 1,
            }]),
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
        const pageBytes = await cascadePreviewPageThroughHttp(
          cascadeCore,
          preview.body.previewId,
          expectedCount,
        );
        return Math.max(preview.bytes, pageBytes);
      });
      expectLatency('four-corpus cascade preview (production HTTP)', previewMetrics, {
        p95: 1_500, p99: 2_500, max: 3_000,
        rss: 256 * 1024 * 1024, lag: 75, response: 256 * 1024,
      });
      expect(previewSamples).toHaveLength(27);
      expect(overCapSamples).toHaveLength(8);
      expect(Math.max(...overCapSamples.map(({ elapsedMs }) => elapsedMs)), '50,001 candidate fail-fast')
        .toBeLessThanOrEqual(500);

      const limitPreview = await cascadePreviewThroughHttp(cascadeCore, cascadeSources[37]!.sourceId, 50_000);
      expect(limitPreview.body.candidateCount).toBe(50_000);
      expect(await cascadePreviewPageThroughHttp(cascadeCore, limitPreview.body.previewId, 50_000))
        .toBeLessThanOrEqual(256 * 1024);
      const bytesOverCap = await rejectedCascadePreviewThroughHttp(cascadeCore, cascadeSources[38]!.sourceId, 50_002);
      expect(bytesOverCap.elapsedMs, '32 MiB receipt fail-fast').toBeLessThanOrEqual(500);
      expect(Math.max(...overCapSamples.map(({ bytes }) => bytes), bytesOverCap.bytes))
        .toBeLessThanOrEqual(64 * 1024);

      const confirmMetrics = await measureConcurrentHttp(cascadeCore, 3, 30, 1, async (ordinal) => {
        const source = cascadeSources[ordinal + 4]!;
        const preview = await cascadePreviewThroughHttp(cascadeCore, source.sourceId, 60_000 + ordinal);
        const confirmedBytes = await confirmCascadeThroughHttp(cascadeCore, preview.body);
        return Math.max(preview.bytes, confirmedBytes);
      });
      // G2 freezes latency/resource gates for preview→durable snapshot. Confirm
      // has 30 independent real samples plus the canonical-state assertions below.
      reportLatency('10k cascade confirm observation (production HTTP)', confirmMetrics);
    } finally {
      await cascadeCore.close();
    }

    database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM dl_source_deletion_previews AS preview
       JOIN json_each(?) AS rejected ON CAST(rejected.value AS TEXT) = preview.source_id`,
      JSON.stringify([
        cascadeSources[3]!.sourceId,
        cascadeSources[38]!.sourceId,
      ]),
    )?.count).toBe(0);
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_cognitions WHERE lifecycle_state = 'WITHDRAWN'`,
    )?.count).toBe(330_000);

    const plan = (sql: string, ...parameters: Array<string | number>) => database!
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters)
      .map(({ detail }) => detail).join('\n');
    const sourceListCases = [
      {
        sql: `SELECT source_id FROM app_source_library_rows
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: [81], index: 'app_source_library_rows_received',
      },
      {
        sql: `SELECT source_id FROM app_source_library_rows WHERE source_kind = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['FILE', 81], index: 'app_source_library_rows_kind',
      },
      {
        sql: `SELECT source_id FROM app_source_library_rows WHERE coverage_state = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['WAITING', 81], index: 'app_source_library_rows_coverage',
      },
      {
        sql: `SELECT source_id FROM app_source_library_rows WHERE folder_id = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['folder-1', 81], index: 'app_source_library_rows_folder',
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
    const quoteWorkPlan = plan(
      `SELECT receipt_id FROM se_exact_quote_index_work
       WHERE status = 'pending' AND due_at_ms <= ?
       ORDER BY due_at_ms, receipt_id LIMIT ?`,
      Date.now(),
      100,
    );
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
      exactQuotePendingSettleSql(2),
      'receipt-1', 'receipt-2',
      'receipt-1', 10, 'receipt-2', 20,
      Date.now(), Date.now(),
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
    expect(cascadeCandidatePlan.match(/USE TEMP B-TREE FOR (?:GROUP BY|ORDER BY)/g)).toEqual([
      'USE TEMP B-TREE FOR GROUP BY',
      'USE TEMP B-TREE FOR ORDER BY',
    ]);
    const cascadeOverflowPlan = plan(
      `${EXCLUSIVE_SOURCE_CTE}
       SELECT COUNT(*) FROM (SELECT cognition_id FROM exclusive LIMIT 50001)`,
      JSON.stringify([cascadeSources[3]!.sourceRevisionId]),
    );
    expect(cascadeOverflowPlan).toContain('cg_revision_evidence_source_basis');
    expect(cascadeOverflowPlan).not.toMatch(/SCAN (?:target_basis|cognition|other_basis|counted)\b/u);
    expect(cascadeOverflowPlan.match(/USE TEMP B-TREE FOR (?:GROUP BY|ORDER BY)/g)).toEqual([
      'USE TEMP B-TREE FOR GROUP BY',
    ]);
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
    expect(plan(
      `SELECT preview_id FROM dl_source_deletion_previews WHERE lifecycle_operation_id = ?`,
      'operation-1',
    )).toContain('dl_source_deletion_previews_operation');

    const planSql = `EXPLAIN QUERY PLAN SELECT cognitive_revision_id FROM cg_revision_evidence
      WHERE source_revision_id = ? AND link_role = 'BASIS'`;
    const baselinePlan = database.all<{ detail: string }>(planSql, cascadeSources[0]!.sourceRevisionId)
      .map(({ detail }) => detail).join('\n');
    expect(baselinePlan).toContain('cg_revision_evidence_source_basis');
    try {
      database.transaction(() => {
        database!.exec('DROP INDEX cg_revision_evidence_source_basis');
        const mutated = database!.all<{ detail: string }>(planSql, cascadeSources[0]!.sourceRevisionId)
          .map(({ detail }) => detail).join('\n');
        expect(mutated).not.toContain('cg_revision_evidence_source_basis');
        throw new RollbackMutation();
      });
    } catch (error) {
      if (!(error instanceof RollbackMutation)) throw error;
    }
    expect(database.all<{ detail: string }>(planSql, cascadeSources[0]!.sourceRevisionId)
      .map(({ detail }) => detail).join('\n')).toContain('cg_revision_evidence_source_basis');
});
