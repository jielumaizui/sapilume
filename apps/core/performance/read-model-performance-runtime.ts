import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createConnection, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bindResidentReader } from './native/resident-reader.js';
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
      const activeSocket = socket;
      socket = undefined;
      signal.removeEventListener('abort', aborted);
      if (process.platform === 'win32' && activeSocket !== undefined) {
        const closeTimeout = setTimeout(() => {
          const cleanupError = new Error('isolated Core bind socket did not close');
          reject(error === undefined ? cleanupError : new AggregateError([error, cleanupError], 'isolated Core bind and socket cleanup failed'));
        }, 1_000);
        activeSocket.once('close', (hadError: boolean) => {
          clearTimeout(closeTimeout);
          if (error !== undefined) reject(error);
          else if (hadError) reject(new Error('isolated Core bind socket closed with an error'));
          else resolve(elapsedMs!);
        });
        activeSocket.destroy();
        return;
      }
      activeSocket?.destroy();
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
        if (process.platform === 'win32') {
          activeSocket.once('close', () => {
            if (socket === activeSocket) socket = undefined;
            if (!settled) retry = setTimeout(probe, 5);
          });
          activeSocket.destroy();
          return;
        }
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
  readResidentBytes(scope?: 'core' | 'tree'): Promise<number>;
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

function ownWindowsIsolatedChild(child: ChildProcess, stderr: readonly Buffer[]): (failedStartup: boolean) => Promise<void> {
  let childClosed = false;
  let closeCode: number | null = null;
  let childError: Error | undefined;
  const observeError = (error: Error): void => {
    childError ??= error;
  };
  child.on('error', observeError);
  const closed = new Promise<void>((resolve) =>
    child.once('close', (code) => {
      childClosed = true;
      closeCode = code;
      child.off('error', observeError);
      resolve();
    }),
  );
  let closing: Promise<void> | undefined;
  return (failedStartup) => {
    if (closing !== undefined) return closing;
    closing = new Promise<void>((resolve, reject) => {
      const failures: unknown[] = [];
      let settled = false;
      let force: NodeJS.Timeout | undefined;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (force !== undefined) clearTimeout(force);
        if (deadline !== undefined) clearTimeout(deadline);
        if (childError !== undefined) failures.unshift(childError);
        if (!childClosed) failures.push(new Error('isolated Core child did not close'));
        else if (!failedStartup && closeCode !== 0) {
          failures.push(new Error(`isolated Core shutdown failed (${closeCode}): ${Buffer.concat(stderr).toString('utf8')}`));
        }
        if (failures.length === 0) resolve();
        else reject(failures.length === 1 ? failures[0] : new AggregateError(failures, 'isolated Core child cleanup failed'));
      };
      const kill = (signal: NodeJS.Signals): void => {
        if (childClosed || child.exitCode !== null || child.signalCode !== null) return;
        try {
          if (!child.kill(signal)) failures.push(new Error(`isolated Core ${signal} was rejected`));
        } catch (error) {
          failures.push(error);
        }
      };
      if (childClosed) {
        finish();
        return;
      }
      void closed.then(finish);
      const exited = child.exitCode !== null || child.signalCode !== null;
      force = setTimeout(
        () => {
          kill('SIGKILL');
          deadline = setTimeout(finish, 1_000);
        },
        exited ? 0 : failedStartup ? 1_000 : 15_000,
      );
      if (exited) return;
      if (failedStartup) kill('SIGTERM');
      else {
        try {
          child.send('close', (error) => {
            if (error == null || settled) return;
            failures.push(error);
            kill('SIGTERM');
          });
        } catch (error) {
          failures.push(error);
          kill('SIGTERM');
        }
      }
    });
    return closing;
  };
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
  closeWindowsChild?: (failedStartup: boolean) => Promise<void>,
): Promise<IsolatedCore> {
  let phase = 'module-loading';
  const startupTiming: Partial<Record<'start-core' | 'open-control-center' | 'ready', { childElapsedMs: number; observedElapsedMs: number }>> = {};
  let boundAtMs: number | undefined;
  void bindMs.then(
    (elapsed) => {
      boundAtMs = elapsed;
    },
    () => undefined,
  );
  const startupDetails = () =>
    JSON.stringify({
      phase,
      dataDir,
      pid: child.pid,
      port,
      elapsedMs: Math.round(performance.now() - startedAtMs),
      boundAtMs,
      startupTiming,
      exitCode: child.exitCode,
      stderrTail: Buffer.concat(stderr).toString('utf8'),
    });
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
    const exited = (code: number | null) => fail(new Error(`isolated Core exited during startup (${code}): ${startupDetails()}`));
    const receive = (message: unknown) => {
      if (typeof message !== 'object' || message === null || !('kind' in message)) return;
      if (message.kind === 'startup-phase' && 'phase' in message && (message.phase === 'start-core' || message.phase === 'open-control-center')) {
        phase = message.phase;
        if (
          'childElapsedMs' in message &&
          typeof message.childElapsedMs === 'number' &&
          Number.isFinite(message.childElapsedMs) &&
          message.childElapsedMs >= 0
        ) {
          startupTiming[message.phase] = { childElapsedMs: message.childElapsedMs, observedElapsedMs: performance.now() - startedAtMs };
        }
        return;
      }
      if ((message as { kind: unknown }).kind !== 'ready') return;
      if (!('canonicalUrl' in message) || typeof message.canonicalUrl !== 'string' || !('openUrl' in message) || typeof message.openUrl !== 'string') return;
      if ('childElapsedMs' in message && typeof message.childElapsedMs === 'number' && Number.isFinite(message.childElapsedMs) && message.childElapsedMs >= 0) {
        startupTiming.ready = { childElapsedMs: message.childElapsedMs, observedElapsedMs: performance.now() - startedAtMs };
      }
      cleanup();
      resolve({ canonicalUrl: message.canonicalUrl, openUrl: message.openUrl });
    };
    const timeout = setTimeout(() => fail(new Error(`isolated Core startup timed out: ${startupDetails()}`)), 15_000);
    child.once('error', fail);
    child.once('exit', exited);
    child.on('message', receive);
  });
  const measuredBindMs = await bindMs;
  console.info(JSON.stringify({ kind: 'isolated-core-startup', pid: child.pid, bindMs: measuredBindMs, startupTiming }));
  const origin = new URL(ready.canonicalUrl).origin;
  const canonicalHost = new URL(origin).host;
  const ticket = new URLSearchParams(new URL(ready.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('isolated Core did not issue a bootstrap ticket');
  // Node does not reliably resolve installation-scoped *.localhost names on
  // macOS. The harness connects to the already-known loopback listener while
  // preserving the production Host and Origin checks byte-for-byte.
  const session = await bootstrapSession(port, canonicalHost, origin, ticket);
  const residentReader = process.platform === 'darwin' || process.platform === 'win32' ? bindResidentReader(child) : undefined;
  const memoryPeak = { coreBytes: 0, childBytes: 0, totalBytes: 0, processCount: 0, samples: 0 };
  let closing: Promise<void> | undefined;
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
        console.info(
          JSON.stringify({ kind: 'isolated-core-lag', pid: child.pid, requestId: message['requestId'], p99Ms: value, diagnostics: message['diagnostics'] }),
        );
        return value;
      }),
    readResidentBytes: async (scope = 'core') => {
      if (residentReader !== undefined) {
        if (scope === 'core') return residentReader.read();
        const sample = await residentReader.readTree();
        memoryPeak.coreBytes = Math.max(memoryPeak.coreBytes, sample.residentBytes);
        memoryPeak.childBytes = Math.max(memoryPeak.childBytes, sample.childResidentBytes);
        memoryPeak.totalBytes = Math.max(memoryPeak.totalBytes, sample.totalResidentBytes);
        memoryPeak.processCount = Math.max(memoryPeak.processCount, sample.processCount);
        memoryPeak.samples += 1;
        return sample.totalResidentBytes;
      }
      const pid = child.pid;
      if (pid === undefined) throw new Error('isolated Core has no process id');
      if (scope === 'tree') throw new Error('owned process RSS requires a supported native platform');
      return residentBytes(pid);
    },
    close: () => {
      if (closing !== undefined) return closing;
      closing = (async () => {
        const failures: unknown[] = [];
        try {
          residentReader?.dispose();
          if (memoryPeak.samples > 0) console.info(JSON.stringify({ kind: 'isolated-core-memory', pid: child.pid, scope: 'owned-tree', ...memoryPeak }));
        } catch (error) {
          failures.push(error);
        }
        try {
          if (closeWindowsChild === undefined) await closeIsolatedChild(child, stderr);
          else await closeWindowsChild(false);
        } catch (error) {
          failures.push(error);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'isolated Core reader and child cleanup both failed');
      })();
      return closing;
    },
  };
}

/** Keeps a timed-out browser test from removing a Core's data before it has stopped. */
export class IsolatedCoreScope {
  private readonly starting = new Set<Promise<IsolatedCore>>();
  private readonly active = new Set<IsolatedCore>();
  private readonly startupFailures: unknown[] = [];
  private draining: Promise<void> | undefined;

  constructor(private readonly startCore: (dataDir: string) => Promise<IsolatedCore> = startIsolatedCore) {}

  async start(dataDir: string): Promise<IsolatedCore> {
    if (this.draining !== undefined) throw new Error('isolated Core scope is closing');
    const starting = this.startCore(dataDir);
    this.starting.add(starting);
    let core: IsolatedCore;
    try {
      core = await starting;
    } catch (error) {
      this.startupFailures.push(error);
      throw error;
    } finally {
      this.starting.delete(starting);
    }
    this.active.add(core);
    if (this.draining !== undefined) {
      await this.close(core);
      throw new Error('isolated Core scope closed during startup');
    }
    return core;
  }

  async close(core: IsolatedCore | undefined): Promise<void> {
    if (core === undefined) return;
    await core.close();
    this.active.delete(core);
  }

  drain(): Promise<void> {
    this.draining ??= (async () => {
      await Promise.allSettled(this.starting);
      const closing = await Promise.allSettled([...this.active].map((core) => this.close(core)));
      const failures = [...this.startupFailures, ...closing.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))];
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'isolated Core scope did not drain');
    })();
    return this.draining;
  }
}

/** Uses the reader owned by this isolated Core's startup and close lifecycle. */
export function isolatedCoreResidentBytes(core: IsolatedCore): Promise<number> {
  return core.readResidentBytes('tree');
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
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const stderr: Buffer[] = [];
  const closeWindowsChild = process.platform === 'win32' ? ownWindowsIsolatedChild(child, stderr) : undefined;
  child.stderr?.on('data', (chunk: Buffer) => {
    const tail = Buffer.concat([...stderr, chunk]);
    stderr.splice(0, stderr.length, Buffer.from(tail.subarray(-16 * 1024)));
  });
  const startupAbort = new AbortController();
  const bindMs = waitForLoopbackBind(port, startedAtMs, startupAbort.signal);
  void bindMs.catch(() => undefined);
  try {
    return await finishIsolatedCoreStartup(child, stderr, dataDir, port, startedAtMs, bindMs, closeWindowsChild);
  } catch (error) {
    startupAbort.abort();
    await bindMs.catch(() => undefined);
    try {
      if (closeWindowsChild === undefined) await terminateFailedStartup(child);
      else await closeWindowsChild(true);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'isolated Core startup and child cleanup both failed');
    }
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
  // Delta endpoints must include the same owned process tree. Newly created
  // helpers still count in the peak; existing helpers are not new allocation.
  const baselineRss = await isolatedCoreResidentBytes(core);
  let peakRss = baselineRss;
  let sampling = true;
  let samplingLoop: Promise<void> | undefined;
  const samples: number[] = [];
  let maxResponseBytes = 0;
  let measurementFailed = false;
  let measurementError: unknown;
  try {
    samplingLoop = (async () => {
      while (sampling) {
        peakRss = Math.max(peakRss, await isolatedCoreResidentBytes(core));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    // Handle an early rejection now; finally still awaits the original promise.
    void samplingLoop.catch(() => undefined);
    await core.startLagMeasurement();
    for (let group = 0; group < sampleGroups; group += 1) {
      maxResponseBytes = Math.max(maxResponseBytes, await runGroup(true, samples));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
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
        throw new AggregateError([measurementError, samplingError], 'isolated Core measurement and RSS sampling both failed');
      }
      throw samplingError;
    }
  }
  return {
    samples,
    rssDeltaBytes: Math.max(0, peakRss - baselineRss),
    lagP99Ms: await core.readLagP99Ms(),
    maxResponseBytes,
  };
}
