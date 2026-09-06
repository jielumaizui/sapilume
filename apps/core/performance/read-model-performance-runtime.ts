import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createConnection, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { residentBytes } from './process-memory.js';

export { residentBytes } from './process-memory.js';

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

function waitForLoopbackBind(port: number, startedAtMs: number, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    let retry: NodeJS.Timeout | undefined;
    let socket: ReturnType<typeof createConnection> | undefined;
    let settled = false;
    const timeout = setTimeout(() => finish(new Error('isolated Core HTTP bind timed out')), 15_000);
    const aborted = () => finish(new Error('isolated Core HTTP bind probe aborted'));
    const finish = (error?: Error, elapsedMs?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (retry !== undefined) clearTimeout(retry);
      socket?.destroy();
      socket = undefined;
      signal.removeEventListener('abort', aborted);
      if (error !== undefined) reject(error);
      else resolve(elapsedMs!);
    };
    const probe = () => {
      if (settled) return;
      if (signal.aborted) {
        aborted();
        return;
      }
      socket = createConnection({ host: '127.0.0.1', port });
      const activeSocket = socket;
      activeSocket.once('connect', () => {
        const elapsedMs = performance.now() - startedAtMs;
        finish(undefined, elapsedMs);
      });
      activeSocket.once('error', () => {
        activeSocket.destroy();
        if (socket === activeSocket) socket = undefined;
        if (!settled) retry = setTimeout(probe, 5);
      });
    };
    signal.addEventListener('abort', aborted, { once: true });
    probe();
  });
}

export interface IsolatedCore {
  readonly child: ChildProcess;
  readonly dataDir: string;
  readonly origin: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly startedAtMs: number;
  readonly bindMs: number;
  startLagMeasurement(): Promise<void>;
  readLagP99Ms(): Promise<number>;
  readResidentBytes(): Promise<number>;
  close(): Promise<void>;
}

function bootstrapSession(port: number, canonicalHost: string, origin: string, ticket: string): Promise<{ sessionToken: string; csrfToken: string }> {
  const payload = Buffer.from(JSON.stringify({ ticket }), 'utf8');
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/v1/session/bootstrap',
        method: 'POST',
        headers: {
          host: canonicalHost,
          origin,
          'content-type': 'application/json',
          'content-length': payload.byteLength,
        },
        timeout: 5_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > 64 * 1024) {
            response.destroy(new Error('isolated Core bootstrap response exceeded 64 KiB'));
            return;
          }
          chunks.push(chunk);
        });
        response.once('error', reject);
        response.once('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (response.statusCode !== 200) {
            reject(new Error(`isolated Core bootstrap failed: ${response.statusCode} ${body.slice(0, 256)}`));
            return;
          }
          try {
            const session = JSON.parse(body) as Record<string, unknown>;
            if (typeof session['sessionToken'] !== 'string' || typeof session['csrfToken'] !== 'string') {
              throw new Error('isolated Core bootstrap returned an invalid session');
            }
            resolve({ sessionToken: session['sessionToken'], csrfToken: session['csrfToken'] });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.once('timeout', () => request.destroy(new Error('isolated Core bootstrap timed out')));
    request.once('error', reject);
    request.end(payload);
  });
}

async function terminateFailedStartup(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 1_000);
    force.unref();
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function closeIsolatedChild(child: ChildProcess, stderr: readonly Buffer[]): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(force);
      code === 0 ? resolve() : reject(new Error(`isolated Core shutdown failed (${code}): ${Buffer.concat(stderr).toString('utf8')}`));
    });
    child.send('close', (error) => {
      if (error !== null) child.kill('SIGTERM');
    });
  });
}

function childRequest<T>(
  child: ChildProcess,
  request: Record<string, unknown>,
  responseKind: string,
  read: (message: Record<string, unknown>) => T,
): Promise<T> {
  const requestId = randomUUID();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timeout: NodeJS.Timeout;
    const exited = () => finish(new Error(`isolated Core exited before ${responseKind}`));
    const finish = (error?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('exit', exited);
      if (error !== undefined) reject(error);
      else resolve(value!);
    };
    const onMessage = (message: unknown) => {
      if (typeof message !== 'object' || message === null) return;
      const record = message as Record<string, unknown>;
      if (record['kind'] !== responseKind || record['requestId'] !== requestId) return;
      try {
        finish(undefined, read(record));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };
    timeout = setTimeout(() => finish(new Error(`isolated Core ${responseKind} timed out`)), 5_000);
    child.on('message', onMessage);
    child.once('exit', exited);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish(new Error(`isolated Core exited before ${responseKind}`));
      return;
    }
    child.send({ ...request, requestId }, (error) => {
      if (error !== null) finish(error);
    });
  });
}

async function finishIsolatedCoreStartup(
  child: ChildProcess,
  stderr: readonly Buffer[],
  dataDir: string,
  port: number,
  startedAtMs: number,
  bindMs: Promise<number>,
): Promise<IsolatedCore> {
  const ready = await new Promise<{ canonicalUrl: string; openUrl: string }>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      child.off('error', fail);
      child.off('exit', exited);
      child.off('message', receive);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const exited = (code: number | null) => fail(new Error(`isolated Core exited during startup (${code}): ${Buffer.concat(stderr).toString('utf8')}`));
    const receive = (message: unknown) => {
      if (typeof message !== 'object' || message === null || !('kind' in message)) return;
      if ((message as { kind: unknown }).kind !== 'ready') return;
      if (!('canonicalUrl' in message) || typeof message.canonicalUrl !== 'string' || !('openUrl' in message) || typeof message.openUrl !== 'string') return;
      cleanup();
      resolve({ canonicalUrl: message.canonicalUrl, openUrl: message.openUrl });
    };
    const timeout = setTimeout(() => fail(new Error('isolated Core startup timed out')), 15_000);
    child.once('error', fail);
    child.once('exit', exited);
    child.on('message', receive);
  });
  const measuredBindMs = await bindMs;
  const origin = new URL(ready.canonicalUrl).origin;
  const canonicalHost = new URL(origin).host;
  const ticket = new URLSearchParams(new URL(ready.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('isolated Core did not issue a bootstrap ticket');
  // Node does not reliably resolve installation-scoped *.localhost names on
  // macOS. The harness connects to the already-known loopback listener while
  // preserving the production Host and Origin checks byte-for-byte.
  const session = await bootstrapSession(port, canonicalHost, origin, ticket);
  return {
    child,
    dataDir,
    origin,
    ...session,
    startedAtMs,
    bindMs: measuredBindMs,
    startLagMeasurement: () => childRequest(child, { kind: 'start-lag' }, 'lag-started', () => undefined),
    readLagP99Ms: () =>
      childRequest(child, { kind: 'read-lag' }, 'lag-result', (message) => {
        const value = message['p99Ms'];
        if (typeof value !== 'number') throw new Error('isolated Core returned invalid lag');
        return value;
      }),
    readResidentBytes: () =>
      childRequest(child, { kind: 'read-rss' }, 'rss-result', (message) => {
        const value = message['rssBytes'];
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('isolated Core returned invalid RSS');
        return value;
      }),
    close: () => closeIsolatedChild(child, stderr),
  };
}

/** Avoids repeatedly launching PowerShell while measuring a live Windows Core. */
export function isolatedCoreResidentBytes(core: IsolatedCore): Promise<number> {
  if (process.platform === 'win32') return core.readResidentBytes();
  const pid = core.child.pid;
  if (pid === undefined) throw new Error('isolated Core has no process id');
  return residentBytes(pid);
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
  const startupAbort = new AbortController();
  const bindMs = waitForLoopbackBind(port, startedAtMs, startupAbort.signal);
  const stderr: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  try {
    return await finishIsolatedCoreStartup(child, stderr, dataDir, port, startedAtMs, bindMs);
  } catch (error) {
    startupAbort.abort();
    await bindMs.catch(() => undefined);
    await terminateFailedStartup(child);
    throw error;
  }
}

export interface HiveStartupPollingClock {
  now(): number;
  wait(delayMs: number): Promise<void>;
}

const liveHiveStartupPollingClock: HiveStartupPollingClock = {
  now: () => performance.now(),
  wait: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
};

export async function waitForHiveCurrentWithinBudget(
  core: Pick<IsolatedCore, 'origin' | 'sessionToken' | 'startedAtMs'>,
  budgetMs: number,
  clock: HiveStartupPollingClock = liveHiveStartupPollingClock,
): Promise<void> {
  for (;;) {
    const response = await fetch(`${core.origin}/api/v1/cognitions?limit=1`, {
      headers: { origin: core.origin, 'x-sapilume-web-session': core.sessionToken },
    });
    if (response.status !== 200) throw new Error(`Quality/Hive readiness request failed (${response.status})`);
    const body = (await response.json()) as { readModel?: { readiness?: string } };
    const readiness = body.readModel?.readiness;
    const elapsedMs = clock.now() - core.startedAtMs;
    if (readiness === 'FAILED') throw new Error('Quality/Hive readiness reported FAILED');
    if (elapsedMs > budgetMs) {
      throw new Error(`quality evaluation starved the Hive reading surface after ${elapsedMs}ms`);
    }
    if (readiness === 'CURRENT') return;
    await clock.wait(20);
  }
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
    const measurements = await Promise.all(
      Array.from({ length: concurrency }, async () => {
        const current = ordinal;
        ordinal += 1;
        const started = performance.now();
        const responseBytes = await operation(current);
        const elapsedMs = performance.now() - started;
        if (record) samples.push(elapsedMs);
        return responseBytes;
      }),
    );
    return Math.max(...measurements);
  };
  for (let index = 0; index < warmupGroups; index += 1) await runGroup(false, []);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const baselineRss = await isolatedCoreResidentBytes(core);
  let peakRss = baselineRss;
  let sampling = true;
  const samplingLoop = (async () => {
    while (sampling) {
      peakRss = Math.max(peakRss, await isolatedCoreResidentBytes(core));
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
