import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInstallLayout } from './install-layout.js';
import { materializeLegacyManagedOutputs } from './legacy-managed-output-materializer.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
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
});
