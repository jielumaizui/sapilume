import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import {
  canonicalProcessStartMarker,
  type CodexHostProcessIdentity,
} from '@sapilume/contracts/codex-connector-extension-contract';

const PROCESS_PROBE_TIMEOUT_MS = 1000;
const WINDOWS_PROCESS_RECORD_SCRIPT = Buffer.from(`
$ErrorActionPreference = 'Stop'
$requestedProcessId = [int64]$env:SAPILUME_PROCESS_ID
$processRecord = Get-CimInstance Win32_Process -Filter "ProcessId = $requestedProcessId"
if ($null -eq $processRecord) { exit 3 }
[pscustomobject]@{
  pid = [int64]$processRecord.ProcessId
  parentPid = [int64]$processRecord.ParentProcessId
  startedAt = $processRecord.CreationDate.ToUniversalTime().ToString('O', [Globalization.CultureInfo]::InvariantCulture)
  commandName = if ($null -ne $processRecord.ExecutablePath) { $processRecord.ExecutablePath } else { $processRecord.Name }
} | ConvertTo-Json -Compress
`, 'utf16le').toString('base64');

export interface ProcessRecord {
  readonly pid: number;
  readonly parentPid: number;
  readonly startedAt: string;
  readonly commandName: string;
}

export type ProcessRecordReader = (pid: number) => ProcessRecord | null;

function readPosixProcessRecord(pid: number): ProcessRecord | null {
  if (!Number.isInteger(pid) || pid < 2) return null;
  try {
    const output = execFileSync(
      '/bin/ps',
      ['-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm=', '-p', String(pid)],
      {
        encoding: 'utf8',
        timeout: PROCESS_PROBE_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    const fields = output.split(/\s+/);
    if (fields.length < 8) return null;
    const observedPid = Number(fields[0]);
    const parentPid = Number(fields[1]);
    if (observedPid !== pid || !Number.isInteger(parentPid) || parentPid < 1) return null;
    const startedAt = canonicalProcessStartMarker(fields.slice(2, 7).join(' '));
    const commandName = fields.slice(7).join(' ');
    if (startedAt.length === 0 || commandName.length === 0) return null;
    return { pid, parentPid, startedAt, commandName };
  } catch {
    return null;
  }
}

export function parseWindowsProcessRecord(output: string, requestedPid: number): ProcessRecord {
  const value = JSON.parse(output) as unknown;
  if (typeof value !== 'object' || value === null) {
    throw new Error('WINDOWS_PROCESS_RECORD_INVALID');
  }
  const { pid, parentPid, startedAt, commandName } = value as Partial<ProcessRecord>;
  const marker = typeof startedAt === 'string'
    ? canonicalProcessStartMarker(startedAt)
    : '';
  if (
    pid !== requestedPid ||
    !Number.isInteger(parentPid) ||
    (parentPid ?? 0) < 1 ||
    marker.length === 0 ||
    typeof commandName !== 'string' ||
    commandName.length === 0
  ) {
    throw new Error('WINDOWS_PROCESS_RECORD_INVALID');
  }
  return { pid, parentPid: parentPid!, startedAt: marker, commandName };
}

function readWindowsProcessRecord(pid: number): ProcessRecord | null {
  try {
    const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
    const output = execFileSync(
      `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        WINDOWS_PROCESS_RECORD_SCRIPT,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, SAPILUME_PROCESS_ID: String(pid) },
        timeout: PROCESS_PROBE_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return parseWindowsProcessRecord(output, pid);
  } catch {
    return null;
  }
}

export function readProcessRecord(pid: number): ProcessRecord | null {
  if (!Number.isInteger(pid) || pid < 2) return null;
  return process.platform === 'win32'
    ? readWindowsProcessRecord(pid)
    : readPosixProcessRecord(pid);
}

function isCodexExecutable(commandName: string): boolean {
  const executable = basename(commandName).toLocaleLowerCase('en-US');
  return /^codex(?:$|[-_.])/.test(executable);
}

/**
 * Codex 0.146 starts each command Hook as `SHELL -lc <handler>`. A shell may
 * either remain as the bridge's parent or `exec` its final command and be
 * replaced by the bridge, making Codex the direct parent. We positively
 * identify either topology from process metadata only (never argv, which may
 * contain the user's prompt) and require the selected host to be Codex.
 */
export function resolveCodexHostProcessIdentity(
  bridgeParentPid: number,
  readProcess: ProcessRecordReader,
): CodexHostProcessIdentity | null {
  const parent = readProcess(bridgeParentPid);
  if (parent === null) return null;
  if (isCodexExecutable(parent.commandName)) {
    return { pid: parent.pid, startedAt: parent.startedAt };
  }
  if (parent.parentPid < 2) return null;
  const host = readProcess(parent.parentPid);
  if (host === null || !isCodexExecutable(host.commandName)) return null;
  return { pid: host.pid, startedAt: host.startedAt };
}

export function readCodexHostProcessIdentity(): CodexHostProcessIdentity | null {
  return resolveCodexHostProcessIdentity(process.ppid, readProcessRecord);
}
