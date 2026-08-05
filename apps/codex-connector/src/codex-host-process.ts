import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import {
  canonicalProcessStartMarker,
  type HostProcessIdentity,
} from '@sapilume/contracts/connector-contract';

const PROCESS_PROBE_TIMEOUT_MS = 1000;

export interface ProcessRecord {
  readonly pid: number;
  readonly parentPid: number;
  readonly startedAt: string;
  readonly commandName: string;
}

export type ProcessRecordReader = (pid: number) => ProcessRecord | null;

export function readProcessRecord(pid: number): ProcessRecord | null {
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
): HostProcessIdentity | null {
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

export function readCodexHostProcessIdentity(): HostProcessIdentity | null {
  return resolveCodexHostProcessIdentity(process.ppid, readProcessRecord);
}
