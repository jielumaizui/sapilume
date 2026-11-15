import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adoptStagedDatabase, recoverInterruptedSwitch } from './backup-restore.js';
import { databaseFileRollbackBlocked } from './database-switch-contract.js';
import * as discipline from './fs-target-discipline.js';
import { corePackageDir } from './paths.js';

const renameFault = vi.hoisted(() => ({
  before: undefined as ((source: string, target: string) => void) | undefined,
  after: undefined as ((source: string, target: string) => void) | undefined,
  remove: undefined as ((path: string) => void) | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      renameFault.before?.(String(args[0]), String(args[1]));
      actual.renameSync(...args);
      renameFault.after?.(String(args[0]), String(args[1]));
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: (...args: Parameters<typeof actual.rm>) => {
      renameFault.remove?.(String(args[0]));
      return actual.rm(...args);
    },
  };
});

const roots: string[] = [];
const suffixes = ['-wal', '-shm', ''] as const;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-baseline-switch-'));
  roots.push(root);
  const current = join(root, 'sapilume.db');
  return { root, current, staged: join(root, 'staged.db'), pre: `${current}.pre-restore`, retired: `${current}.pre-restore-committed` };
}
function seed(base: string, generation: string, members: readonly string[] = suffixes) {
  for (const suffix of members) writeFileSync(`${base}${suffix}`, `${generation}${suffix}`);
}
function bytes(base: string) {
  return suffixes.filter((suffix) => existsSync(`${base}${suffix}`)).map((suffix) => readFileSync(`${base}${suffix}`, 'utf8'));
}
function recoverInFreshProcess(databasePath: string): void {
  const owner = pathToFileURL(join(corePackageDir, 'dist/composition/backup-restore.js')).href;
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { recoverInterruptedSwitch } from ${JSON.stringify(owner)}; recoverInterruptedSwitch(process.argv[1]);`,
      databasePath,
    ],
    { timeout: 5_000, maxBuffer: 64 * 1024 },
  );
}
afterEach(() => {
  renameFault.before = undefined;
  renameFault.after = undefined;
  renameFault.remove = undefined;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('baseline restore file publication', () => {
  it.each(suffixes.flatMap((suffix) => [1, 2].map((failures) => ({ suffix, failures }))))(
    'preserves committed current across $failures unlink failures for $suffix',
    async ({ suffix, failures }) => {
      const f = fixture();
      seed(f.current, 'old');
      seed(f.staged, 'new');
      let attempts = 0;
      renameFault.remove = (path) => {
        if (path === `${f.retired}${suffix}` && ++attempts <= failures) throw new Error('UNLINK_FAILED');
      };
      const result = await adoptStagedDatabase(f.current, f.staged, vi.fn());
      expect(result.committed).toBe(true);
      expect(result.cleanupPending !== null).toBe(failures === 2);
      expect(attempts).toBe(2);
      expect(bytes(f.current)).toEqual(suffixes.map((member) => `new${member}`));
      renameFault.remove = undefined;
      recoverInterruptedSwitch(f.current);
      recoverInterruptedSwitch(f.current);
      expect(bytes(f.current)).toEqual(suffixes.map((member) => `new${member}`));
      expect(bytes(f.retired)).toEqual([]);
    },
  );

  it('retains old sidecars after an interrupted recovery moves them from P to C before its main file', () => {
    const f = fixture();
    seed(f.pre, 'old', ['']);
    seed(f.current, 'old', ['-wal', '-shm']);
    const before = [f.current, f.pre].flatMap(bytes);
    expect(() => recoverInterruptedSwitch(f.current)).toThrow();
    expect([f.current, f.pre].flatMap(bytes)).toEqual(before);
  });
  it.each([[''], ['-wal', ''], ['-shm', ''], suffixes].map((members) => ({ members })))(
    'commits one complete file set with members $members',
    async ({ members }) => {
      const f = fixture();
      seed(f.current, 'old', members);
      seed(f.staged, 'new', members);
      const validate = vi.fn();
      await expect(adoptStagedDatabase(f.current, f.staged, validate)).resolves.toEqual({ committed: true, cleanupPending: null });
      expect(validate).toHaveBeenCalledExactlyOnceWith(f.current);
      expect(bytes(f.current)).toEqual(members.map((suffix) => `new${suffix}`));
      expect(bytes(f.pre)).toEqual([]);
      expect(bytes(f.retired)).toEqual([]);
      recoverInFreshProcess(f.current);
      recoverInterruptedSwitch(f.current);
      expect(bytes(f.current)).toEqual(members.map((suffix) => `new${suffix}`));
    },
  );

  const moves = ['old', 'candidate', 'commit', 'uncommit', 'restore'] as const;
  it.each(moves.flatMap((phase) => suffixes.map((suffix) => ({ phase, suffix }))))(
    'preserves a recoverable generation after $phase member $suffix rename fails',
    async ({ phase, suffix }) => {
      const f = fixture();
      seed(f.current, 'old');
      seed(f.staged, 'new');
      const pair = {
        old: [f.current, f.pre],
        candidate: [f.staged, f.current],
        commit: [f.pre, f.retired],
        uncommit: [f.retired, f.pre],
        restore: [f.pre, f.current],
      }[phase];
      let injected = false;
      renameFault.before = (source, target) => {
        if (!injected && source === `${pair[0]}${suffix}` && target === `${pair[1]}${suffix}`) {
          injected = true;
          throw new Error('MEMBER_RENAME_FAILED');
        }
      };
      const sync = discipline.fsyncDirectory;
      let syncs = 0;
      vi.spyOn(discipline, 'fsyncDirectory').mockImplementation((path) => {
        if (path === f.root && ++syncs === 2 && phase === 'uncommit') throw new Error('COMMIT_SYNC_FAILED');
        sync(path);
      });
      const failure = await adoptStagedDatabase(f.current, f.staged, () => {
        if (phase === 'restore') throw new Error('VALIDATION_FAILED');
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(injected).toBe(true);
      expect(databaseFileRollbackBlocked(failure)).toBe(phase === 'uncommit' || phase === 'restore');
      renameFault.before = undefined;
      vi.restoreAllMocks();
      recoverInFreshProcess(f.current);
      recoverInterruptedSwitch(f.current);
      expect(bytes(f.current)).toEqual(suffixes.map((member) => `${phase === 'uncommit' ? 'new' : 'old'}${member}`));
    },
  );

  it.each(['old', 'candidate', 'commit'].flatMap((phase) => ['-wal', '-shm'].map((suffix) => ({ phase, suffix }))))(
    'preserves every byte after $phase move and undo of $suffix both fail',
    async ({ phase, suffix }) => {
      const f = fixture();
      seed(f.current, 'old');
      seed(f.staged, 'new');
      const [sourceBase, targetBase] = phase === 'old' ? [f.current, f.pre] : phase === 'candidate' ? [f.staged, f.current] : [f.pre, f.retired];
      const undoAttempts: string[] = [];
      renameFault.before = (source, target) => {
        if (source === sourceBase && target === targetBase) throw new Error('MAIN_RENAME_FAILED');
        if (target.startsWith(sourceBase) && source.startsWith(targetBase)) {
          undoAttempts.push(source);
          if (source === `${targetBase}${suffix}`) throw new Error('UNDO_FAILED');
        }
      };
      const failure = await adoptStagedDatabase(f.current, f.staged, vi.fn()).catch((error: unknown) => error);
      expect(databaseFileRollbackBlocked(failure)).toBe(true);
      expect(undoAttempts).toEqual([`${targetBase}-shm`, `${targetBase}-wal`]);
      const allBytes = [f.current, f.staged, f.pre, f.retired].flatMap(bytes).sort();
      expect(allBytes).toEqual(['old', 'old-wal', 'old-shm', 'new', 'new-wal', 'new-shm'].sort());
      renameFault.before = undefined;
      expect(() => recoverInterruptedSwitch(f.current)).toThrow();
      expect([f.current, f.staged, f.pre, f.retired].flatMap(bytes).sort()).toEqual(allBytes);
    },
  );

  it('rejects an occupied candidate destination without removing the unexpected file', async () => {
    const f = fixture();
    seed(f.current, 'old');
    seed(f.staged, 'new');
    renameFault.after = (source, target) => {
      if (source === f.current && target === f.pre) writeFileSync(f.current, 'unexpected');
    };
    const failure = await adoptStagedDatabase(f.current, f.staged, vi.fn()).catch((error: unknown) => error);
    expect(databaseFileRollbackBlocked(failure)).toBe(true);
    expect(readFileSync(f.current, 'utf8')).toBe('unexpected');
    expect(bytes(f.pre)).toEqual(suffixes.map((suffix) => `old${suffix}`));
    expect(bytes(f.staged)).toEqual(suffixes.map((suffix) => `new${suffix}`));
  });

  it.each([1, 2])('keeps the committed current after %s cleanup sync failure(s)', async (failureCount) => {
    const f = fixture();
    seed(f.current, 'old');
    seed(f.staged, 'new');
    const sync = discipline.fsyncDirectory;
    let syncs = 0;
    vi.spyOn(discipline, 'fsyncDirectory').mockImplementation((path) => {
      if (path === f.root && ++syncs >= 3 && syncs < 3 + failureCount) throw new Error('CLEANUP_SYNC_FAILED');
      sync(path);
    });
    const result = await adoptStagedDatabase(f.current, f.staged, vi.fn());
    expect(result.committed).toBe(true);
    expect(result.cleanupPending !== null).toBe(failureCount === 2);
    expect(syncs).toBe(4);
    expect(bytes(f.current)).toEqual(suffixes.map((suffix) => `new${suffix}`));
    expect(bytes(f.retired)).toEqual([]);
    vi.restoreAllMocks();
    recoverInterruptedSwitch(f.current);
    expect(bytes(f.current)).toEqual(suffixes.map((suffix) => `new${suffix}`));
  });

  it.each([false, true])('uses a post-validation commit barrier without an old generation (failure: %s)', async (failCommit) => {
    const f = fixture();
    seed(f.staged, 'new');
    const sync = discipline.fsyncDirectory;
    let syncs = 0;
    vi.spyOn(discipline, 'fsyncDirectory').mockImplementation((path) => {
      if (path === f.root && ++syncs === 2 && failCommit) throw new Error('COMMIT_SYNC_FAILED');
      sync(path);
    });
    const operation = adoptStagedDatabase(f.current, f.staged, vi.fn());
    if (failCommit) await expect(operation).rejects.toThrow('COMMIT_SYNC_FAILED');
    else await expect(operation).resolves.toEqual({ committed: true, cleanupPending: null });
    expect(syncs).toBe(failCommit ? 3 : 2);
    expect(existsSync(f.current)).toBe(!failCommit);
    expect(bytes(f.pre)).toEqual([]);
    expect(bytes(f.retired)).toEqual([]);
  });

  it.each(['pre-sidecars', 'current-sidecars', 'both-markers', 'retired-without-current'] as const)('preserves ambiguous recovery files for %s', (shape) => {
    const f = fixture();
    const sets =
      shape === 'pre-sidecars'
        ? [
            [`${f.pre}-wal`, 'old-wal'],
            [f.current, 'new'],
          ]
        : shape === 'current-sidecars'
          ? [[`${f.current}-shm`, 'old-shm']]
          : shape === 'both-markers'
            ? [
                [f.pre, 'old'],
                [`${f.retired}-wal`, 'old-wal'],
                [f.current, 'new'],
              ]
            : [[f.retired, 'old']];
    for (const [path, value] of sets) writeFileSync(path!, value!);
    expect(() => recoverInterruptedSwitch(f.current)).toThrow();
    expect(() => recoverInterruptedSwitch(f.current)).toThrow();
    for (const [path, value] of sets) expect(readFileSync(path!, 'utf8')).toBe(value);
  });

  it('keeps committed current while removing legal retired sidecar residue', () => {
    const f = fixture();
    seed(f.current, 'new');
    seed(f.retired, 'old', ['-wal', '-shm']);
    expect(() => recoverInterruptedSwitch(f.current)).not.toThrow();
    expect(() => recoverInterruptedSwitch(f.current)).not.toThrow();
    expect(bytes(f.current)).toEqual(suffixes.map((suffix) => `new${suffix}`));
    expect(bytes(f.retired)).toEqual([]);
  });
});
