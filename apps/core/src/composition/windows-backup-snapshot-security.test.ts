import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { afterEach, describe, expect, it } from 'vitest';
import { windowsBackupSnapshotSecurity } from './windows-backup-snapshot-security.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe.runIf(process.platform === 'win32')('Windows rollback snapshot security', () => {
  it('seals and verifies one closed snapshot through the native DACL owner', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-rollback-security-'));
    roots.push(root);
    const snapshot = join(root, 'snapshot.db');
    writeFileSync(snapshot, 'closed');

    windowsBackupSnapshotSecurity.finalizeClosedSnapshot(snapshot);

    expect(() => assertWindowsOwnerOnlyPath(snapshot, false)).not.toThrow();
  });
});
