import { expect, it, vi } from 'vitest';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { readDirectoryFileAtCut } from '../modules/source-evidence/source-directory-scan-fs.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { baselineDatabasePhysicalFiles } from './backup-restore.js';
import {
  baselineCoreRuntimePlatformPolicy,
  coreRuntimePlatformPolicyFor,
  macOSCoreRuntimePlatformPolicy,
  windowsCoreRuntimePlatformPolicy,
} from './core-runtime-platform-policy.js';
import type { CoreStack } from './core-stack.js';
import {
  baselineDatabaseSwitchPlatformPolicy,
  databaseSwitchPlatformPolicyFor,
  windowsDatabasePhysicalFiles,
  windowsDatabaseSwitchPlatformPolicy,
} from './database-switch-platform-policy.js';
import { baselinePortableArchivePlatformPolicy, windowsPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import type { ProcessDirectoryLockDurability } from './process-directory-lock.js';
import {
  baselineStableLauncherPlatformPolicy,
  type StableLauncherPlatformPolicy,
  stableLauncherPlatformPolicyForPair,
  stableLauncherPlatformPolicyForService,
  windowsStableLauncherPlatformPolicy,
} from './stable-launcher-platform-policy.js';

it('selects all runtime and switch owners from explicit platform identities', () => {
  expect(coreRuntimePlatformPolicyFor('windows')).toBe(windowsCoreRuntimePlatformPolicy);
  expect(coreRuntimePlatformPolicyFor('macos')).toBe(macOSCoreRuntimePlatformPolicy);
  expect(coreRuntimePlatformPolicyFor('darwin')).toBe(macOSCoreRuntimePlatformPolicy);
  expect(coreRuntimePlatformPolicyFor('fake')).toBe(baselineCoreRuntimePlatformPolicy);
  expect(baselineCoreRuntimePlatformPolicy.portableArchive).toBe(baselinePortableArchivePlatformPolicy);
  expect(windowsCoreRuntimePlatformPolicy.portableArchive).toBe(windowsPortableArchivePlatformPolicy);
  expect(databaseSwitchPlatformPolicyFor('windows')).toBe(windowsDatabaseSwitchPlatformPolicy);
  expect(databaseSwitchPlatformPolicyFor('win32')).toBe(windowsDatabaseSwitchPlatformPolicy);
  expect(databaseSwitchPlatformPolicyFor('macos')).toBe(baselineDatabaseSwitchPlatformPolicy);
  expect(baselineDatabaseSwitchPlatformPolicy.physicalFiles).toBe(baselineDatabasePhysicalFiles);
  expect(windowsDatabaseSwitchPlatformPolicy.physicalFiles).toBe(windowsDatabasePhysicalFiles);
  expect(baselineDatabasePhysicalFiles.fileSetPaths('sapilume.db')).toEqual(['sapilume.db', 'sapilume.db-wal', 'sapilume.db-shm']);
  expect(windowsDatabasePhysicalFiles.fileSetPaths('sapilume.db')).toEqual(['sapilume.db', 'sapilume.db-wal', 'sapilume.db-shm', 'sapilume.db-journal']);
});

it('keeps database publication baseline by default and requires the typed Windows checkpoint port', () => {
  const checkpointWriteAheadLog = vi.fn();
  const generic = { checkpointWriteAheadLog } as unknown as SqliteDatabase;
  baselineCoreRuntimePlatformPolicy.startDatabasePublication(generic);
  expect(checkpointWriteAheadLog).toHaveBeenCalledOnce();
  expect(() => windowsCoreRuntimePlatformPolicy.startDatabasePublication(generic)).toThrow('WINDOWS_SQLITE_CHECKPOINT_PORT_REQUIRED');
  expect(() => macOSCoreRuntimePlatformPolicy.startDatabasePublication(generic)).toThrow('SQLITE_CHECKPOINT_PORT_REQUIRED');
});

it('binds directory reads to the selected database checkpoint owner and propagates its failure before reading', async () => {
  const generic = {} as SqliteDatabase;
  expect(baselineCoreRuntimePlatformPolicy.createDirectoryFileRead(generic).read).toBe(readDirectoryFileAtCut);
  expect(() => windowsCoreRuntimePlatformPolicy.createDirectoryFileRead(generic)).toThrow('WINDOWS_SQLITE_CHECKPOINT_PORT_REQUIRED');
  const signal = new AbortController().signal;
  for (const generation of ['before-restore', 'after-restore']) {
    const failure = new Error(generation);
    const waitForActiveWriteAheadLogCheckpoint = vi.fn(async () => {
      throw failure;
    });
    const database = {
      enableAutomaticWriteAheadLogCheckpoints: vi.fn(),
      waitForWriteAheadLogCheckpoint: vi.fn(),
      waitForActiveWriteAheadLogCheckpoint,
      drainWriteAheadLogCheckpoint: vi.fn(),
      closeRetiredWriteAheadLog: vi.fn(),
    } as unknown as SqliteDatabase;
    const read = windowsCoreRuntimePlatformPolicy.createDirectoryFileRead(database);
    await expect(
      read.read({
        absolutePath: '',
        get parent(): import('../platform/directory-scan.js').DirectoryScanHandle {
          throw new Error('directory I/O started before checkpoint failure');
        },
        leaf: 'unread.md',
        dev: '0',
        ino: '0',
        byteLength: 0,
        maxBytes: 0,
        mtimeNs: '0',
        ctimeNs: '0',
        deadlineAtMs: Date.now() + 1000,
        signal,
      }),
    ).rejects.toBe(failure);
    expect(waitForActiveWriteAheadLogCheckpoint).toHaveBeenCalledExactlyOnceWith(signal);
  }
});

it('binds the portable snapshot owner to the same runtime platform identity and typed Windows backup port', async () => {
  const backup = vi.fn(async () => undefined);
  const generic = { backup } as unknown as SqliteDatabase;
  const withClaimsSuspended = vi.fn(async <T>(operation: () => Promise<T>) => operation());
  const durableWorkRunner = { withClaimsSuspended } as unknown as DurableWorkRunner;
  const snapshotTarget = {
    path: 'baseline-snapshot.db',
    dev: 1n,
    ino: 2n,
    size: 0,
    mtimeNs: 3n,
    changeNs: 4n,
  };

  await expect(
    baselineCoreRuntimePlatformPolicy.portableArchive.snapshot.capture({
      database: generic,
      durableWorkRunner,
      snapshotPath: 'baseline-snapshot.db',
      snapshotTarget,
    }),
  ).resolves.toBeUndefined();
  expect(backup).toHaveBeenCalledWith('baseline-snapshot.db');
  expect(withClaimsSuspended).not.toHaveBeenCalled();

  await expect(
    windowsCoreRuntimePlatformPolicy.portableArchive.snapshot.capture({
      database: generic,
      durableWorkRunner,
      snapshotPath: 'windows-snapshot.db',
      snapshotTarget: { ...snapshotTarget, path: 'windows-snapshot.db' },
    }),
  ).rejects.toThrow('WINDOWS_SQLITE_BACKUP_PORT_REQUIRED');
  expect(withClaimsSuspended).toHaveBeenCalledOnce();
  expect(backup).toHaveBeenCalledOnce();
});

it('routes pre-composition Windows startup retirement through the canonical unattached owner', async () => {
  const drainWriteAheadLogCheckpoint = vi.fn(async () => undefined);
  const closeRetiredWriteAheadLog = vi.fn(function (this: { isOpen: boolean }) {
    this.isOpen = false;
    return Object.freeze({
      kind: 'WINDOWS_SQLITE_CLOSED_WAL' as const,
      checkpointOutcome: 'DRAINED' as const,
      databasePath: 'test.db',
      writeGeneration: 0n,
      checkpointedWriteGeneration: 0n,
      physicalFiles: Object.freeze([]),
    });
  });
  const database = {
    isOpen: true,
    enableAutomaticWriteAheadLogCheckpoints: vi.fn(),
    waitForWriteAheadLogCheckpoint: vi.fn(async () => undefined),
    waitForActiveWriteAheadLogCheckpoint: vi.fn(async () => undefined),
    drainWriteAheadLogCheckpoint,
    closeRetiredWriteAheadLog,
  } as unknown as SqliteDatabase;
  const stack = {
    db: database,
    stopBackgroundWork: vi.fn(async () => undefined),
    closeForDatabaseReplacement: vi.fn(async () => undefined),
  } as unknown as CoreStack;
  const release = vi.fn();

  await expect(windowsCoreRuntimePlatformPolicy.retireUncomposedStartup(database, { release }, stack)).resolves.toEqual({
    failures: [],
    credentialCleanupSafe: true,
  });
  expect(stack.closeForDatabaseReplacement).toHaveBeenCalledOnce();
  expect(drainWriteAheadLogCheckpoint).not.toHaveBeenCalled();
  expect(closeRetiredWriteAheadLog).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('keeps native durability and prepared transitions inside the stable launcher platform owner', () => {
  const syncDirectory = vi.fn();
  const syncRegularFile = vi.fn();
  const lockRegularFile = vi.fn(() => 1);
  const createFileIfMissingOrExact = vi.fn(() => true);
  const windowsProcessIdentity = vi.fn(() => 'identity');
  const loaded: Partial<ProcessDirectoryLockDurability> = {
    createFileIfMissingOrExact,
    lockRegularFile,
    syncDirectory,
    syncRegularFile,
    windowsProcessIdentity,
    describeDirectory: vi.fn(),
    describeOwnerOnlyRegularFile: vi.fn(),
    openOwnerOnlyRegularFile: vi.fn(),
    ownerOnlyDirectoryEntries: vi.fn(),
    removeOwnerOnlyArtifactRegularFile: vi.fn(),
    removeOwnerOnlyDirectory: vi.fn(),
    createOwnerOnlyDirectory: vi.fn(),
    createOwnerOnlyRegularFile: vi.fn(),
  };

  expect(baselineStableLauncherPlatformPolicy.nativeDurability(loaded).windowsProcessIdentity).toBeUndefined();
  expect(windowsStableLauncherPlatformPolicy.nativeDurability(loaded).windowsProcessIdentity?.(1)).toBe('identity');
  const baselineOnly = { ...loaded };
  delete baselineOnly.windowsProcessIdentity;
  expect(() => windowsStableLauncherPlatformPolicy.nativeDurability(baselineOnly)).toThrow('STABLE_LAUNCHER_WINDOWS_PROCESS_IDENTITY_INVALID');

  type LauncherControl = Parameters<StableLauncherPlatformPolicy['preparedTransition']>[0];
  const portable = { operationControl: { kindToken: 'PORTABLE_RESTORE_ACTIVATION' } } as LauncherControl;
  const install = { operationControl: { kindToken: 'INSTALL' } } as LauncherControl;
  expect(windowsStableLauncherPlatformPolicy.preparedTransition(portable)).toBe('ACTIVATE_PREPARED_TARGET_WINDOWS');
  expect(windowsStableLauncherPlatformPolicy.preparedTransition(install)).toBe('ADVANCE_PREPARED');
  expect(baselineStableLauncherPlatformPolicy.preparedTransition(portable)).toBe('ADVANCE_PREPARED');
  expect(windowsStableLauncherPlatformPolicy.releaseBatonAfterLaunch(true)).toBe(false);
  expect(baselineStableLauncherPlatformPolicy.releaseBatonAfterLaunch(true)).toBe(true);
  expect(windowsStableLauncherPlatformPolicy.nextPortableRestoreActivationPhase('PREPARED')).toBe('RESTART_VERIFYING');
  expect(baselineStableLauncherPlatformPolicy.nextPortableRestoreActivationPhase('PREPARED')).toBe('ACTIVATING');
});

it('selects stable launcher behavior from persisted pair and service identities', () => {
  expect(stableLauncherPlatformPolicyForPair('win32')).toBe(windowsStableLauncherPlatformPolicy);
  expect(stableLauncherPlatformPolicyForPair('darwin')).toBe(baselineStableLauncherPlatformPolicy);
  expect(stableLauncherPlatformPolicyForService('windows-task')).toBe(windowsStableLauncherPlatformPolicy);
  expect(stableLauncherPlatformPolicyForService('macos-launch-agent')).toBe(baselineStableLauncherPlatformPolicy);
});

it('keeps startup serialization and credentials while baseline child retirement is incomplete', async () => {
  const failure = new Error('CHILD_RETIREMENT_FAILED');
  const database = { isOpen: true, close: vi.fn() } as unknown as SqliteDatabase;
  const stack = {
    db: database,
    stopBackgroundWork: vi.fn(async () => undefined),
    closeForDatabaseReplacement: vi.fn(async () => {
      throw failure;
    }),
  } as unknown as CoreStack;
  const release = vi.fn();
  await expect(baselineCoreRuntimePlatformPolicy.retireUncomposedStartup(database, { release }, stack)).resolves.toEqual({
    failures: [failure],
    credentialCleanupSafe: false,
  });
  expect(database.close).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
});

it('admits allocation reexecution only on a capable macOS host and never for a Windows pair', () => {
  const execve = vi.fn();
  expect(() => baselineStableLauncherPlatformPolicy.assertAllocationReexecutionAvailable({ platform: 'darwin', execve })).not.toThrow();
  for (const host of [{ platform: 'darwin' as const }, { platform: 'win32' as const, execve }, { platform: 'linux' as const, execve }]) {
    expect(() => baselineStableLauncherPlatformPolicy.assertAllocationReexecutionAvailable(host)).toThrow('STABLE_LAUNCHER_EXEC_UNAVAILABLE');
  }
  expect(() => windowsStableLauncherPlatformPolicy.assertAllocationReexecutionAvailable({ platform: 'darwin', execve })).toThrow(
    'STABLE_LAUNCHER_EXEC_UNAVAILABLE',
  );
  expect(execve).not.toHaveBeenCalled();
});
