import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireInstallationLifecycleLock, InstallationLifecycleInProgress } from './installation-lifecycle-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { cleanupAndRethrow, runAllCleanups, productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'lifecycle lock fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('shared installation lifecycle lock', () => {
  it('serializes Core and installer through one control-root owner', () => {
    const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-lock-'));
    roots.push(installationRoot);
    const controlRoot = join(installationRoot, 'control');
    mkdirSync(controlRoot, { mode: 0o700 });
    const core = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
    try {
      expect(() => acquireInstallationLifecycleLock(controlRoot, 'INSTALLER', nativeLockDurability)).toThrow(InstallationLifecycleInProgress);
      expect(existsSync(join(controlRoot, 'installation-lifecycle.lock'))).toBe(true);
    } finally {
      core.release();
    }
    const installer = acquireInstallationLifecycleLock(controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      expect(installer.isHeld()).toBe(true);
    } finally {
      installer.release();
    }
    expect(existsSync(join(controlRoot, 'installation-lifecycle.lock'))).toBe(false);
  });

  it('rejects an ownerless directory and revalidates a baton against its exact owner record', () => {
    const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-lock-adverse-'));
    roots.push(installationRoot);
    const controlRoot = join(installationRoot, 'control');
    const lockRoot = join(controlRoot, 'installation-lifecycle.lock');
    mkdirSync(controlRoot, { mode: 0o700 });
    mkdirSync(lockRoot, { mode: 0o700 });
    expect(() => acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability)).toThrow('owner record cannot be verified');
    rmSync(lockRoot, { recursive: true });

    const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
    const ownerPath = join(lockRoot, 'owner.json');
    const original = readFileSync(ownerPath);
    const cleanup = [() => writeFileSync(ownerPath, original, { mode: 0o600 }), () => baton.release()];
    try {
      writeFileSync(ownerPath, '{}', { mode: 0o600 });
      expect(() => baton.isHeld()).toThrow('exact lock-owner contract');
    } catch (error) {
      cleanupAndRethrow(error, 'lock-owner rejection and fixture release failed', cleanup);
    }
    runAllCleanups('exact lock-owner fixture restoration and release failed', cleanup);
    expect(existsSync(lockRoot)).toBe(false);
  });
});
