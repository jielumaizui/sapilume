import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { CliProcessInvocation } from './cli-process-invocation.js';
import { terminateWindowsProcessTree } from './windows-process-tree.js';

const WINDOWS_CHILD_CLOSE_MAX_MS = 5_000;
const WINDOWS_CHILD_FINAL_CLOSE_MAX_MS = 1_000;
const WINDOWS_TIMER_MAX_MS = 0x7fff_ffff;
const WINDOWS_OUTPUT_MAX_BYTES = 0x7fff_ffff;
const WINDOWS_SETTLEMENT_FAILURE_MAX = 4;

export interface CliProcessResult {
  readonly error: Error | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface CliProcessError extends Error {
  code?: string | number | undefined;
  killed?: boolean | undefined;
}

function processError(message: string, code?: string | number): CliProcessError {
  const error: CliProcessError = new Error(message);
  if (code !== undefined) error.code = code;
  return error;
}

interface ChildClose {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function waitForChildClose(closed: Promise<ChildClose>, timeoutMs: number): Promise<ChildClose | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    void closed.then((result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
}

function cleanupFailure(message: string, failures: readonly unknown[]): CliProcessError {
  const error = processError(message, message);
  error.killed = true;
  Object.defineProperty(error, 'cause', {
    configurable: true,
    value: new AggregateError(failures, message),
  });
  return error;
}

/** Preserves execFile on POSIX; Windows delegates tree termination and proves direct-child close. */
export function runCliProcess(input: {
  readonly invocation: CliProcessInvocation;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly signal?: AbortSignal | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly cwd?: string | undefined;
}): Promise<CliProcessResult> {
  if ((input.platform ?? process.platform) !== 'win32') {
    return new Promise((resolve) => {
      execFile(
        input.invocation.executable,
        input.invocation.args,
        {
          env: input.invocation.env,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          timeout: input.timeoutMs,
          maxBuffer: input.maxBuffer,
          windowsHide: true,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
        (error, stdout, stderr) => resolve({ error, stdout, stderr }),
      );
    });
  }

  if (input.signal?.aborted === true) {
    const error = processError('AGENT_CLI_PROCESS_ABORTED', 'ABORT_ERR');
    error.killed = true;
    return Promise.resolve({ error, stdout: '', stderr: '' });
  }
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > WINDOWS_TIMER_MAX_MS) {
    return Promise.resolve({ error: processError('AGENT_CLI_PROCESS_TIMEOUT_INVALID', 'ERR_INVALID_ARG_VALUE'), stdout: '', stderr: '' });
  }
  if (!Number.isSafeInteger(input.maxBuffer) || input.maxBuffer < 1 || input.maxBuffer > WINDOWS_OUTPUT_MAX_BYTES) {
    return Promise.resolve({ error: processError('AGENT_CLI_MAX_BUFFER_INVALID', 'ERR_INVALID_ARG_VALUE'), stdout: '', stderr: '' });
  }
  const deadlineAtMs = Date.now() + input.timeoutMs;
  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    child = spawn(input.invocation.executable, [...input.invocation.args], {
      env: input.invocation.env,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failure = processError(`AGENT_CLI_PROCESS_ERROR: ${error instanceof Error ? error.message : String(error)}`, (error as NodeJS.ErrnoException).code);
    Object.defineProperty(failure, 'cause', { configurable: true, value: error });
    return Promise.resolve({ error: failure, stdout: '', stderr: '' });
  }
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let terminating = false;
    const settlementFailures: unknown[] = [];
    const settlementFailureKeys = new Set<string>();
    let timeout: NodeJS.Timeout | undefined;
    let resolveClosed = (_result: ChildClose): void => undefined;
    const closed = new Promise<ChildClose>((resolveClose) => {
      resolveClosed = resolveClose;
    });

    const output = (): Pick<CliProcessResult, 'stdout' | 'stderr'> => ({
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    });
    const recordSettlementFailure = (failure: unknown): void => {
      const key =
        failure instanceof Error
          ? `${failure.name}\u0000${failure.message}\u0000${String((failure as NodeJS.ErrnoException).code ?? '')}`
          : `${typeof failure}\u0000${String(failure)}`;
      if (settlementFailureKeys.has(key) || settlementFailures.length >= WINDOWS_SETTLEMENT_FAILURE_MAX) return;
      settlementFailureKeys.add(key);
      settlementFailures.push(failure);
    };
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) clearTimeout(timeout);
      input.signal?.removeEventListener('abort', abort);
      child.stdout.off('data', stdoutData);
      child.stdout.off('error', stdoutError);
      child.stderr.off('data', stderrData);
      child.stderr.off('error', stderrError);
      child.off('error', childError);
      child.off('close', childClosed);
      resolve({ error, ...output() });
    };
    const terminate = (error: CliProcessError): void => {
      if (settled || terminating) return;
      terminating = true;
      error.killed = true;
      if (timeout !== undefined) clearTimeout(timeout);
      input.signal?.removeEventListener('abort', abort);
      void (async () => {
        if (child.pid === undefined) {
          const close = await waitForChildClose(closed, WINDOWS_CHILD_FINAL_CLOSE_MAX_MS);
          if (close === null) {
            finish(cleanupFailure('AGENT_CLI_PROCESS_CLOSE_TIMEOUT', [error, new Error('AGENT_CLI_PROCESS_PID_MISSING'), ...settlementFailures]));
          } else if (settlementFailures.length > 0) {
            finish(cleanupFailure('AGENT_CLI_PROCESS_TERMINATION_FAILED', [error, ...settlementFailures]));
          } else {
            finish(error);
          }
          return;
        }
        try {
          await terminateWindowsProcessTree(child.pid, true);
        } catch (failure) {
          recordSettlementFailure(failure);
        }
        if (settlementFailures.length > 0 && child.exitCode === null && child.signalCode === null) {
          try {
            if (!child.kill('SIGKILL')) recordSettlementFailure(new Error('AGENT_CLI_DIRECT_CHILD_KILL_REJECTED'));
          } catch (failure) {
            recordSettlementFailure(failure);
          }
        }
        let close = await waitForChildClose(closed, WINDOWS_CHILD_CLOSE_MAX_MS);
        if (close === null) {
          try {
            if (child.exitCode === null && child.signalCode === null && !child.kill('SIGKILL')) {
              recordSettlementFailure(new Error('AGENT_CLI_DIRECT_CHILD_KILL_REJECTED'));
            }
          } catch (failure) {
            recordSettlementFailure(failure);
          }
          close = await waitForChildClose(closed, WINDOWS_CHILD_FINAL_CLOSE_MAX_MS);
        }
        if (close === null) {
          finish(cleanupFailure('AGENT_CLI_PROCESS_CLOSE_TIMEOUT', [error, ...settlementFailures]));
        } else if (settlementFailures.length > 0) {
          finish(cleanupFailure('AGENT_CLI_PROCESS_TERMINATION_FAILED', [error, ...settlementFailures]));
        } else {
          finish(error);
        }
      })();
    };
    const abort = (): void => terminate(processError('AGENT_CLI_PROCESS_ABORTED', 'ABORT_ERR'));
    const stdoutData = (chunk: Buffer): void => {
      if (terminating || settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > input.maxBuffer) terminate(processError('AGENT_CLI_STDOUT_LIMIT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'));
      else stdout.push(Buffer.from(chunk));
    };
    const stderrData = (chunk: Buffer): void => {
      if (terminating || settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > input.maxBuffer) terminate(processError('AGENT_CLI_STDERR_LIMIT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'));
      else stderr.push(Buffer.from(chunk));
    };
    const processFailure = (failure: CliProcessError): void => {
      if (terminating) recordSettlementFailure(failure);
      else terminate(failure);
    };
    const stdoutError = (error: Error): void => processFailure(processError(`AGENT_CLI_STDOUT_ERROR: ${error.message}`));
    const stderrError = (error: Error): void => processFailure(processError(`AGENT_CLI_STDERR_ERROR: ${error.message}`));
    const childError = (error: Error): void => {
      const failure = processError(`AGENT_CLI_PROCESS_ERROR: ${error.message}`, (error as NodeJS.ErrnoException).code);
      Object.defineProperty(failure, 'cause', { configurable: true, value: error });
      processFailure(failure);
    };
    const childClosed = (code: number | null, signal: NodeJS.Signals | null): void => {
      const result = { code, signal };
      resolveClosed(result);
      if (terminating || settled) return;
      finish(code === 0 ? null : processError(`AGENT_CLI_PROCESS_EXITED: ${code ?? signal ?? 'UNKNOWN'}`, code ?? undefined));
    };
    child.stdout.on('data', stdoutData);
    child.stdout.on('error', stdoutError);
    child.stderr.on('data', stderrData);
    child.stderr.on('error', stderrError);
    child.once('error', childError);
    child.once('close', childClosed);
    const remaining = deadlineAtMs - Date.now();
    if (input.signal?.aborted === true) abort();
    else if (remaining <= 0) terminate(processError('AGENT_CLI_PROCESS_TIMEOUT', 'ETIMEDOUT'));
    else {
      timeout = setTimeout(() => terminate(processError('AGENT_CLI_PROCESS_TIMEOUT', 'ETIMEDOUT')), remaining);
      input.signal?.addEventListener('abort', abort, { once: true });
    }
  });
}
