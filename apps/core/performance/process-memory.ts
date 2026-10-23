import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

const WINDOWS_RSS_QUERY_TIMEOUT_MS = 5_000;
const WINDOWS_RSS_QUERY_CLOSE_MS = 1_000;
const WINDOWS_RSS_QUERY_MAX_BYTES = 1024 * 1024;

const WINDOWS_CHILD_PROCESS_QUERY = [
  "$items = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $env:SAPILUME_PARENT_PID) -ErrorAction Stop",
  '| Select-Object ProcessId,WorkingSetSize,CommandLine);',
  'if ($items.Count -gt 0) { $items | ConvertTo-Json -Compress }',
].join(' ');

export interface ChildProcessMemory {
  readonly pid: number;
  readonly rssBytes: number;
}

function powerShellExecutable(environment: NodeJS.ProcessEnv = process.env): string {
  return join(environment['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function parseWindowsChildProcessMemory(raw: string, commandFragment: string): ChildProcessMemory[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const records = Array.isArray(parsed) ? parsed : [parsed];
  return records.flatMap((record) => {
    if (typeof record !== 'object' || record === null) return [];
    const value = record as Record<string, unknown>;
    const pid = Number(value['ProcessId']);
    const rssBytes = Number(value['WorkingSetSize']);
    const commandLine = value['CommandLine'];
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(rssBytes) || rssBytes < 0 || typeof commandLine !== 'string') return [];
    return commandLine.includes(commandFragment) ? [{ pid, rssBytes }] : [];
  });
}

function parsePosixChildren(raw: string, parentPid: number, commandFragment: string): ChildProcessMemory[] {
  return raw.split('\n').flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/u);
    if (match === null || Number(match[2]) !== parentPid || !match[4]!.includes(commandFragment)) return [];
    return [{ pid: Number(match[1]), rssBytes: Number(match[3]) * 1024 }];
  });
}

export function childProcessesByCommandFragment(parentPid: number, commandFragment: string): ChildProcessMemory[] {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0 || commandFragment.length === 0) throw new Error('invalid child-process memory query');
  if (process.platform === 'win32') {
    const result = spawnSync(powerShellExecutable(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_CHILD_PROCESS_QUERY], {
      encoding: 'utf8',
      env: { ...process.env, SAPILUME_PARENT_PID: String(parentPid) },
      windowsHide: true,
      timeout: WINDOWS_RSS_QUERY_TIMEOUT_MS,
      maxBuffer: WINDOWS_RSS_QUERY_MAX_BYTES,
    });
    if (result.error !== undefined) throw new Error('Windows child RSS query failed', { cause: result.error });
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Windows child RSS query failed');
    return parseWindowsChildProcessMemory(result.stdout, commandFragment);
  }
  const result = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' });
  if (result.error !== undefined || result.status !== 0) throw new Error(result.error?.message ?? (result.stderr.trim() || 'ps failed'));
  return parsePosixChildren(result.stdout, parentPid, commandFragment);
}

export async function residentBytes(pid: number, signal?: AbortSignal): Promise<number> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid RSS process id');
  if (process.platform === 'win32' && signal?.aborted === true) throw new Error('Windows RSS query cancelled', { cause: signal.reason });
  const invocation =
    process.platform === 'win32'
      ? {
          executable: powerShellExecutable(),
          args: [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '$process = Get-Process -Id $env:SAPILUME_RSS_PID -ErrorAction Stop; [Console]::Out.Write($process.WorkingSet64)',
          ],
          environment: { ...process.env, SAPILUME_RSS_PID: String(pid) },
          multiplier: 1,
        }
      : {
          executable: '/bin/ps',
          args: ['-o', 'rss=', '-p', String(pid)],
          environment: process.env,
          multiplier: 1024,
        };
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(invocation.executable, invocation.args, { env: invocation.environment, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    if (process.platform === 'win32') {
      let stopping = false;
      let settled = false;
      let bytes = 0;
      let closeTimer: NodeJS.Timeout | undefined;
      const failures: unknown[] = [];
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (closeTimer !== undefined) clearTimeout(closeTimer);
        signal?.removeEventListener('abort', aborted);
        if (failures.length > 0) {
          reject(failures.length === 1 ? failures[0] : new AggregateError(failures, 'Windows RSS query and cleanup failed'));
        } else if (code !== 0) {
          reject(new Error(Buffer.concat(stderr).toString('utf8') || `RSS query exited ${code}`));
        } else resolve(Buffer.concat(stdout).toString('utf8'));
      };
      const stop = (error: unknown): void => {
        if (stopping || settled) return;
        stopping = true;
        failures.push(error);
        closeTimer = setTimeout(() => {
          failures.push(new Error('Windows RSS query child did not close'));
          finish(null);
        }, WINDOWS_RSS_QUERY_CLOSE_MS);
        try {
          if (child.exitCode === null && child.signalCode === null && !child.kill('SIGKILL')) {
            failures.push(new Error('Windows RSS query kill was rejected'));
          }
        } catch (killError) {
          failures.push(killError);
        }
      };
      const collect = (target: Buffer[], chunk: Buffer): void => {
        if (stopping || settled) return;
        bytes += chunk.byteLength;
        if (bytes > WINDOWS_RSS_QUERY_MAX_BYTES) stop(new Error('Windows RSS query output exceeded its byte limit'));
        else target.push(chunk);
      };
      const stdoutData = (chunk: Buffer): void => collect(stdout, chunk);
      const stderrData = (chunk: Buffer): void => collect(stderr, chunk);
      const aborted = (): void => stop(new Error('Windows RSS query cancelled', { cause: signal?.reason }));
      const timer = setTimeout(() => stop(new Error('Windows RSS query timed out')), WINDOWS_RSS_QUERY_TIMEOUT_MS);
      child.stdout.on('data', stdoutData);
      child.stderr.on('data', stderrData);
      child.stdout.on('error', stop);
      child.stderr.on('error', stop);
      child.on('error', stop);
      child.once('close', (code) => {
        child.stdout.off('data', stdoutData);
        child.stderr.off('data', stderrData);
        child.stdout.off('error', stop);
        child.stderr.off('error', stop);
        child.off('error', stop);
        finish(code);
      });
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted === true) aborted();
      return;
    }
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    let failure: Error | undefined;
    const failed = (error: Error): void => {
      failure ??= error;
    };
    child.once('error', failed);
    child.stdout.once('error', failed);
    child.stderr.once('error', failed);
    child.once('close', (code) => {
      child.off('error', failed);
      child.stdout.off('error', failed);
      child.stderr.off('error', failed);
      if (failure !== undefined) reject(failure);
      else if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
      else reject(new Error(Buffer.concat(stderr).toString('utf8') || `RSS query exited ${code}`));
    });
  });
  if (process.platform === 'win32' && !/^\d+$/u.test(output.trim())) throw new Error(`invalid Core RSS sample: ${output}`);
  const units = Number(output.trim());
  if (!Number.isSafeInteger(units) || units < 0) throw new Error(`invalid Core RSS sample: ${output}`);
  return units * invocation.multiplier;
}
