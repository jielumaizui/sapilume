import { spawn } from 'node:child_process';

export type BoundedChildProcessResult =
  | Readonly<{
      status: 'COMPLETED';
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: Buffer;
      stderr: Buffer;
    }>
  | Readonly<{
      status: 'TIMEOUT_TERMINATED';
      terminationConfirmed: boolean;
    }>
  | Readonly<{
      status: 'OUTPUT_LIMIT_TERMINATED';
      stream: 'stdout' | 'stderr';
      terminationConfirmed: boolean;
    }>
  | Readonly<{
      status: 'TERMINATION_UNCONFIRMED';
      reason: 'TIMEOUT' | 'STDOUT_LIMIT' | 'STDERR_LIMIT';
      pid: number;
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
}

type TerminationReason = 'TIMEOUT' | 'STDOUT_LIMIT' | 'STDERR_LIMIT';
const unconfirmedPids = new Set<number>();

/** Content-free observer projection shared with diagnostics; close events retire PIDs automatically. */
export function boundedChildProcessUnconfirmedPids(): readonly number[] {
  return Object.freeze([...unconfirmedPids].sort((left, right) => left - right));
}

function positiveSafe(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`BOUNDED_CHILD_INVALID: ${field}`);
}

/** Sole low-level deadline, stream-cap and forceful-termination owner for F and G children. */
export function runBoundedChildProcess(input: BoundedChildProcessInput): Promise<BoundedChildProcessResult> {
  positiveSafe(input.deadlineMs, 'deadlineMs');
  positiveSafe(input.stdoutLimitBytes, 'stdoutLimitBytes');
  positiveSafe(input.stderrLimitBytes, 'stderrLimitBytes');
  positiveSafe(input.terminationConfirmationMs, 'terminationConfirmationMs');
  if (input.command.length < 1) throw new Error('BOUNDED_CHILD_INVALID: command');

  return new Promise((resolve) => {
    const child = spawn(input.command, [...input.arguments], {
      cwd: input.cwd,
      env: { ...input.environment },
      shell: false,
      detached: false,
      windowsHide: true,
      stdio: [input.stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const childPid = child.pid;
    const childStdout = child.stdout!;
    const childStderr = child.stderr!;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let termination: TerminationReason | null = null;
    let exitSeen = false;
    let closeSeen = false;
    let settled = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let confirmationTimer: NodeJS.Timeout | null = null;

    const finish = (result: BoundedChildProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (confirmationTimer !== null) clearTimeout(confirmationTimer);
      resolve(Object.freeze(result));
    };
    const finishTerminationIfConfirmed = (): void => {
      if (termination === null || !exitSeen || !closeSeen) return;
      if (termination === 'TIMEOUT') finish({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true });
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
      childStdout.pause();
      childStderr.pause();
      child.kill('SIGKILL');
      confirmationTimer = setTimeout(() => {
        const pid = childPid;
        if (pid === undefined) {
          finish({ status: 'SPAWN_FAILED', reason: 'child pid is absent at termination confirmation' });
          return;
        }
        unconfirmedPids.add(pid);
        finish({ status: 'TERMINATION_UNCONFIRMED', reason, pid });
        child.unref();
      }, input.terminationConfirmationMs);
      finishTerminationIfConfirmed();
    };
    const deadlineTimer = setTimeout(() => terminate('TIMEOUT'), input.deadlineMs);

    childStdout.on('data', (chunk: Buffer) => {
      if (termination !== null || settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > input.stdoutLimitBytes) terminate('STDOUT_LIMIT');
      else stdout.push(Buffer.from(chunk));
    });
    childStderr.on('data', (chunk: Buffer) => {
      if (termination !== null || settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > input.stderrLimitBytes) terminate('STDERR_LIMIT');
      else stderr.push(Buffer.from(chunk));
    });
    child.once('error', (error) => {
      if (termination === null) finish({ status: 'SPAWN_FAILED', reason: error.message });
    });
    child.once('exit', (code, foundSignal) => {
      exitSeen = true;
      exitCode = code;
      signal = foundSignal;
      finishTerminationIfConfirmed();
    });
    child.once('close', () => {
      if (childPid !== undefined) unconfirmedPids.delete(childPid);
      closeSeen = true;
      if (termination !== null) finishTerminationIfConfirmed();
      else finish({ status: 'COMPLETED', exitCode, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
    if (input.stdin !== null) child.stdin!.end(input.stdin);
  });
}
