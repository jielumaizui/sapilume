import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITY_RUNTIME_FENCE_FILENAME, capabilityRuntimeFencePath } from '../adapters/capability-runtime/quickjs-fence.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { applyLegacyPermissionRepairs, classifyLegacyInstallationRoot, verifyLegacySnapshotEntry } from './legacy-installation-snapshot.js';

const roots: string[] = [];
const temporaryRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-snapshot-'));
  roots.push(root);
  return root;
};
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('legacy installation snapshot', () => {
  it('retains only the exact empty single-link runtime fence and rejects content drift after classification', () => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    const path = capabilityRuntimeFencePath(root);
    writeFileSync(path, '', { mode: 0o600 });
    const entry = classifyLegacyInstallationRoot(root)!.entries.find((entry) => entry.name === CAPABILITY_RUNTIME_FENCE_FILENAME)!;
    expect(entry).toMatchObject({ type: 'REGULAR_FILE', bytes: 0 });
    expect(() => verifyLegacySnapshotEntry(entry)).not.toThrow();
    writeFileSync(path, 'foreign');
    expect(() => classifyLegacyInstallationRoot(root)).toThrow('bounded single-link regular file');
    expect(() => verifyLegacySnapshotEntry(entry)).toThrow('bounded single-link regular file');
  });

  it.each(['HARD_LINK', 'SYMLINK', 'DIRECTORY'] as const)('rejects a %s runtime fence', (kind) => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    const path = capabilityRuntimeFencePath(root),
      outside = join(temporaryRoot(), 'outside');
    writeFileSync(outside, '', { mode: 0o600 });
    if (kind === 'HARD_LINK') linkSync(outside, path);
    else if (kind === 'SYMLINK') symlinkSync(outside, path);
    else mkdirSync(path, { mode: 0o700 });
    expect(() => classifyLegacyInstallationRoot(root)).toThrow();
  });

  it.skipIf(process.platform === 'win32')('rejects a runtime fence with wider POSIX permissions', () => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    writeFileSync(capabilityRuntimeFencePath(root), '', { mode: 0o644 });
    expect(() => classifyLegacyInstallationRoot(root)).toThrow('not owner-only');
  });

  it('freezes only the exact legacy top-level vocabulary without creating E roots', () => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    writeFileSync(join(root, 'installation.identity.json'), '{}', { mode: 0o600 });
    mkdirSync(join(root, 'backups'), { mode: 0o700 });
    mkdirSync(join(root, '.sapilume-core.lock'), { mode: 0o700 });

    const snapshot = classifyLegacyInstallationRoot(root)!;

    expect(snapshot.database).toMatchObject({
      name: 'sapilume.db',
      bytes: 15,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(snapshot.entries.map(({ name }) => name)).toEqual(['.sapilume-core.lock', 'backups', 'installation.identity.json', 'sapilume.db']);
  });

  it('freezes the exact historical macOS permissions and lifecycle precursor for owner-local repair', () => {
    const root = temporaryRoot();
    chmodSync(root, 0o755);
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o644 });
    writeFileSync(join(root, 'installation.identity.json'), '{}', { mode: 0o600 });
    mkdirSync(join(root, 'logs'), { mode: 0o755 });
    mkdirSync(join(root, 'codex-marketplace'), { mode: 0o755 });
    mkdirSync(join(root, 'control', 'runtime'), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'control', 'runtime', 'platform-diagnostics.jsonl'), '{}\n', { mode: 0o600 });

    const snapshot = classifyLegacyInstallationRoot(root)!;

    // POSIX mode repairs are a macOS vocabulary; on Windows the classifier
    // freezes the layout without mode repairs, so the list must be empty.
    if (process.platform === 'win32') {
      expect(snapshot.permissionRepairs).toEqual([]);
    } else {
      expect(
        snapshot.permissionRepairs.map(({ path, observedMode, targetMode }) => ({
          path: relative(snapshot.root, path) || '.',
          observedMode,
          targetMode,
        })),
      ).toEqual([
        { path: '.', observedMode: 0o755, targetMode: 0o700 },
        { path: 'codex-marketplace', observedMode: 0o755, targetMode: 0o700 },
        { path: 'logs', observedMode: 0o755, targetMode: 0o700 },
        { path: 'sapilume.db', observedMode: 0o644, targetMode: 0o600 },
      ]);
    }
    expect(snapshot.lifecyclePrecursor?.diagnostics?.name).toBe('control/runtime/platform-diagnostics.jsonl');
  });

  it('rolls back only permissions changed by this repair attempt', () => {
    const root = temporaryRoot();
    chmodSync(root, 0o755);
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o644 });
    mkdirSync(join(root, 'logs'), { mode: 0o755 });
    const snapshot = classifyLegacyInstallationRoot(root)!;
    chmodSync(join(root, 'logs'), 0o700);
    chmodSync(join(root, 'sapilume.db'), 0o664);

    if (process.platform === 'win32') {
      // Windows has no POSIX mode drift to freeze: the repair list is empty and
      // applying it must be a verified no-op that touches nothing.
      expect(snapshot.permissionRepairs).toEqual([]);
      expect(() => applyLegacyPermissionRepairs(snapshot)).not.toThrow();
      return;
    }
    expect(() => applyLegacyPermissionRepairs(snapshot)).toThrow('permission repair mode changed');
    expect(statSync(root).mode & 0o7777).toBe(0o755);
    expect(statSync(join(root, 'logs')).mode & 0o7777).toBe(0o700);
    expect(statSync(join(root, 'sapilume.db')).mode & 0o7777).toBe(0o664);
  });

  it.each(['control', 'office-parse-staging', 'unknown-user-file'])('rejects %s before a lifecycle root can be created', (name) => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    mkdirSync(join(root, name), { mode: 0o700 });
    expect(() => classifyLegacyInstallationRoot(root)).toThrow(name === 'control' ? 'already exists' : name);
  });

  it('rejects a linked canonical database instead of following it', () => {
    const root = temporaryRoot();
    const outside = join(temporaryRoot(), 'outside.db');
    writeFileSync(outside, 'foreign', { mode: 0o600 });
    symlinkSync(outside, join(root, 'sapilume.db'));
    expect(() => classifyLegacyInstallationRoot(root)).toThrow('unsupported type');
  });

  it('freezes owner-write WAL sidecars only for the explicit SQLite settlement phase', () => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    writeFileSync(join(root, 'sapilume.db-wal'), '', { mode: 0o644 });
    writeFileSync(join(root, 'sapilume.db-shm'), Buffer.alloc(32 * 1024), { mode: 0o644 });

    expect(() => classifyLegacyInstallationRoot(root)).toThrow('must be settled by its canonical owner');
    expect(classifyLegacyInstallationRoot(root, { permitDatabaseTransients: true })?.databaseTransients).toEqual([
      expect.objectContaining({ name: 'sapilume.db-shm', bytes: 32 * 1024 }),
      expect.objectContaining({ name: 'sapilume.db-wal', bytes: 0 }),
    ]);
  });

  it('rejects linked, wider-mode and oversized SQLite sidecars before settlement', () => {
    const linkedRoot = temporaryRoot();
    writeFileSync(join(linkedRoot, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    const outside = join(temporaryRoot(), 'outside-wal');
    writeFileSync(outside, '', { mode: 0o600 });
    linkSync(outside, join(linkedRoot, 'sapilume.db-wal'));
    expect(() => classifyLegacyInstallationRoot(linkedRoot, { permitDatabaseTransients: true })).toThrow('unsupported type');

    // The wider-mode construction is POSIX-only: Windows cannot express a mode
    // wider than the frozen historical owner-write denominator.
    if (process.platform !== 'win32') {
      const widerRoot = temporaryRoot();
      writeFileSync(join(widerRoot, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
      writeFileSync(join(widerRoot, 'sapilume.db-wal'), '', { mode: 0o666 });
      chmodSync(join(widerRoot, 'sapilume.db-wal'), 0o666);
      expect(() => classifyLegacyInstallationRoot(widerRoot, { permitDatabaseTransients: true })).toThrow('owner-write');
    }

    const oversizedRoot = temporaryRoot();
    writeFileSync(join(oversizedRoot, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    writeFileSync(join(oversizedRoot, 'sapilume.db-shm'), '', { mode: 0o600 });
    truncateSync(join(oversizedRoot, 'sapilume.db-shm'), 64 * 1024 ** 2 + 1);
    expect(() => classifyLegacyInstallationRoot(oversizedRoot, { permitDatabaseTransients: true })).toThrow('bounded SQLite');
  });

  it.each([
    ['root', 0o775],
    ['database', 0o664],
    ['directory', 0o775],
  ] as const)('rejects wider historical %s permissions instead of normalizing them', (target, mode) => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: target === 'database' ? mode : 0o600 });
    if (target === 'root') chmodSync(root, mode);
    if (target === 'database') chmodSync(join(root, 'sapilume.db'), mode);
    if (target === 'directory') {
      mkdirSync(join(root, 'logs'), { mode });
      chmodSync(join(root, 'logs'), mode);
    }
    if (process.platform === 'win32') {
      // Mode width is unobservable on Windows: classification freezes the exact
      // layout without owner-only rejections or repairs.
      expect(classifyLegacyInstallationRoot(root)?.permissionRepairs).toEqual([]);
      return;
    }
    expect(() => classifyLegacyInstallationRoot(root)).toThrow(/owner-only/u);
  });

  it('rejects a foreign file beside the exact lifecycle precursor diagnostic', () => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    mkdirSync(join(root, 'control', 'runtime'), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'control', 'runtime', 'platform-diagnostics.jsonl'), '{}\n', { mode: 0o600 });
    writeFileSync(join(root, 'control', 'runtime', 'foreign.txt'), 'foreign\n', { mode: 0o600 });
    expect(() => classifyLegacyInstallationRoot(root)).toThrow('foreign runtime entry');
  });
});
