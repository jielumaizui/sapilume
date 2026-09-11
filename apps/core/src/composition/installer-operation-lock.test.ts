import { runAllCleanups } from '../support/resource-cleanup.js';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireInstallerOperationLock, InstallerOperationInProgress } from './installer-operation-lock.js';

const roots: string[] = [];
const leases: ReturnType<typeof acquireInstallerOperationLock>[] = [];

afterEach(() => {
  if (process.platform === 'win32') {
    runAllCleanups('lock fixture cleanup failed', [
      ...leases
        .splice(0)
        .reverse()
        .map((lease) => () => lease.release()),
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
    return;
  }
  leases.length = 0;
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('installer operation lock', () => {
  it('uses the shared arbitration owner for the complete lease lifetime', () => {
    const container = mkdtempSync(join(tmpdir(), 'sapilume-installer-lock-'));
    roots.push(container);
    const dataDir = join(container, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    const first = acquireInstallerOperationLock(dataDir);
    leases.push(first);

    expect(() => leases.push(acquireInstallerOperationLock(dataDir))).toThrow(InstallerOperationInProgress);
    expect(existsSync(join(dataDir, '.sapilume-installer.lock'))).toBe(true);
    first.release();

    const second = acquireInstallerOperationLock(dataDir);
    leases.push(second);
    second.release();
    expect(existsSync(join(dataDir, '.sapilume-installer.lock'))).toBe(false);
  });
});
