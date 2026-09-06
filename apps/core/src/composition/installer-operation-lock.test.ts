import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireInstallerOperationLock, InstallerOperationInProgress } from './installer-operation-lock.js';

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('installer operation lock', () => {
  it('uses the shared arbitration owner for the complete lease lifetime', () => {
    const container = mkdtempSync(join(tmpdir(), 'sapilume-installer-lock-'));
    roots.push(container);
    const dataDir = join(container, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    const first = acquireInstallerOperationLock(dataDir);

    expect(() => acquireInstallerOperationLock(dataDir)).toThrow(InstallerOperationInProgress);
    expect(existsSync(join(dataDir, '.sapilume-installer.lock'))).toBe(true);
    first.release();

    const second = acquireInstallerOperationLock(dataDir);
    second.release();
    expect(existsSync(join(dataDir, '.sapilume-installer.lock'))).toBe(false);
  });
});
