import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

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
    });
    if (result.error !== undefined || result.status !== 0) throw new Error(result.error?.message ?? (result.stderr.trim() || 'Windows child RSS query failed'));
    return parseWindowsChildProcessMemory(result.stdout, commandFragment);
  }
  const result = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' });
  if (result.error !== undefined || result.status !== 0) throw new Error(result.error?.message ?? (result.stderr.trim() || 'ps failed'));
  return parsePosixChildren(result.stdout, parentPid, commandFragment);
}

export async function residentBytes(pid: number): Promise<number> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid RSS process id');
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
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve(Buffer.concat(stdout).toString('utf8')) : reject(new Error(Buffer.concat(stderr).toString('utf8') || `RSS query exited ${code}`)),
    );
  });
  const units = Number(output.trim());
  if (!Number.isSafeInteger(units) || units < 0) throw new Error(`invalid Core RSS sample: ${output}`);
  return units * invocation.multiplier;
}
