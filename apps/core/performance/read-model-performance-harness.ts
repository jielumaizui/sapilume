import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

export const percentile = (values: readonly number[], fraction: number): number => {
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

export interface IsolatedCore {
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

export async function startIsolatedCore(dataDir: string): Promise<IsolatedCore> {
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
      if (!('canonicalUrl' in message) || typeof message.canonicalUrl !== 'string'
          || !('openUrl' in message) || typeof message.openUrl !== 'string') return;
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
    startLagMeasurement: () => childRequest(child, { kind: 'start-lag' }, 'lag-started', () => undefined),
    readLagP99Ms: () => childRequest(child, { kind: 'read-lag' }, 'lag-result', (message) => {
      const value = message['p99Ms'];
      if (typeof value !== 'number') throw new Error('isolated Core returned invalid lag');
      return value;
    }),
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

export async function residentBytes(pid: number): Promise<number> {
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

export interface Metrics {
  samples: number[];
  rssDeltaBytes: number;
  lagP99Ms: number;
  maxResponseBytes: number;
}

export async function measureConcurrentHttp(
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

export function expectLatency(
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

export function reportLatency(label: string, metrics: Metrics): void {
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
