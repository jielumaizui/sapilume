import { databaseFileRollbackBlocked } from './database-switch-contract.js';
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

const renameFault = vi.hoisted(() => ({ before: undefined as ((source: unknown, target: unknown) => void) | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      renameFault.before?.(...args);
      return actual.renameSync(...args);
    },
  };
});

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'sapilume-windows-database-switch-'));
}

function fileSystem(overrides: Partial<WindowsDatabaseSwitchFileSystem> = {}): WindowsDatabaseSwitchFileSystem {
  return { ...windowsDatabaseSwitchFileSystem, ...overrides };
}

it.each([false, true])('keeps a post-validation commit barrier without a previous Windows database (fault: %s)', async (fault) => {
  const directory = temporaryDirectory();
  const current = join(directory, 'sapilume.db');
  const staged = join(directory, 'staged.db');
  let validated = false;
  let syncs = 0;
  const remove = vi.fn(windowsDatabaseSwitchFileSystem.removeFileSet);
  try {
    writeFileSync(staged, 'candidate');
    const operation = adoptStagedDatabaseOnWindows(
      current,
      staged,
      () => {
        validated = true;
      },
      fileSystem({
        removeFileSet: remove,
        syncDirectory: (path) => {
          syncs += 1;
          if (syncs === 2) {
            expect(validated).toBe(true);
            if (fault) throw new Error('COMMIT_SYNC_FAILED');
          }
          windowsDatabaseSwitchFileSystem.syncDirectory(path);
        },
      }),
    );
    if (fault) await expect(operation).rejects.toThrow('COMMIT_SYNC_FAILED');
    else await expect(operation).resolves.toEqual({ committed: true, cleanupPending: null });
    expect(syncs).toBe(fault ? 3 : 2);
    expect(remove).toHaveBeenCalledTimes(fault ? 1 : 0);
    expect(existsSync(current)).toBe(!fault);
    expect(existsSync(`${current}.pre-restore-committed`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('keeps the Windows candidate when validation destroys the only complete old generation', async () => {
  const directory = temporaryDirectory();
  const current = join(directory, 'sapilume.db');
  const staged = join(directory, 'staged.db');
  try {
    writeFileSync(current, 'old');
    writeFileSync(staged, 'candidate');
    const failure = await adoptStagedDatabaseOnWindows(current, staged, () => {
      rmSync(`${current}.pre-restore`);
      throw new Error('VALIDATION_FAILED');
    }).catch((error: unknown) => error);
    expect(databaseFileRollbackBlocked(failure)).toBe(true);
    expect(readFileSync(current, 'utf8')).toBe('candidate');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('recovers a complete Windows precommit file set', () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const preRestore = `${databasePath}.pre-restore`;
  const committed = `${databasePath}.pre-restore-committed`;
  try {
    writeFileSync(databasePath, 'partial');
    writeFileSync(preRestore, 'baseline');
    writeFileSync(`${preRestore}-wal`, 'baseline-wal');
    writeFileSync(`${preRestore}-journal`, 'baseline-journal');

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

it('preserves the original database when the first file-set move fails', async () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  const failure = new Error('FIRST_MOVE_FAILED');
  const validate = vi.fn();
  try {
    writeFileSync(databasePath, 'old');
    writeFileSync(`${databasePath}-wal`, 'old-wal');
    writeFileSync(stagingPath, 'candidate');
    await expect(
      adoptStagedDatabaseOnWindows(
        databasePath,
        stagingPath,
        validate,
        fileSystem({
          moveFileSet: () => {
            throw failure;
          },
        }),
      ),
    ).rejects.toBe(failure);
    expect(validate).not.toHaveBeenCalled();
    expect(existsSync(databasePath)).toBe(true);
    expect(readFileSync(databasePath, 'utf8')).toBe('old');
    expect(readFileSync(`${databasePath}-wal`, 'utf8')).toBe('old-wal');
    expect(readFileSync(stagingPath, 'utf8')).toBe('candidate');
    expect(existsSync(`${databasePath}.pre-restore`)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([false, true])('preserves actual file bytes after a member rename fails (rollback fails: %s)', async (rollbackFails) => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  const preRestore = `${databasePath}.pre-restore`;
  const primary = new Error('SIDECAR_RENAME_FAILED');
  const rollbackFailure = new Error('SIDECAR_ROLLBACK_FAILED');
  const validate = vi.fn();
  const renamed: string[] = [];
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) writeFileSync(`${databasePath}${suffix}`, `old${suffix}`);
    writeFileSync(stagingPath, 'candidate');
    renameFault.before = (source, target) => {
      renamed.push(String(source));
      if (source === `${databasePath}-shm`) throw primary;
      if (rollbackFails && source === `${preRestore}-wal` && target === `${databasePath}-wal`) throw rollbackFailure;
    };
    const failure = await adoptStagedDatabaseOnWindows(databasePath, stagingPath, validate).then(
      () => null,
      (error: unknown) => error,
    );
    expect(validate).not.toHaveBeenCalled();
    expect(renamed).toEqual([`${databasePath}-wal`, `${databasePath}-shm`, `${preRestore}-wal`]);
    expect(databaseFileRollbackBlocked(failure)).toBe(rollbackFails);
    if (rollbackFails) expect(failure).toMatchObject({ errors: [primary, rollbackFailure] });
    else expect(failure).toBe(primary);
    renameFault.before = undefined;
    expect(existsSync(databasePath)).toBe(true);
    expect(readFileSync(databasePath, 'utf8')).toBe('old');
    expect(readFileSync(`${databasePath}-shm`, 'utf8')).toBe('old-shm');
    expect(readFileSync(`${databasePath}-journal`, 'utf8')).toBe('old-journal');
    expect(readFileSync(stagingPath, 'utf8')).toBe('candidate');
    expect(readFileSync(`${rollbackFails ? preRestore : databasePath}-wal`, 'utf8')).toBe('old-wal');
    expect(existsSync(`${rollbackFails ? databasePath : preRestore}-wal`)).toBe(false);
    if (rollbackFails) {
      expect(() => recoverInterruptedWindowsSwitch(databasePath)).toThrow();
      expect(readFileSync(`${preRestore}-wal`, 'utf8')).toBe('old-wal');
      expect(readFileSync(databasePath, 'utf8')).toBe('old');
    } else {
      recoverInterruptedWindowsSwitch(databasePath);
      expect(readFileSync(`${databasePath}-wal`, 'utf8')).toBe('old-wal');
    }
  } finally {
    renameFault.before = undefined;
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['candidate', 'commit'] as const)('retains split %s files when the internal rollback cannot finish', async (phase) => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  const preRestore = `${databasePath}.pre-restore`;
  const committed = `${databasePath}.pre-restore-committed`;
  const sourceBase = phase === 'candidate' ? stagingPath : preRestore;
  const targetBase = phase === 'candidate' ? databasePath : committed;
  const rollback = vi.fn(async () => []);
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      writeFileSync(`${databasePath}${suffix}`, `old${suffix}`);
      writeFileSync(`${stagingPath}${suffix}`, `candidate${suffix}`);
    }
    renameFault.before = (source, target) => {
      if (source === `${sourceBase}-shm` || (source === `${targetBase}-wal` && target === `${sourceBase}-wal`)) throw new Error('MOVE_OR_ROLLBACK_FAILED');
    };
    const failure = await adoptStagedDatabaseOnWindows(databasePath, stagingPath, () => ({ rollback })).then(
      () => null,
      (error: unknown) => error,
    );
    expect(databaseFileRollbackBlocked(failure)).toBe(true);
    expect(rollback).toHaveBeenCalledTimes(phase === 'commit' ? 1 : 0);
    renameFault.before = undefined;
    const snapshot = new Map<string, Buffer>();
    for (const base of [databasePath, stagingPath, preRestore, committed]) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const path = `${base}${suffix}`;
        if (existsSync(path)) snapshot.set(path, readFileSync(path));
      }
    }
    expect([...snapshot.values()].map((bytes) => bytes.toString()).sort()).toEqual(
      ['old', 'old-wal', 'old-shm', 'old-journal', 'candidate', 'candidate-wal', 'candidate-shm', 'candidate-journal'].sort(),
    );
    expect(() => recoverInterruptedWindowsSwitch(databasePath)).toThrow();
    for (const [path, bytes] of snapshot) expect(readFileSync(path)).toEqual(bytes);
  } finally {
    renameFault.before = undefined;
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['initial-move', 'commit-move', 'rollback-move'] as const)('preserves all uniquely held files on interrupted %s recovery', (phase) => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const preRestore = `${databasePath}.pre-restore`;
  const committed = `${databasePath}.pre-restore-committed`;
  const files =
    phase === 'initial-move'
      ? [
          [databasePath, 'old'],
          [`${preRestore}-wal`, 'old-wal'],
        ]
      : phase === 'commit-move'
        ? [
            [databasePath, 'candidate'],
            [preRestore, 'old'],
            [`${committed}-wal`, 'old-wal'],
          ]
        : [
            [preRestore, 'old'],
            [`${databasePath}-wal`, 'old-wal'],
          ];
  try {
    for (const [path, content] of files) writeFileSync(path!, content!);
    expect(() => recoverInterruptedWindowsSwitch(databasePath)).toThrow();
    for (const [path, content] of files) expect(readFileSync(path!, 'utf8')).toBe(content);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('retains the retired database when the committed live file is missing', async () => {
  const directory = temporaryDirectory();
  const databasePath = join(directory, 'sapilume.db');
  const stagingPath = join(directory, 'staging.db');
  const committed = `${databasePath}.pre-restore-committed`;
  try {
    writeFileSync(committed, 'only-surviving-old-database');
    writeFileSync(`${committed}-wal`, 'only-surviving-old-wal');
    writeFileSync(stagingPath, 'candidate');
    expect(() => recoverInterruptedWindowsSwitch(databasePath)).toThrow('committed database is missing');
    await expect(adoptStagedDatabaseOnWindows(databasePath, stagingPath, vi.fn())).rejects.toThrow('committed database is missing');
    expect(readFileSync(committed, 'utf8')).toBe('only-surviving-old-database');
    expect(readFileSync(`${committed}-wal`, 'utf8')).toBe('only-surviving-old-wal');
    expect(readFileSync(stagingPath, 'utf8')).toBe('candidate');
    expect(existsSync(databasePath)).toBe(false);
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
            throw new Error('COMMITTED_CLEANUP_FAILED');
          }
          await windowsDatabaseSwitchFileSystem.removeFileSet(path);
        },
      }),
    );

    expect(result.cleanupPending).toMatchObject({ path: committed, error: new Error('COMMITTED_CLEANUP_FAILED') });
    expect(committedCleanupCalls).toBe(2);
    expect(result.committed).toBe(true);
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
