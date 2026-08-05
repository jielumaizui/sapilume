import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireCoreInstanceLock,
  CoreAlreadyRunning,
  CoreInstanceLockInvalid,
} from './core-instance-lock.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-core-lock-'));
  tempDirs.push(dir);
  return dir;
}

describe('core instance lock', () => {
  it('arbitrates one owner and releases the exact reserved directory', () => {
    const dataDir = makeDir();
    const first = acquireCoreInstanceLock(dataDir);
    expect(() => acquireCoreInstanceLock(dataDir)).toThrow(CoreAlreadyRunning);
    first.release();
    expect(existsSync(join(dataDir, '.sapilume-core.lock'))).toBe(false);

    const second = acquireCoreInstanceLock(dataDir);
    second.release();
  });

  it('never treats a regular file at the reserved path as a stale lock', () => {
    const dataDir = makeDir();
    const lockPath = join(dataDir, '.sapilume-core.lock');
    writeFileSync(lockPath, 'user-file');

    expect(() => acquireCoreInstanceLock(dataDir)).toThrow(CoreInstanceLockInvalid);
    expect(readFileSync(lockPath, 'utf8')).toBe('user-file');
  });

  it('never follows or removes a symbolic link at the reserved path', () => {
    const dataDir = makeDir();
    const target = join(dataDir, 'unrelated');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    symlinkSync(target, join(dataDir, '.sapilume-core.lock'));

    expect(() => acquireCoreInstanceLock(dataDir)).toThrow(CoreInstanceLockInvalid);
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('fails closed on a malformed owner instead of deleting the directory', () => {
    const dataDir = makeDir();
    const lockPath = join(dataDir, '.sapilume-core.lock');
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner.json'), '{broken');

    expect(() => acquireCoreInstanceLock(dataDir)).toThrow(CoreInstanceLockInvalid);
    expect(readFileSync(join(lockPath, 'owner.json'), 'utf8')).toBe('{broken');
  });

  it('reclaims a well-formed lock whose owner process is dead', () => {
    const dataDir = makeDir();
    const lockPath = join(dataDir, '.sapilume-core.lock');
    mkdirSync(lockPath);
    writeFileSync(
      join(lockPath, 'owner.json'),
      JSON.stringify({ pid: 16_777_200, token: 'dead-owner', acquiredAtMs: 1 }),
    );

    const lock = acquireCoreInstanceLock(dataDir);
    expect(readdirSync(dataDir).filter((name) => name.includes('.stale-'))).toEqual([]);
    lock.release();
  });

  it('reports unexpected contents on release without blocking a later owner', () => {
    const dataDir = makeDir();
    const first = acquireCoreInstanceLock(dataDir);
    writeFileSync(join(dataDir, '.sapilume-core.lock', 'unexpected.txt'), 'do not delete');

    expect(() => first.release()).toThrow(AggregateError);
    expect(existsSync(join(dataDir, '.sapilume-core.lock'))).toBe(false);
    const residue = readdirSync(dataDir).find((name) => name.includes('.releasing-'));
    expect(residue).toBeDefined();
    expect(readFileSync(join(dataDir, residue as string, 'unexpected.txt'), 'utf8')).toBe(
      'do not delete',
    );

    const second = acquireCoreInstanceLock(dataDir);
    second.release();
  });
});
