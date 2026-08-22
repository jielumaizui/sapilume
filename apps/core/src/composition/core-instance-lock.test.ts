import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireCoreInstanceLock, CoreAlreadyRunning, CoreInstanceLockInvalid } from './core-instance-lock.js';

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
    mkdirSync(lockPath, { mode: 0o700 });
    const ownerPath = join(lockPath, 'owner.json');
    writeFileSync(
      ownerPath,
      JSON.stringify({
        pid: 16_777_200,
        token: '00000000-0000-4000-8000-000000000001',
        acquiredAtMs: 1,
        processIdentity: 'dead-process',
      }),
      { mode: 0o600 },
    );
    chmodSync(lockPath, 0o700);
    chmodSync(ownerPath, 0o600);

    const lock = acquireCoreInstanceLock(dataDir);
    expect(readdirSync(dataDir).filter((name) => name.includes('.stale-'))).toEqual([]);
    lock.release();
  });

  it('reclaims a lock when Windows-style PID reuse points at a different process identity', () => {
    const dataDir = makeDir();
    const lockPath = join(dataDir, '.sapilume-core.lock');
    mkdirSync(lockPath, { mode: 0o700 });
    const ownerPath = join(lockPath, 'owner.json');
    writeFileSync(
      ownerPath,
      JSON.stringify({
        pid: process.pid,
        token: '00000000-0000-4000-8000-000000000002',
        acquiredAtMs: 1,
        processIdentity: 'different-process-incarnation',
      }),
      { mode: 0o600 },
    );
    chmodSync(lockPath, 0o700);
    chmodSync(ownerPath, 0o600);

    const lock = acquireCoreInstanceLock(dataDir);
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
    expect(readFileSync(join(dataDir, residue as string, 'unexpected.txt'), 'utf8')).toBe('do not delete');

    const second = acquireCoreInstanceLock(dataDir);
    second.release();
  });
});
