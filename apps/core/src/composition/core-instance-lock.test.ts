import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { acquireCoreInstanceLock, CoreAlreadyRunning, CoreInstanceLockInvalid, coreInstanceLockArbitrationPath } from './core-instance-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { acquireProcessDirectoryLock, type ProcessDirectoryLock, type ProcessDirectoryLockPolicy } from './process-directory-lock.js';

const tempDirs: string[] = [];
const leases: ProcessDirectoryLock[] = [];
const lockPolicy: ProcessDirectoryLockPolicy = {
  lockDirectoryName: '.sapilume-core.lock',
  inProgress: (path, pid) => new CoreAlreadyRunning(path, pid),
  invalid: (path, detail, cause) => new CoreInstanceLockInvalid(path, detail, cause),
};

function createResidue(dataDir: string, suffix: string, owner: string | null): string {
  const parent = nativeLockDurability.describeDirectory(dataDir, false);
  const directory = nativeLockDurability.createOwnerOnlyDirectory(dataDir, parent.dev, parent.ino, `${lockPolicy.lockDirectoryName}.${suffix}`, false);
  if (owner !== null) {
    const descriptor = nativeLockDurability.createOwnerOnlyRegularFile(directory.path, directory.dev, directory.ino, 'owner.json');
    try {
      writeFileSync(descriptor, owner);
    } finally {
      closeSync(descriptor);
    }
  }
  return directory.path;
}

afterEach(() => {
  if (process.platform === 'win32') {
    runAllCleanups('lock fixture cleanup failed', [
      ...leases
        .splice(0)
        .reverse()
        .map((lease) => () => lease.release()),
      ...tempDirs
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
    return;
  }
  leases.length = 0;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const container = mkdtempSync(join(tmpdir(), 'sapilume-core-lock-'));
  tempDirs.push(container);
  const dir = join(container, 'data');
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

describe('core instance lock', () => {
  it('keeps one default-path gate after relocation without recreating the absent root in competing processes', () => {
    const dataDir = makeDir();
    const lease = acquireCoreInstanceLock(dataDir);
    const relocated = `${dataDir}-archived`;
    renameSync(dataDir, relocated);
    lease.relocate(relocated);
    try {
      expect(lease.isHeld()).toBe(true);
      lease.syncDirectory(relocated);
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        const { existsSync } = await import('node:fs');
        const { join } = await import('node:path');
        const { acquireCoreInstanceLock } = await import(${JSON.stringify(new URL('../../dist/composition/core-instance-lock.js', import.meta.url).href)});
        const { acquireInstallationLifecycleLock } = await import(
          ${JSON.stringify(new URL('../../dist/composition/installation-lifecycle-lock.js', import.meta.url).href)}
        );
        const { nativeLockDurability } = await import(${JSON.stringify(new URL('../../dist/composition/native-lock-durability.js', import.meta.url).href)});
        const root = process.argv[1];
        for (const [acquire, code] of [
          [() => acquireCoreInstanceLock(root), 'CORE_ALREADY_RUNNING'],
          [() => acquireInstallationLifecycleLock(join(root, 'control'), 'CORE', nativeLockDurability), 'INSTALLATION_LIFECYCLE_IN_PROGRESS']
        ]) {
          try { acquire(); process.exit(2); } catch (error) { if (error.code !== code) throw error; }
          if (existsSync(root)) process.exit(3);
        }
      `,
          dataDir,
        ],
        { encoding: 'utf8', timeout: 5_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      expect(existsSync(dataDir)).toBe(false);
      expect(lease.isHeld()).toBe(true);
    } finally {
      lease.release();
    }
    expect(existsSync(join(relocated, '.sapilume-core.lock'))).toBe(false);
  });

  it('rejects a same-bytes replacement gate on handoff rejoin and preserves the original live token', () => {
    const dataDir = makeDir();
    const lease = acquireCoreInstanceLock(dataDir);
    const path = lease.arbitration.path;
    const bytes = readFileSync(path);
    lease.yieldArbitration();
    renameSync(path, `${path}.original`);
    expect(() => lease.reacquireArbitration()).toThrow('original arbitration is absent during handoff');
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, bytes, { mode: 0o600 });
    try {
      expect(() => lease.reacquireArbitration()).toThrow('arbitration object changed during handoff');
      expect(lease.isHeld()).toBe(false);
      expect(existsSync(join(dataDir, '.sapilume-core.lock', 'owner.json'))).toBe(true);
      expect(readFileSync(path)).toEqual(bytes);
      expect(() => lease.syncDirectory(dataDir)).toThrow('held owner token');
    } finally {
      rmSync(path);
      renameSync(`${path}.original`, path);
      lease.reacquireArbitration();
      lease.release();
    }
  });

  it('hands the root gate to a managed child while the live legacy token still blocks Core and reset acquisition', () => {
    const dataDir = makeDir();
    const lease = acquireCoreInstanceLock(dataDir);
    try {
      lease.yieldArbitration();
      expect(lease.isHeld()).toBe(false);
      expect(existsSync(join(dataDir, '.sapilume-core.lock', 'owner.json'))).toBe(true);
      expect(lease.arbitration.isHeld()).toBe(false);
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        const { join } = await import('node:path');
        const { acquireCoreInstanceLock } = await import(${JSON.stringify(new URL('../../dist/composition/core-instance-lock.js', import.meta.url).href)});
        const { acquireInstallationLifecycleLock } = await import(
          ${JSON.stringify(new URL('../../dist/composition/installation-lifecycle-lock.js', import.meta.url).href)}
        );
        const { nativeLockDurability } = await import(${JSON.stringify(new URL('../../dist/composition/native-lock-durability.js', import.meta.url).href)});
        const root = process.argv[1];
        try { acquireCoreInstanceLock(root); process.exit(2); }
        catch (error) { if (error.code !== 'CORE_ALREADY_RUNNING') throw error; }
        const baton = acquireInstallationLifecycleLock(join(root, 'control'), 'CORE', nativeLockDurability);
        if (!baton.isHeld()) process.exit(3);
        baton.release();
      `,
          dataDir,
        ],
        { encoding: 'utf8', timeout: 5_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      lease.reacquireArbitration();
      expect(lease.arbitration.isHeld()).toBe(true);
      expect(lease.isHeld()).toBe(true);
      expect(() => acquireCoreInstanceLock(dataDir)).toThrow(CoreAlreadyRunning);
    } finally {
      lease.release();
    }
  });

  it('blocks an actual competing process for the entire lease lifetime', () => {
    const dataDir = makeDir();
    const lease = acquireCoreInstanceLock(dataDir);
    leases.push(lease);
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      const { acquireCoreInstanceLock } = await import(${JSON.stringify(new URL('../../dist/composition/core-instance-lock.js', import.meta.url).href)});
      try { acquireCoreInstanceLock(process.argv[1]); process.exit(2); }
      catch (error) { process.exit(error.code === 'CORE_ALREADY_RUNNING' ? 0 : 3); }
    `,
        dataDir,
      ],
      { encoding: 'utf8', timeout: 5_000 },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(lease.isHeld()).toBe(true);
    lease.release();
  });

  it('retains a live process residue after its OS arbitration has been released', () => {
    const dataDir = makeDir();
    const lease = acquireCoreInstanceLock(dataDir);
    leases.push(lease);
    const owner = readFileSync(join(dataDir, lockPolicy.lockDirectoryName, 'owner.json'), 'utf8');
    const residue = createResidue(dataDir, `claim-${JSON.parse(owner).token}`, owner);
    lease.release();
    expect(() => acquireCoreInstanceLock(dataDir)).toThrow(CoreAlreadyRunning);
    expect(readFileSync(join(residue, 'owner.json'), 'utf8')).toBe(owner);
  });

  it('releases an exactly relocated parent without changing its sibling arbitration', () => {
    const dataDir = makeDir();
    const lease = acquireCoreInstanceLock(dataDir);
    leases.push(lease);
    const arbitration = coreInstanceLockArbitrationPath(lease.dataDir);
    const before = lstatSync(arbitration, { bigint: true });
    const relocated = `${dataDir}-relocated`;
    renameSync(dataDir, relocated);
    lease.release(relocated);
    expect(existsSync(join(relocated, lockPolicy.lockDirectoryName))).toBe(false);
    expect(lstatSync(arbitration, { bigint: true }).ino).toBe(before.ino);
  });

  it.each(['claim', 'stale', 'releasing'])('recovers the exact %s directory left by a real exited lock owner', (phase) => {
    const dataDir = makeDir();
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { renameSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { acquireCoreInstanceLock } = await import(${JSON.stringify(new URL('../../dist/composition/core-instance-lock.js', import.meta.url).href)});
      const root = process.argv[1];
      acquireCoreInstanceLock(root);
      const path = join(root, '.sapilume-core.lock');
      const { token } = JSON.parse(readFileSync(join(path, 'owner.json'), 'utf8'));
      renameSync(path, path + '.' + process.argv[2] + '-' + token);
      process.exit(81);
    `,
        dataDir,
        phase,
      ],
      { encoding: 'utf8', timeout: 5_000 },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(81);
    const lock = acquireCoreInstanceLock(dataDir);
    leases.push(lock);
    expect(readdirSync(dataDir).filter((name) => name.includes(`.${phase}-`))).toEqual([]);
    lock.release();
  });

  it.each(['claim', 'stale', 'releasing'])('recovers only empty ownerless %s residues, preserving canonical ownerless rejection', (phase) => {
    const dataDir = makeDir();
    const residue = createResidue(dataDir, `${phase}-${randomUUID()}`, null);
    const lock = acquireCoreInstanceLock(dataDir);
    leases.push(lock);
    expect(existsSync(residue)).toBe(false);
    lock.release();
    mkdirSync(join(dataDir, lockPolicy.lockDirectoryName), { mode: 0o700 });
    expect(() => acquireCoreInstanceLock(dataDir)).toThrow(CoreInstanceLockInvalid);
  });

  it.each(['bad-suffix', 'wrong-token', 'malformed', 'oversized', 'foreign-entry', 'hard-link'])('retains a %s residue and refuses a new owner', (reason) => {
    const dataDir = makeDir();
    const token = randomUUID();
    const bytes = JSON.stringify({ pid: 16_777_200, token: reason === 'wrong-token' ? randomUUID() : token, acquiredAtMs: 1, processIdentity: 'dead-process' });
    const path = createResidue(
      dataDir,
      `claim-${reason === 'bad-suffix' ? 'unknown' : token}`,
      reason === 'malformed' ? '{}' : reason === 'oversized' ? 'x'.repeat(513) : bytes,
    );
    if (reason === 'foreign-entry') writeFileSync(join(path, 'foreign'), 'keep');
    if (reason === 'hard-link') linkSync(join(path, 'owner.json'), join(dataDir, 'other-link'));
    const before = readFileSync(join(path, 'owner.json'));
    expect(() => acquireCoreInstanceLock(dataDir)).toThrow();
    expect(readFileSync(join(path, 'owner.json'))).toEqual(before);
    expect(existsSync(join(dataDir, lockPolicy.lockDirectoryName))).toBe(false);
  });

  it('leaves another lock namespace and any number of ordinary entries outside the residue budget', () => {
    const dataDir = makeDir();
    for (let index = 0; index < 128; index += 1) writeFileSync(join(dataDir, `ordinary-${index}`), 'keep');
    const other = join(dataDir, `.sapilume-installer.lock.claim-${randomUUID()}`);
    mkdirSync(other);
    writeFileSync(join(other, 'foreign'), 'keep');
    for (let index = 0; index < 64; index += 1) createResidue(dataDir, `claim-${randomUUID()}`, null);
    const lock = acquireCoreInstanceLock(dataDir);
    leases.push(lock);
    lock.release();
    expect(readFileSync(join(other, 'foreign'), 'utf8')).toBe('keep');
    expect(readdirSync(dataDir).filter((name) => name.startsWith('ordinary-'))).toHaveLength(128);
    for (let index = 0; index < 65; index += 1) createResidue(dataDir, `claim-${randomUUID()}`, null);
    expect(() => acquireCoreInstanceLock(dataDir)).toThrow('recovery budget exhausted');
    expect(readdirSync(dataDir).filter((name) => name.startsWith('.sapilume-core.lock.claim-'))).toHaveLength(1);
  });

  it('closes arbitration even when release cannot verify its changed owner record', () => {
    const dataDir = makeDir();
    const lease = acquireCoreInstanceLock(dataDir);
    leases.push(lease);
    const ownerPath = join(dataDir, lockPolicy.lockDirectoryName, 'owner.json');
    writeFileSync(ownerPath, '{}', { mode: 0o600 });
    expect(() => lease.release()).toThrow(AggregateError);
    expect(lease.isHeld()).toBe(false);
    const descriptor = nativeLockDurability.lockRegularFile(coreInstanceLockArbitrationPath(lease.dataDir), 'SAPILUME_PROCESS_DIRECTORY_LOCK_ARBITRATION_V1\n');
    closeSync(descriptor);
    expect(readFileSync(ownerPath, 'utf8')).toBe('{}');
  });

  it('refuses an owner file that becomes multiply linked at the actual native removal boundary', () => {
    const dataDir = makeDir();
    const lease = acquireProcessDirectoryLock(dataDir, lockPolicy, {
      ...nativeLockDurability,
      removeOwnerOnlyArtifactRegularFile(...args) {
        linkSync(args[0], join(dataDir, 'foreign-link'));
        nativeLockDurability.removeOwnerOnlyArtifactRegularFile(...args);
      },
    });
    leases.push(lease);
    expect(() => lease.release()).toThrow(AggregateError);
    const residue = readdirSync(dataDir).find((name) => name.includes('.releasing-'))!;
    expect(readFileSync(join(dataDir, residue, 'owner.json'))).toEqual(readFileSync(join(dataDir, 'foreign-link')));
  });

  it.runIf(process.platform !== 'win32')('preserves a legacy 0755 parent through acquisition and release', () => {
    const dataDir = makeDir();
    chmodSync(dataDir, 0o755);
    const lease = acquireCoreInstanceLock(dataDir);
    leases.push(lease);
    lease.release();
    expect(nativeLockDurability.describeDirectory(dataDir, false).path).toBe(dataDir);
    expect(lstatSync(dataDir).mode & 0o7777).toBe(0o755);
  });
  it('arbitrates one owner and releases the exact reserved directory', () => {
    const dataDir = makeDir();
    const first = acquireCoreInstanceLock(dataDir);
    leases.push(first);
    expect(() => leases.push(acquireCoreInstanceLock(dataDir))).toThrow(CoreAlreadyRunning);
    first.release();
    expect(existsSync(join(dataDir, '.sapilume-core.lock'))).toBe(false);

    const second = acquireCoreInstanceLock(dataDir);
    leases.push(second);
    second.release();
  });

  it('never treats a regular file at the reserved path as a stale lock', () => {
    const dataDir = makeDir();
    const lockPath = join(dataDir, '.sapilume-core.lock');
    writeFileSync(lockPath, 'user-file');

    expect(() => leases.push(acquireCoreInstanceLock(dataDir))).toThrow(CoreInstanceLockInvalid);
    expect(readFileSync(lockPath, 'utf8')).toBe('user-file');
  });

  it('never follows or removes a symbolic link at the reserved path', () => {
    const dataDir = makeDir();
    const target = join(dataDir, 'unrelated');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    symlinkSync(target, join(dataDir, '.sapilume-core.lock'));

    expect(() => leases.push(acquireCoreInstanceLock(dataDir))).toThrow(CoreInstanceLockInvalid);
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('fails closed on a malformed owner instead of deleting the directory', () => {
    const dataDir = makeDir();
    const lockPath = join(dataDir, '.sapilume-core.lock');
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner.json'), '{broken');

    expect(() => leases.push(acquireCoreInstanceLock(dataDir))).toThrow(CoreInstanceLockInvalid);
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
    leases.push(lock);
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
    leases.push(lock);
    lock.release();
  });

  it.runIf(process.platform === 'win32')('serializes a stale observation against a competing replacement owner', () => {
    const dataDir = makeDir();
    const lockPath = join(dataDir, '.sapilume-core.lock');
    mkdirSync(lockPath, { mode: 0o700 });
    const ownerPath = join(lockPath, 'owner.json');
    const deadPid = 16_777_199;
    writeFileSync(
      ownerPath,
      JSON.stringify({
        pid: deadPid,
        token: '00000000-0000-4000-8000-000000000003',
        acquiredAtMs: 1,
        processIdentity: 'dead-process',
      }),
      { mode: 0o600 },
    );
    chmodSync(lockPath, 0o700);
    chmodSync(ownerPath, 0o600);
    const policy: ProcessDirectoryLockPolicy = {
      lockDirectoryName: '.sapilume-core.lock',
      inProgress: (canonicalDataDir, ownerPid) => new CoreAlreadyRunning(canonicalDataDir, ownerPid),
      invalid: (path, detail, cause) => new CoreInstanceLockInvalid(path, detail, cause),
    };
    const interleaving: { contenderFailure?: unknown } = {};
    let interleaved = false;
    const delayedObserverDurability = {
      ...nativeLockDurability,
      windowsProcessIdentity(pid: number): string | null {
        const identity = nativeLockDurability.windowsProcessIdentity!(pid);
        if (pid === deadPid && !interleaved) {
          interleaved = true;
          try {
            leases.push(acquireProcessDirectoryLock(dataDir, policy, nativeLockDurability));
          } catch (failure) {
            interleaving.contenderFailure = failure;
          }
        }
        return identity;
      },
    };

    const winner: ProcessDirectoryLock = acquireProcessDirectoryLock(dataDir, policy, delayedObserverDurability);
    leases.push(winner);
    expect(interleaving.contenderFailure).toBeInstanceOf(CoreAlreadyRunning);
    expect(winner.isHeld()).toBe(true);
    expect(readdirSync(dataDir).filter((name) => name.includes('.stale-'))).toEqual([]);
    winner.release();

    const next = acquireCoreInstanceLock(dataDir);
    leases.push(next);
    next.release();
  });

  it('preserves ownership evidence and blocks later acquisition when release finds unknown contents', () => {
    const dataDir = makeDir();
    const first = acquireCoreInstanceLock(dataDir);
    leases.push(first);
    writeFileSync(join(dataDir, '.sapilume-core.lock', 'unexpected.txt'), 'do not delete');

    expect(() => first.release()).toThrow(AggregateError);
    expect(existsSync(join(dataDir, '.sapilume-core.lock'))).toBe(false);
    const residue = readdirSync(dataDir).find((name) => name.includes('.releasing-'));
    expect(residue).toBeDefined();
    expect(readFileSync(join(dataDir, residue as string, 'unexpected.txt'), 'utf8')).toBe('do not delete');
    expect(JSON.parse(readFileSync(join(dataDir, residue as string, 'owner.json'), 'utf8')).pid).toBe(process.pid);
    expect(first.isHeld()).toBe(false);
    expect(() => leases.push(acquireCoreInstanceLock(dataDir))).toThrow(CoreInstanceLockInvalid);
  });
});
