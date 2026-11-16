import type { CoreServiceKind } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { ProcessDirectoryLockDurability } from './process-directory-lock.js';
import type { StableLauncherTransition } from './stable-launcher-store.js';

type LauncherControl = InstallationLifecyclePayload['launcherControl'];
type PortableRestoreActivationPhase = 'PREPARED' | 'ACTIVATING' | 'RESTART_VERIFYING';

function baselineDurability(loaded: Partial<ProcessDirectoryLockDurability>): ProcessDirectoryLockDurability {
  if (
    typeof loaded.createFileIfMissingOrExact !== 'function' ||
    typeof loaded.lockRegularFile !== 'function' ||
    typeof loaded.syncDirectory !== 'function' ||
    typeof loaded.syncRegularFile !== 'function' ||
    typeof loaded.describeDirectory !== 'function' ||
    typeof loaded.describeOwnerOnlyRegularFile !== 'function' ||
    typeof loaded.openOwnerOnlyRegularFile !== 'function' ||
    typeof loaded.ownerOnlyDirectoryEntries !== 'function' ||
    typeof loaded.removeOwnerOnlyArtifactRegularFile !== 'function' ||
    typeof loaded.removeOwnerOnlyDirectory !== 'function' ||
    typeof loaded.createOwnerOnlyDirectory !== 'function' ||
    typeof loaded.createOwnerOnlyRegularFile !== 'function'
  ) {
    throw new Error('STABLE_LAUNCHER_NATIVE_DURABILITY_INVALID');
  }
  return {
    createFileIfMissingOrExact: (path, content, ...parentIdentity) => loaded.createFileIfMissingOrExact!(path, content, ...parentIdentity),
    lockRegularFile: (path, expectedContent) => loaded.lockRegularFile!(path, expectedContent),
    syncDirectory: (path) => loaded.syncDirectory!(path),
    syncRegularFile: (path) => loaded.syncRegularFile!(path),
    describeDirectory: (...args) => loaded.describeDirectory!(...args),
    describeOwnerOnlyRegularFile: (...args) => loaded.describeOwnerOnlyRegularFile!(...args),
    openOwnerOnlyRegularFile: (...args) => loaded.openOwnerOnlyRegularFile!(...args),
    ownerOnlyDirectoryEntries: (...args) => loaded.ownerOnlyDirectoryEntries!(...args),
    removeOwnerOnlyArtifactRegularFile: (...args) => loaded.removeOwnerOnlyArtifactRegularFile!(...args),
    removeOwnerOnlyDirectory: (...args) => loaded.removeOwnerOnlyDirectory!(...args),
    createOwnerOnlyDirectory: (...args) => loaded.createOwnerOnlyDirectory!(...args),
    createOwnerOnlyRegularFile: (...args) => loaded.createOwnerOnlyRegularFile!(...args),
  };
}

export interface StableLauncherPlatformPolicy {
  assertAllocationReexecutionAvailable(host?: { readonly platform: NodeJS.Platform; readonly execve?: unknown }): void;
  nativeDurability(loaded: Partial<ProcessDirectoryLockDurability>): ProcessDirectoryLockDurability;
  preparedTransition(control: LauncherControl): StableLauncherTransition;
  releaseBatonAfterLaunch(failed: boolean): boolean;
  nextPortableRestoreActivationPhase(phase: Exclude<PortableRestoreActivationPhase, 'RESTART_VERIFYING'>): PortableRestoreActivationPhase;
}

export const baselineStableLauncherPlatformPolicy: StableLauncherPlatformPolicy = Object.freeze({
  assertAllocationReexecutionAvailable: (host = process) => {
    if (host.platform !== 'darwin' || typeof host.execve !== 'function') throw new Error('STABLE_LAUNCHER_EXEC_UNAVAILABLE');
  },
  nativeDurability: baselineDurability,
  preparedTransition: () => 'ADVANCE_PREPARED',
  releaseBatonAfterLaunch: () => true,
  nextPortableRestoreActivationPhase: (phase: Exclude<PortableRestoreActivationPhase, 'RESTART_VERIFYING'>) =>
    phase === 'PREPARED' ? 'ACTIVATING' : 'RESTART_VERIFYING',
});

export const windowsStableLauncherPlatformPolicy: StableLauncherPlatformPolicy = Object.freeze({
  assertAllocationReexecutionAvailable: () => {
    throw new Error('STABLE_LAUNCHER_EXEC_UNAVAILABLE');
  },
  nativeDurability: (loaded: Partial<ProcessDirectoryLockDurability>) => {
    const durability = baselineDurability(loaded);
    if (typeof loaded.windowsProcessIdentity !== 'function') {
      throw new Error('STABLE_LAUNCHER_WINDOWS_PROCESS_IDENTITY_INVALID');
    }
    return { ...durability, windowsProcessIdentity: (pid: number) => loaded.windowsProcessIdentity!(pid) };
  },
  preparedTransition: (control: LauncherControl) =>
    control.operationControl?.kindToken === 'PORTABLE_RESTORE_ACTIVATION' ? 'ACTIVATE_PREPARED_TARGET_WINDOWS' : 'ADVANCE_PREPARED',
  releaseBatonAfterLaunch: (failed: boolean) => !failed,
  nextPortableRestoreActivationPhase: () => 'RESTART_VERIFYING',
});

export function stableLauncherPlatformPolicyForPair(platform: 'darwin' | 'win32'): StableLauncherPlatformPolicy {
  return platform === 'win32' ? windowsStableLauncherPlatformPolicy : baselineStableLauncherPlatformPolicy;
}

export function stableLauncherPlatformPolicyForService(serviceKind: CoreServiceKind): StableLauncherPlatformPolicy {
  return serviceKind === 'windows-task' ? windowsStableLauncherPlatformPolicy : baselineStableLauncherPlatformPolicy;
}
