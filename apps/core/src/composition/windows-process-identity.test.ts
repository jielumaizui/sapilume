import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';
import { acquireCoreInstanceLock, CoreInstanceLockInvalid } from './core-instance-lock.js';
import { acquireInstallationLifecycleLock, InstallationLifecycleLockInvalid } from './installation-lifecycle-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { acquireProcessDirectoryLock } from './process-directory-lock.js';

const roots: string[] = [];
const processes = new TestProcessResourceOwner();

afterEach(() => processes.close());

afterEach(() => {
  runAllCleanups(
    'Windows process identity fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

/**
 * The retired production owner, kept in this Windows-only test as the
 * migration equivalence oracle. Production code must never spawn PowerShell.
 */
function cimOracleProcessIdentity(pid: number): string | null {
  const query = [
    "$process = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $env:SAPILUME_LOCK_PID) -ErrorAction SilentlyContinue;",
    'if ($null -eq $process) { exit 3 };',
    "[Console]::Out.Write($process.CreationDate.ToUniversalTime().ToString('O'))",
  ].join(' ');
  const result = spawnSync(
    join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
    { encoding: 'utf8', env: { ...process.env, SAPILUME_LOCK_PID: String(pid) }, windowsHide: true, timeout: 5_000 },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status === 3) return null;
  if (result.status !== 0) throw new Error(`CIM process identity query failed: ${result.status}: ${result.stderr}`);
  const identity = result.stdout.trim();
  return identity.length > 0 ? identity : null;
}

describe.skipIf(process.platform !== 'win32')('Windows native process identity', () => {
  it('matches the retired CIM oracle byte-for-byte for the current process', () => {
    const identity = secureNativeFiles.windowsProcessIdentity(process.pid);
    expect(identity).not.toBeNull();
    expect(identity).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u);
    expect(identity).toBe(cimOracleProcessIdentity(process.pid));
  });

  it('returns one atomic native process record without command-line content', () => {
    expect(secureNativeFiles.windowsProcessRecord(process.pid)).toEqual({
      pid: process.pid,
      parentPid: process.ppid,
      startedAt: secureNativeFiles.windowsProcessIdentity(process.pid),
      commandName: process.execPath,
    });
  });

  it('matches the retired CIM oracle byte-for-byte for a live child process', async () => {
    const child = processes.trackChild(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' }));
    expect(child.pid).toBeTypeOf('number');
    expect(secureNativeFiles.windowsProcessIdentity(child.pid!)).toBe(cimOracleProcessIdentity(child.pid!));
    await processes.stopChild(child);
  });

  it('returns one identical identity across repeated native queries', () => {
    const first = secureNativeFiles.windowsProcessIdentity(process.pid);
    expect(first).not.toBeNull();
    for (let round = 0; round < 5; round += 1) {
      expect(secureNativeFiles.windowsProcessIdentity(process.pid)).toBe(first);
    }
  });

  it('returns null for an exited child process instead of a stale identity', () => {
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', timeout: 5_000 });
    expect(exited.status).toBe(0);
    expect(secureNativeFiles.windowsProcessIdentity(exited.pid)).toBeNull();
    expect(secureNativeFiles.windowsProcessRecord(exited.pid)).toBeNull();
  });

  it('returns null for a child that exited with the real exit code 259', () => {
    // 259 is STILL_ACTIVE as a sentinel, but it is also a legitimate real exit
    // code; liveness must come from the waitable handle, never the exit code.
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(259)'], { stdio: 'ignore', timeout: 5_000 });
    expect(exited.status).toBe(259);
    expect(secureNativeFiles.windowsProcessIdentity(exited.pid)).toBeNull();
    expect(secureNativeFiles.windowsProcessRecord(exited.pid)).toBeNull();
  });

  it('rejects non-DWORD process ids instead of truncating into another pid', () => {
    for (const pid of [0, -1, 1.5, 4294967296, Number.NaN]) {
      expect(() => secureNativeFiles.windowsProcessIdentity(pid)).toThrow(/DWORD process id/u);
      expect(() => secureNativeFiles.windowsProcessRecord(pid)).toThrow(/DWORD process id/u);
    }
  });

  // A persisted owner record whose pid overflows a DWORD must fail at the
  // lock-contract boundary with the policy typed error, never leak the native
  // argument error, and never let the stale-owner arbitration delete it.
  function plantForeignOwner(dir: string, lockDirectoryName: string): string {
    const lockDir = join(dir, lockDirectoryName);
    mkdirSync(lockDir, { recursive: true });
    const ownerPath = join(lockDir, 'owner.json');
    writeFileSync(
      ownerPath,
      JSON.stringify({ pid: 4294967296, token: randomUUID(), acquiredAtMs: 1, processIdentity: '2026-01-01T00:00:00.0000000Z' }),
      'utf8',
    );
    return ownerPath;
  }

  function expectOwnerPreserved(ownerPath: string): void {
    expect(existsSync(ownerPath)).toBe(true);
    expect(JSON.parse(readFileSync(ownerPath, 'utf8'))).toMatchObject({ pid: 4294967296 });
  }

  it('maps a non-DWORD pid in the Core lock owner record to CoreInstanceLockInvalid', () => {
    const dir = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-core-lock-dword-'), roots);
    const ownerPath = plantForeignOwner(dir, '.sapilume-core.lock');

    expect(() => acquireCoreInstanceLock(dir)).toThrow(CoreInstanceLockInvalid);
    expect(() => acquireCoreInstanceLock(dir)).not.toThrow(/CONNECTOR_PATH_INVALID/u);
    expectOwnerPreserved(ownerPath);
  });

  it('maps a non-DWORD pid in the lifecycle lock owner record to InstallationLifecycleLockInvalid', () => {
    const dir = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-lock-dword-'), roots);
    const ownerPath = plantForeignOwner(dir, 'installation-lifecycle.lock');

    expect(() => acquireInstallationLifecycleLock(dir, 'CORE', nativeLockDurability)).toThrow(InstallationLifecycleLockInvalid);
    expect(() => acquireInstallationLifecycleLock(dir, 'CORE', nativeLockDurability)).not.toThrow(/CONNECTOR_PATH_INVALID/u);
    expectOwnerPreserved(ownerPath);
  });

  it('binds the process lock owner record to the exact native identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-windows-lock-identity-'));
    roots.push(dir);
    const lock = acquireProcessDirectoryLock(
      dir,
      {
        lockDirectoryName: 'probe.lock',
        inProgress: (path, pid) => new Error(`in progress at ${path} held by ${pid ?? 'unknown'}`),
        invalid: (path, detail) => new Error(`invalid ${path}: ${detail}`),
      },
      nativeLockDurability,
    );
    try {
      const owner = JSON.parse(readFileSync(join(dir, 'probe.lock', 'owner.json'), 'utf8')) as { processIdentity: string };
      expect(owner.processIdentity).toBe(secureNativeFiles.windowsProcessIdentity(process.pid));
    } finally {
      lock.release();
    }
  });
});
