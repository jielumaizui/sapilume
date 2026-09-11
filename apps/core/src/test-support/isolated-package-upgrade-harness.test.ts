import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from './isolated-package-upgrade-harness.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'isolated upgrade fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('isolated package upgrade harness', () => {
  it('uses a same-process random 128-bit token and rejects path escape before mutation', async () => {
    const first = mkdtempSync(join(tmpdir(), 'sapilume-isolation-token-a-'));
    if (process.platform === 'win32') roots.push(first);
    const second = mkdtempSync(join(tmpdir(), 'sapilume-isolation-token-b-'));
    if (process.platform === 'win32') roots.push(second);
    else roots.push(first, second);
    const firstToken = isolatedPackageUpgradeToken(first);
    const secondToken = isolatedPackageUpgradeToken(second);
    expect(firstToken).toMatch(/^[A-Za-z0-9_-]{22}$/u);
    expect(secondToken).not.toBe(firstToken);
    const minimal = {
      isolationRoot: first,
      isolationToken: 'invalid-token',
    } as unknown as Parameters<typeof runIsolatedPackageUpgrade>[0];
    await expect(runIsolatedPackageUpgrade(minimal)).rejects.toThrow('ISOLATED_PACKAGE_UPGRADE_TOKEN_INVALID');
    const escaped = {
      ...minimal,
      isolationToken: firstToken,
      store: { path: join(second, 'installation-lifecycle.json') },
      packagePath: join(first, 'package.sapkg'),
      operationsRoot: join(first, 'operations'),
      executableGenerationsRoot: join(first, 'executable'),
      dataGenerationsRoot: join(first, 'data'),
      backupRoot: join(first, 'backups'),
      isolatedTempRoot: join(first, 'temp'),
    } as unknown as Parameters<typeof runIsolatedPackageUpgrade>[0];
    await expect(runIsolatedPackageUpgrade(escaped)).rejects.toThrow('ISOLATED_PACKAGE_UPGRADE_PATH_ESCAPE');
    if (process.platform === 'win32') {
      await expect(runIsolatedPackageUpgrade(minimal, 'resume-rollback')).rejects.toThrow('ISOLATED_PACKAGE_UPGRADE_TOKEN_INVALID');
      await expect(runIsolatedPackageUpgrade(escaped, 'resume-rollback')).rejects.toThrow('ISOLATED_PACKAGE_UPGRADE_PATH_ESCAPE');
    }
  });
});
