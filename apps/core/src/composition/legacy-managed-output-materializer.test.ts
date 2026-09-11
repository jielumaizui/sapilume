import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInstallLayout } from './install-layout.js';
import { materializeLegacyManagedOutputs } from './legacy-managed-output-materializer.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('legacy managed output materializer', () => {
  it('freezes and copies only verified backups and export-tree regular files', async () => {
    const legacy = mkdtempSync(join(tmpdir(), 'sapilume-legacy-managed-'));
    roots.push(legacy);
    chmodSync(legacy, 0o700);
    mkdirSync(join(legacy, 'backups'), { mode: 0o700 });
    mkdirSync(join(legacy, 'exports', 'export-1'), { recursive: true, mode: 0o700 });
    writeFileSync(join(legacy, 'backups', 'one.sapbk'), 'backup', { mode: 0o600 });
    writeFileSync(join(legacy, 'exports', 'export-1', 'index.md'), 'export', { mode: 0o600 });
    const target = mkdtempSync(join(tmpdir(), 'sapilume-target-managed-'));
    roots.push(target);
    chmodSync(target, 0o700);
    const layout = resolveInstallLayout({ HOME: target }, target);
    const verified: string[] = [];

    const result = await materializeLegacyManagedOutputs({
      layout,
      legacyRoot: legacy,
      platform: 'darwin',
      verifyBackup: async (path) => {
        verified.push(path);
      },
    });

    expect(verified).toEqual([join(legacy, 'backups', 'one.sapbk')]);
    expect(result.inventory.files.map(({ path }) => path)).toEqual(['backups/one.sapbk', 'exports/export-1/index.md']);
    expect(readFileSync(join(layout.managedBackupRoot, 'one.sapbk'), 'utf8')).toBe('backup');
    expect(readFileSync(join(layout.managedExportRoot, 'export-1', 'index.md'), 'utf8')).toBe('export');
  });

  it('publishes both managed owner roots through the copy session when the legacy trees are empty', async () => {
    const legacy = mkdtempSync(join(tmpdir(), 'sapilume-legacy-managed-'));
    const target = mkdtempSync(join(tmpdir(), 'sapilume-target-managed-'));
    roots.push(legacy, target);
    chmodSync(legacy, 0o700);
    chmodSync(target, 0o700);
    const layout = resolveInstallLayout({ HOME: target }, target);

    const result = await materializeLegacyManagedOutputs({
      layout,
      legacyRoot: legacy,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      verifyBackup: async () => {
        throw new Error('empty managed output unexpectedly requested backup verification');
      },
    });

    expect(result.inventory.files).toEqual([]);
    expect(readdirSync(join(layout.installationRoot, 'managed')).sort()).toEqual(['backups', 'exports']);
    if (process.platform === 'win32') {
      expect(() => assertWindowsOwnerOnlyPath(layout.managedBackupRoot, true)).not.toThrow();
      expect(() => assertWindowsOwnerOnlyPath(layout.managedExportRoot, true)).not.toThrow();
    } else {
      expect(statSync(layout.managedBackupRoot).mode & 0o777).toBe(0o700);
      expect(statSync(layout.managedExportRoot).mode & 0o777).toBe(0o700);
    }
  });
});
