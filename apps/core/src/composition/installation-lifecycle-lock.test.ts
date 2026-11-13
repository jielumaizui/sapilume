import { closeSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupAndRethrow, productionResourceCleanupPolicy, runAllCleanups } from '../support/resource-cleanup.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { acquireInstallationLifecycleLock, InstallationLifecycleInProgress } from './installation-lifecycle-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'lifecycle lock fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('shared installation lifecycle lock', () => {
  it.each(['managed', 'unmanaged'])('excludes an inherited %s runtime before installer mutation and releases its own baton after refusal', (kind) => {
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-child-'), roots);
    const control = join(root, 'control'),
      runtime = kind === 'managed' ? join(control, 'runtime') : root;
    mkdirSync(runtime, { recursive: true });
    const path = join(runtime, 'capability-runtime.fence');
    const fd = secureNativeFiles.acquireProcessFence(path)!;
    try {
      expect(() => acquireInstallationLifecycleLock(control, 'INSTALLER', nativeLockDurability)).toThrow('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
      expect(existsSync(join(control, 'installation-lifecycle.lock'))).toBe(false);
      expect(readFileSync(path).byteLength).toBe(0);
    } finally {
      closeSync(fd);
    }
    const baton = acquireInstallationLifecycleLock(control, 'INSTALLER', nativeLockDurability);
    baton.release();
    expect(readFileSync(path).byteLength).toBe(0);
  });
  it('borrows only the exact held root capability and leaves it owned by the legacy caller', () => {
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-borrow-'), roots);
    const core = acquireCoreInstanceLock(root);
    try {
      const baton = acquireInstallationLifecycleLock(join(root, 'control'), 'INSTALLER', nativeLockDurability, core.arbitration);
      baton.release();
      expect(core.isHeld()).toBe(true);
      expect(core.arbitration.isHeld()).toBe(true);
      expect(() => acquireInstallationLifecycleLock(join(root, 'different-root', 'control'), 'INSTALLER', nativeLockDurability, core.arbitration)).toThrow(
        'another canonical directory',
      );
      expect(existsSync(join(root, 'different-root'))).toBe(false);
    } finally {
      core.release();
    }
  });

  it('proves both exact administrative objects while rejecting foreign files and a replaced arbitration path', () => {
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-administrative-'), roots);
    const control = join(root, 'control');
    mkdirSync(control, { mode: 0o700 });
    const baton = acquireInstallationLifecycleLock(control, 'INSTALLER', nativeLockDurability);
    try {
      baton.assertOnlyAdministrativeEntries();
      const foreign = join(control, 'foreign');
      writeFileSync(foreign, 'preserve');
      expect(() => baton.assertOnlyAdministrativeEntries()).toThrow('non-administrative');
      expect(readFileSync(foreign, 'utf8')).toBe('preserve');
      rmSync(foreign);
      baton.assertOnlyAdministrativeEntries();
      const path = join(control, 'installation-lifecycle.lock.arbitration');
      renameSync(path, `${path}.retained`);
      writeFileSync(path, 'SAPILUME_PROCESS_DIRECTORY_LOCK_ARBITRATION_V1\n', { mode: 0o600 });
      expect(() => baton.assertOnlyAdministrativeEntries()).toThrow('held arbitration identity or bytes changed');
    } finally {
      baton.release();
    }
  });

  it('serializes Core and installer through one control-root owner', () => {
    const installationRoot = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-lock-'), roots);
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
    const installationRoot = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-lock-adverse-'), roots);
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
