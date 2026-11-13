import { type ChildProcess, type Serializable, type SpawnOptions, spawn } from 'node:child_process';

type ChildStreamName = 'stdin' | 'stdout' | 'stderr';

export interface ChildResourceMeasurements {
  readonly sampleIntervalMs: number;
  readonly samples: number;
  readonly peakRssBytes: number;
  readonly terminationLatencyMs: number | null;
}

export interface ChildResourceObserver {
  readonly sampleIntervalMs: number;
  readonly probeDeadlineMs: number;
  readonly rssLimitBytes: number;
  readonly maxConsecutiveFailures: number;
  readonly probe: (pid: number, signal: AbortSignal) => Promise<number | null>;
}

export interface NodeIpcTransport {
  readonly kind: 'NODE_IPC';
  readonly request: Serializable;
  readonly cumulativeLimitBytes: number;
  readonly acceptResponse: (message: unknown) => boolean;
}

export type BoundedChildProcessResult =
  | Readonly<{
      status: 'COMPLETED';
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: Buffer;
      stderr: Buffer;
      ipcResponse?: unknown;
      resources?: ChildResourceMeasurements;
    }>
  | Readonly<{
      status: 'IPC_FAILED' | 'PROCESS_FAILED' | 'RESOURCE_LIMIT' | 'RESOURCE_OBSERVATION_FAILED';
      terminationConfirmed: boolean;
      resources?: ChildResourceMeasurements;
    }>
  | Readonly<{
      status: 'TIMEOUT_TERMINATED';
      terminationConfirmed: boolean;
      resources?: ChildResourceMeasurements;
    }>
  | Readonly<{
      status: 'OUTPUT_LIMIT_TERMINATED';
      stream: 'stdout' | 'stderr';
      terminationConfirmed: boolean;
    }>
  | Readonly<{
      status: 'ABORTED';
      terminationConfirmed: boolean;
      resources?: ChildResourceMeasurements;
    }>
  | Readonly<{
      status: 'STREAM_FAILED';
      stream: ChildStreamName;
      reason: string;
      terminationConfirmed: boolean;
    }>
  | Readonly<{
      status: 'TERMINATION_UNCONFIRMED';
      reason: TerminationReason;
      pid: number;
      settlement: Promise<void>;
      terminationRequestFailure?: unknown;
    }>
  | Readonly<{
      status: 'SPAWN_FAILED';
      reason: string;
    }>;

export interface BoundedChildProcessInput {
  readonly command: string;
  readonly arguments: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly stdin: Buffer | null;
  readonly deadlineMs: number;
  readonly stdoutLimitBytes: number;
  readonly stderrLimitBytes: number;
  readonly terminationConfirmationMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly transport?: NodeIpcTransport;
  readonly resourceObserver?: ChildResourceObserver;
  /** Caller retains this descriptor until close/settlement. Spawn duplicates it as fd 4 (IPC) or 3. */
  readonly inheritedDescriptor?: number;
  /** File readers must keep their serialization owner alive until actual close. */
  readonly retainOnUnconfirmedTermination?: boolean;
}

type StreamTerminationReason = 'STDIN_ERROR' | 'STDOUT_ERROR' | 'STDERR_ERROR';
type TerminationReason =
  | 'TIMEOUT'
  | 'STDOUT_LIMIT'
  | 'STDERR_LIMIT'
  | 'ABORT'
  | 'IPC_FAILED'
  | 'PROCESS_FAILED'
  | 'RESOURCE_LIMIT'
  | 'RESOURCE_OBSERVATION_FAILED'
  | StreamTerminationReason;
export interface BoundedChildProcessDependencies {
  readonly spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}
const productionDependencies: BoundedChildProcessDependencies = { spawn };
const unconfirmedPids = new Set<number>();

/** Content-free observer projection shared with diagnostics; close events retire PIDs automatically. */
export function boundedChildProcessUnconfirmedPids(): readonly number[] {
  return Object.freeze([...unconfirmedPids].sort((left, right) => left - right));
}

function positiveSafe(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`BOUNDED_CHILD_INVALID: ${field}`);
}

/** Sole process transport, deadline, resource observation and forceful-termination owner. */
export function runBoundedChildProcess(
  input: BoundedChildProcessInput,
  dependencies: BoundedChildProcessDependencies = productionDependencies,
): Promise<BoundedChildProcessResult> {
  positiveSafe(input.deadlineMs, 'deadlineMs');
  positiveSafe(input.stdoutLimitBytes, 'stdoutLimitBytes');
  positiveSafe(input.stderrLimitBytes, 'stderrLimitBytes');
  positiveSafe(input.terminationConfirmationMs, 'terminationConfirmationMs');
  if (input.command.length < 1) throw new Error('BOUNDED_CHILD_INVALID: command');
  const ipc = input.transport;
  const observer = input.resourceObserver;
  if (input.inheritedDescriptor !== undefined && (!Number.isSafeInteger(input.inheritedDescriptor) || input.inheritedDescriptor < 0))
    throw new Error('BOUNDED_CHILD_INVALID: inheritedDescriptor');
  if (ipc !== undefined) positiveSafe(ipc.cumulativeLimitBytes, 'cumulativeLimitBytes');
  if (observer !== undefined) {
    positiveSafe(observer.sampleIntervalMs, 'sampleIntervalMs');
    positiveSafe(observer.probeDeadlineMs, 'probeDeadlineMs');
    positiveSafe(observer.rssLimitBytes, 'rssLimitBytes');
    positiveSafe(observer.maxConsecutiveFailures, 'maxConsecutiveFailures');
  }
  if (input.signal?.aborted) return Promise.resolve(Object.freeze({ status: 'ABORTED', terminationConfirmed: true }));

  return new Promise((resolve) => {
    const child = dependencies.spawn(input.command, [...input.arguments], {
      cwd: input.cwd,
      env: { ...input.environment },
      shell: false,
      detached: false,
      windowsHide: true,
      stdio:
        ipc === undefined
          ? [input.stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe', ...(input.inheritedDescriptor === undefined ? [] : [input.inheritedDescriptor])]
          : ['ignore', 'pipe', 'pipe', 'ipc', ...(input.inheritedDescriptor === undefined ? [] : [input.inheritedDescriptor])],
      ...(ipc === undefined ? {} : { serialization: 'json' }),
    });
    const childPid = child.pid;
    const childStdout = child.stdout!;
    const childStderr = child.stderr!;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let termination: TerminationReason | null = null;
    let streamFailure: Readonly<{ stream: ChildStreamName; reason: string }> | null = null;
    let exitSeen = false;
    let closeSeen = false;
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolveClosed) => {
      resolveSettlement = resolveClosed;
    });
    let settled = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let confirmationTimer: NodeJS.Timeout | null = null;
    let resourceTimer: NodeJS.Timeout | null = null;
    let activeProbe: AbortController | null = null;
    let samples = 0;
    let peakRssBytes = 0;
    let consecutiveFailures = 0;
    let terminationStartedAt: number | null = null;
    let ipcBytes = 0;
    let responseSeen = false;
    let ipcResponse: unknown;
    const measurements = (): ChildResourceMeasurements => ({
      sampleIntervalMs: observer!.sampleIntervalMs,
      samples,
      peakRssBytes,
      terminationLatencyMs: terminationStartedAt === null ? null : performance.now() - terminationStartedAt,
    });
    const resourceProjection = (): { resources?: ChildResourceMeasurements } => (observer === undefined ? {} : { resources: measurements() });

    const finish = (result: BoundedChildProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (confirmationTimer !== null) clearTimeout(confirmationTimer);
      if (resourceTimer !== null) clearInterval(resourceTimer);
      activeProbe?.abort();
      input.signal?.removeEventListener('abort', onAbort);
      resolve(Object.freeze(result));
    };
    const finishTerminationIfConfirmed = (): void => {
      if (termination === null || !exitSeen || !closeSeen) return;
      if (termination === 'TIMEOUT') finish({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true, ...resourceProjection() });
      else if (termination === 'ABORT') finish({ status: 'ABORTED', terminationConfirmed: true, ...resourceProjection() });
      else if (
        termination === 'IPC_FAILED' ||
        termination === 'PROCESS_FAILED' ||
        termination === 'RESOURCE_LIMIT' ||
        termination === 'RESOURCE_OBSERVATION_FAILED'
      ) {
        finish({ status: termination, terminationConfirmed: true, ...resourceProjection() });
      } else if (streamFailure !== null) finish({ status: 'STREAM_FAILED', ...streamFailure, terminationConfirmed: true });
      else
        finish({
          status: 'OUTPUT_LIMIT_TERMINATED',
          stream: termination === 'STDOUT_LIMIT' ? 'stdout' : 'stderr',
          terminationConfirmed: true,
        });
    };
    const terminate = (reason: TerminationReason): void => {
      if (termination !== null || settled) return;
      termination = reason;
      terminationStartedAt = performance.now();
      if (resourceTimer !== null) clearInterval(resourceTimer);
      activeProbe?.abort();
      childStdout.pause();
      childStderr.pause();
      let terminationRequestFailure: unknown;
      confirmationTimer = setTimeout(() => {
        const pid = childPid;
        if (pid === undefined) {
          finish({ status: 'SPAWN_FAILED', reason: 'child pid is absent at termination confirmation' });
          return;
        }
        unconfirmedPids.add(pid);
        finish({
          status: 'TERMINATION_UNCONFIRMED',
          reason,
          pid,
          settlement,
          ...(terminationRequestFailure === undefined ? {} : { terminationRequestFailure }),
        });
        if (input.retainOnUnconfirmedTermination !== true) child.unref();
      }, input.terminationConfirmationMs);
      try {
        child.kill('SIGKILL');
      } catch (error) {
        terminationRequestFailure = error;
      }
      finishTerminationIfConfirmed();
    };
    const onAbort = (): void => terminate('ABORT');
    const deadlineTimer = setTimeout(() => terminate('TIMEOUT'), input.deadlineMs);
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();

    const probeResources = async (): Promise<void> => {
      if (observer === undefined || childPid === undefined || activeProbe !== null || termination !== null || settled || exitSeen) return;
      const controller = new AbortController();
      activeProbe = controller;
      let probeTimer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<null>((resolveProbe) => {
        probeTimer = setTimeout(() => {
          controller.abort();
          resolveProbe(null);
        }, observer.probeDeadlineMs);
      });
      const reading = await Promise.race([observer.probe(childPid, controller.signal).catch(() => null), timedOut]);
      clearTimeout(probeTimer);
      if (activeProbe === controller) activeProbe = null;
      if (termination !== null || settled || exitSeen) return;
      if (reading === null || !Number.isSafeInteger(reading) || reading < 1) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= observer.maxConsecutiveFailures) terminate('RESOURCE_OBSERVATION_FAILED');
        return;
      }
      consecutiveFailures = 0;
      samples += 1;
      peakRssBytes = Math.max(peakRssBytes, reading);
      if (reading > observer.rssLimitBytes) terminate('RESOURCE_LIMIT');
    };
    if (observer !== undefined)
      resourceTimer = setInterval(() => {
        void probeResources();
      }, observer.sampleIntervalMs);

    const frameBytes = (message: unknown): number | null => {
      try {
        const encoded = JSON.stringify(message);
        return encoded === undefined ? null : Buffer.byteLength(encoded);
      } catch {
        return null;
      }
    };
    const onIpcMessage = (message: unknown): void => {
      if (ipc === undefined || termination !== null || settled) return;
      const bytes = frameBytes(message);
      if (bytes === null || responseSeen || ipcBytes + bytes > ipc.cumulativeLimitBytes) {
        terminate('IPC_FAILED');
        return;
      }
      let accepted = false;
      try {
        accepted = ipc.acceptResponse(message);
      } catch {
        /* Malformed responses close the transport. */
      }
      if (!accepted) {
        terminate('IPC_FAILED');
        return;
      }
      ipcBytes += bytes;
      responseSeen = true;
      ipcResponse = message;
    };
    const onSpawn = (): void => {
      void probeResources();
      if (ipc === undefined || termination !== null || settled) return;
      const bytes = frameBytes(ipc.request);
      if (bytes === null || bytes > ipc.cumulativeLimitBytes || child.send === undefined) {
        terminate('IPC_FAILED');
        return;
      }
      ipcBytes = bytes;
      child.send(ipc.request, (error) => {
        if (error !== null) terminate('IPC_FAILED');
      });
    };

    const onStdoutData = (chunk: Buffer): void => {
      if (termination !== null || settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > input.stdoutLimitBytes) terminate('STDOUT_LIMIT');
      else stdout.push(Buffer.from(chunk));
    };
    const onStderrData = (chunk: Buffer): void => {
      if (termination !== null || settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > input.stderrLimitBytes) terminate('STDERR_LIMIT');
      else stderr.push(Buffer.from(chunk));
    };
    const streamError =
      (stream: ChildStreamName, reason: StreamTerminationReason) =>
      (error: Error): void => {
        if (termination !== null || settled) return;
        streamFailure = { stream, reason: error.message };
        terminate(reason);
      };
    const onStdinError = streamError('stdin', 'STDIN_ERROR');
    const onStdoutError = streamError('stdout', 'STDOUT_ERROR');
    const onStderrError = streamError('stderr', 'STDERR_ERROR');
    function cleanupListeners(): void {
      child.stdin?.removeListener('error', onStdinError);
      childStdout.removeListener('data', onStdoutData);
      childStdout.removeListener('error', onStdoutError);
      childStderr.removeListener('data', onStderrData);
      childStderr.removeListener('error', onStderrError);
      child.removeListener('error', onChildError);
      child.removeListener('exit', onChildExit);
      child.removeListener('close', onChildClose);
      child.removeListener('spawn', onSpawn);
      child.removeListener('message', onIpcMessage);
    }
    function onChildError(error: Error): void {
      if (termination !== null) return;
      if (childPid === undefined) finish({ status: 'SPAWN_FAILED', reason: error.message });
      else terminate('PROCESS_FAILED');
    }
    function onChildExit(code: number | null, foundSignal: NodeJS.Signals | null): void {
      exitSeen = true;
      exitCode = code;
      signal = foundSignal;
      finishTerminationIfConfirmed();
    }
    function onChildClose(): void {
      if (childPid !== undefined) unconfirmedPids.delete(childPid);
      closeSeen = true;
      resolveSettlement();
      cleanupListeners();
      if (termination !== null) finishTerminationIfConfirmed();
      else if (ipc !== undefined && !responseSeen) finish({ status: 'IPC_FAILED', terminationConfirmed: true, ...resourceProjection() });
      else
        finish({
          status: 'COMPLETED',
          exitCode,
          signal,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          ...(ipc === undefined ? {} : { ipcResponse }),
          ...resourceProjection(),
        });
    }

    childStdout.on('data', onStdoutData);
    childStderr.on('data', onStderrData);
    child.stdin?.on('error', onStdinError);
    childStdout.on('error', onStdoutError);
    childStderr.on('error', onStderrError);
    child.once('error', onChildError);
    child.once('exit', onChildExit);
    child.once('close', onChildClose);
    if (ipc !== undefined) {
      child.on('message', onIpcMessage);
    } else if (input.stdin !== null) child.stdin!.end(input.stdin);
    if (ipc !== undefined || observer !== undefined) child.once('spawn', onSpawn);
  });
}
