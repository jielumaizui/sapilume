import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { canonicalProcessStartMarker } from '@sapilume/contracts/codex-connector-extension-contract';
import {
  ProcessStartMarkerProbeFailed,
  type ProcessStartMarkerProbe,
} from '../codex-session-end-watcher.js';

const WINDOWS_PROCESS_MARKER_SCRIPT = Buffer.from(`
$ErrorActionPreference = 'Stop'
$requestedProcessIds = @((ConvertFrom-Json $env:SAPILUME_PROCESS_IDS_JSON))
$records = @()
foreach ($requestedProcessId in $requestedProcessIds) {
  $processRecord = Get-CimInstance Win32_Process -Filter "ProcessId = $requestedProcessId"
  if ($null -ne $processRecord) {
    $records += [pscustomobject]@{
      pid = [int64]$processRecord.ProcessId
      startedAt = $processRecord.CreationDate.ToUniversalTime().ToString('O', [Globalization.CultureInfo]::InvariantCulture)
    }
  }
}
ConvertTo-Json -InputObject @($records) -Compress
`, 'utf16le').toString('base64');
const WINDOWS_PID_MAX = 0xffff_ffff;

interface WindowsProcessMarker {
  readonly pid: number;
  readonly startedAt: string;
}

export function parseWindowsProcessMarkers(output: string): ReadonlyMap<number, string> {
  const value = JSON.parse(output) as unknown;
  if (!Array.isArray(value)) throw new Error('WINDOWS_PROCESS_MARKERS_INVALID');
  const markers = new Map<number, string>();
  for (const item of value) {
    if (typeof item !== 'object' || item === null) {
      throw new Error('WINDOWS_PROCESS_MARKER_INVALID');
    }
    const { pid, startedAt } = item as Partial<WindowsProcessMarker>;
    const marker = typeof startedAt === 'string'
      ? canonicalProcessStartMarker(startedAt)
      : '';
    if (!Number.isInteger(pid) || (pid ?? 0) < 2 || (pid ?? 0) > WINDOWS_PID_MAX ||
      marker.length === 0) {
      throw new Error('WINDOWS_PROCESS_MARKER_INVALID');
    }
    if (markers.has(pid!)) throw new Error('WINDOWS_PROCESS_MARKER_DUPLICATE');
    markers.set(pid!, marker);
  }
  return markers;
}

export class WindowsProcessStartMarkerProbe implements ProcessStartMarkerProbe {
  constructor(
    private readonly timeoutMs: number,
    private readonly systemRoot: string = process.env['SystemRoot'] ?? 'C:\\Windows',
  ) {}

  readStartMarkers(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
    const requested = [...new Set(pids)];
    if (requested.length === 0) return Promise.resolve(new Map());
    if (requested.some((pid) => !Number.isInteger(pid) || pid < 2 || pid > WINDOWS_PID_MAX)) {
      return Promise.reject(new ProcessStartMarkerProbeFailed('invalid process id'));
    }
    return new Promise((resolve, reject) => {
      execFile(
        join(
          this.systemRoot,
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe',
        ),
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          WINDOWS_PROCESS_MARKER_SCRIPT,
        ],
        {
          env: {
            ...process.env,
            SAPILUME_PROCESS_IDS_JSON: JSON.stringify(requested),
          },
          timeout: this.timeoutMs,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error !== null) {
            reject(new ProcessStartMarkerProbeFailed(error));
            return;
          }
          try {
            resolve(parseWindowsProcessMarkers(stdout));
          } catch (parseError) {
            reject(new ProcessStartMarkerProbeFailed(parseError));
          }
        },
      );
    });
  }
}
