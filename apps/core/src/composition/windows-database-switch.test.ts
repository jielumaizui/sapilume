import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  adoptStagedDatabaseOnWindows,
  recoverInterruptedWindowsSwitch,
  type WindowsDatabaseSwitchFileSystem,
  windowsDatabaseSwitchFileSystem,
} from './windows-database-switch.js';

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'sapilume-windows-database-switch-'));
}

function fileSystem(overrides: Partial<WindowsDatabaseSwitchFileSystem> = {}): WindowsDatabaseSwitchFileSystem {
  return { ...windowsDatabaseSwitchFileSystem, ...overrides };
}

it('recovers a Windows precommit marker and removes every committed-retired sidecar', () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const preRestore = `${databasePath}.pre-restore`;
  const committed = `${databasePath}.pre-restore-committed`;
  try {
    writeFileSync(databasePath, 'partial');
    writeFileSync(preRestore, 'baseline');
    writeFileSync(`${preRestore}-wal`, 'baseline-wal');
    writeFileSync(`${preRestore}-journal`, 'baseline-journal');
    writeFileSync(committed, 'retired');
    writeFileSync(`${committed}-shm`, 'retired-shm');
    writeFileSync(`${committed}-journal`, 'retired-journal');

    recoverInterruptedWindowsSwitch(databasePath);

    expect(readFileSync(databasePath, 'utf8')).toBe('baseline');
    expect(readFileSync(`${databasePath}-wal`, 'utf8')).toBe('baseline-wal');
    expect(readFileSync(`${databasePath}-journal`, 'utf8')).toBe('baseline-journal');
    for (const path of [preRestore, `${preRestore}-wal`, `${preRestore}-journal`, committed, `${committed}-shm`, `${committed}-journal`]) {
      expect(existsSync(path)).toBe(false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('removes orphan committed sidecars without disturbing the committed live database', () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const committed = `${databasePath}.pre-restore-committed`;
  try {
    writeFileSync(databasePath, 'committed-live');
    writeFileSync(`${committed}-wal`, 'retired-wal');
    writeFileSync(`${committed}-shm`, 'retired-shm');
    writeFileSync(`${committed}-journal`, 'retired-journal');

    recoverInterruptedWindowsSwitch(databasePath);

    expect(readFileSync(databasePath, 'utf8')).toBe('committed-live');
    expect(existsSync(`${committed}-wal`)).toBe(false);
    expect(existsSync(`${committed}-shm`)).toBe(false);
    expect(existsSync(`${committed}-journal`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('fails closed when a Windows precommit marker lost its main database', () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const orphan = `${databasePath}.pre-restore-journal`;
  try {
    writeFileSync(databasePath, 'committed-live');
    writeFileSync(orphan, 'orphaned-rollback-journal');

    expect(() => recoverInterruptedWindowsSwitch(databasePath)).toThrow('database file set has sidecars without its main file');
    expect(readFileSync(databasePath, 'utf8')).toBe('committed-live');
    expect(existsSync(orphan)).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('rolls the complete file set back when candidate validation fails', async () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  try {
    writeFileSync(databasePath, 'old');
    writeFileSync(`${databasePath}-wal`, 'old-wal');
    writeFileSync(`${databasePath}-journal`, 'old-journal');
    writeFileSync(stagingPath, 'candidate');
    writeFileSync(`${stagingPath}-shm`, 'candidate-shm');
    writeFileSync(`${stagingPath}-journal`, 'candidate-journal');

    await expect(
      adoptStagedDatabaseOnWindows(databasePath, stagingPath, () => {
        throw new Error('CANDIDATE_INVALID');
      }),
    ).rejects.toThrow('CANDIDATE_INVALID');

    expect(readFileSync(databasePath, 'utf8')).toBe('old');
    expect(readFileSync(`${databasePath}-wal`, 'utf8')).toBe('old-wal');
    expect(readFileSync(`${databasePath}-journal`, 'utf8')).toBe('old-journal');
    for (const path of [`${databasePath}.pre-restore`, stagingPath, `${stagingPath}-shm`, `${stagingPath}-journal`]) {
      expect(existsSync(path)).toBe(false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('rolls back before validation when the prepared switch fsync fails', async () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  const validate = vi.fn();
  let syncCalls = 0;
  try {
    writeFileSync(databasePath, 'old');
    writeFileSync(`${databasePath}-journal`, 'old-journal');
    writeFileSync(stagingPath, 'candidate');
    writeFileSync(`${stagingPath}-journal`, 'candidate-journal');
    await expect(
      adoptStagedDatabaseOnWindows(
        databasePath,
        stagingPath,
        validate,
        fileSystem({
          syncDirectory: (path) => {
            syncCalls += 1;
            if (syncCalls === 1) throw new Error('PREPARED_FSYNC_FAILED');
            windowsDatabaseSwitchFileSystem.syncDirectory(path);
          },
        }),
      ),
    ).rejects.toThrow('PREPARED_FSYNC_FAILED');

    expect(validate).not.toHaveBeenCalled();
    expect(readFileSync(databasePath, 'utf8')).toBe('old');
    expect(readFileSync(`${databasePath}-journal`, 'utf8')).toBe('old-journal');
    expect(existsSync(`${databasePath}.pre-restore`)).toBe(false);
    expect(existsSync(`${stagingPath}-journal`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('does not touch file ownership when candidate retirement says rollback is unsafe', async () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  const preRestore = `${databasePath}.pre-restore`;
  const committed = `${databasePath}.pre-restore-committed`;
  const commitFailure = new Error('COMMIT_RENAME_FAILED');
  const unsafeRetirement = Object.assign(new Error('CANDIDATE_CHILD_UNSETTLED'), { databaseFileRollbackSafe: false });
  const rollback = vi.fn(async () => {
    throw unsafeRetirement;
  });
  try {
    writeFileSync(databasePath, 'old');
    writeFileSync(`${databasePath}-journal`, 'old-journal');
    writeFileSync(stagingPath, 'candidate');
    writeFileSync(`${stagingPath}-journal`, 'candidate-journal');
    await expect(
      adoptStagedDatabaseOnWindows(
        databasePath,
        stagingPath,
        () => ({ rollback }),
        fileSystem({
          moveFileSet: (source, target) => {
            if (source === preRestore && target === committed) throw commitFailure;
            windowsDatabaseSwitchFileSystem.moveFileSet(source, target);
          },
        }),
      ),
    ).rejects.toMatchObject({ errors: [commitFailure, unsafeRetirement] });

    expect(rollback).toHaveBeenCalledOnce();
    expect(readFileSync(databasePath, 'utf8')).toBe('candidate');
    expect(readFileSync(`${databasePath}-journal`, 'utf8')).toBe('candidate-journal');
    expect(readFileSync(preRestore, 'utf8')).toBe('old');
    expect(readFileSync(`${preRestore}-journal`, 'utf8')).toBe('old-journal');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('returns one persistent cleanup receipt after exactly two committed-artifact cleanup failures', async () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  const committed = `${databasePath}.pre-restore-committed`;
  let committedCleanupCalls = 0;
  try {
    writeFileSync(databasePath, 'old');
    writeFileSync(`${databasePath}-journal`, 'old-journal');
    writeFileSync(stagingPath, 'candidate');
    writeFileSync(`${stagingPath}-journal`, 'candidate-journal');
    const result = await adoptStagedDatabaseOnWindows(
      databasePath,
      stagingPath,
      () => ({ rollback: async () => [] }),
      fileSystem({
        removeFileSet: async (path) => {
          if (path === committed) {
            committedCleanupCalls += 1;
            if (committedCleanupCalls > 1) throw new Error('COMMITTED_CLEANUP_FAILED');
          }
          await windowsDatabaseSwitchFileSystem.removeFileSet(path);
        },
      }),
    );

    expect(result.cleanupPending).toMatchObject({ path: committed, error: new Error('COMMITTED_CLEANUP_FAILED') });
    expect(committedCleanupCalls).toBe(3);
    expect(readFileSync(databasePath, 'utf8')).toBe('candidate');
    expect(readFileSync(`${databasePath}-journal`, 'utf8')).toBe('candidate-journal');
    expect(readFileSync(committed, 'utf8')).toBe('old');
    expect(readFileSync(`${committed}-journal`, 'utf8')).toBe('old-journal');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('rejects a live file set with sidecars but no main before moving the candidate', async () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  try {
    writeFileSync(`${databasePath}-journal`, 'orphan-live-journal');
    writeFileSync(stagingPath, 'candidate');

    await expect(adoptStagedDatabaseOnWindows(databasePath, stagingPath, vi.fn())).rejects.toThrow('database file set has sidecars without its main file');
    expect(readFileSync(`${databasePath}-journal`, 'utf8')).toBe('orphan-live-journal');
    expect(readFileSync(stagingPath, 'utf8')).toBe('candidate');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
