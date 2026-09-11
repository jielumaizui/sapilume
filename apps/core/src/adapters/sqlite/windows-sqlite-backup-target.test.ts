import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { afterEach, describe, expect, it } from 'vitest';
import { directoryIdentity, reserveOwnerOnlyRegularFile } from '../../composition/fs-target-discipline.js';
import { prepareWindowsSqliteBackupTarget } from './windows-sqlite-backup-target.js';

const roots: string[] = [];
const invalid = (detail: string): Error => new Error(`TEST_INVALID: ${detail}`);

function root(): string {
  const created = mkdtempSync(join(tmpdir(), 'sapilume-windows-sqlite-backup-target-'));
  sealWindowsOwnerOnlyPath(created, true);
  roots.push(created);
  return created;
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'file fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe.runIf(process.platform === 'win32')('Windows SQLite backup target owner', () => {
  it('reserves one absent target and returns an exact main-only completion receipt', () => {
    const directory = root();
    const sourcePath = join(directory, 'source.db');
    const destinationPath = join(directory, 'snapshot.db');
    writeFileSync(sourcePath, 'source');

    const target = prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath });
    writeFileSync(target.destinationPath, 'snapshot');
    const receipt = target.complete();

    expect(receipt.destinationPath).toBe(target.destinationPath);
    expect(receipt.physicalFiles).toHaveLength(1);
    expect(receipt.physicalFiles[0]?.path).toBe(target.destinationPath);
    expect(readFileSync(target.destinationPath, 'utf8')).toBe('snapshot');
  });

  it('accepts only the exact empty identity reserved by the portable owner', () => {
    const directory = root();
    const sourcePath = join(directory, 'source.db');
    writeFileSync(sourcePath, 'source');
    const reserved = reserveOwnerOnlyRegularFile({
      parent: directoryIdentity(directory, invalid),
      leafName: 'snapshot.db',
      invalid,
    });

    const target = prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath: reserved.path, reservedTarget: reserved });
    target.cleanup();

    expect(existsSync(reserved.path)).toBe(false);
  });

  it('rejects an unprotected destination parent and a forged reserved identity', () => {
    const directory = root();
    const sourcePath = join(directory, 'source.db');
    const inheritedParent = join(directory, 'inherited-parent');
    writeFileSync(sourcePath, 'source');
    mkdirSync(inheritedParent);
    expect(() => prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath: join(inheritedParent, 'snapshot.db') })).toThrow();

    const reserved = reserveOwnerOnlyRegularFile({
      parent: directoryIdentity(directory, invalid),
      leafName: 'reserved.db',
      invalid,
    });
    expect(() =>
      prepareWindowsSqliteBackupTarget({
        sourcePath,
        destinationPath: reserved.path,
        reservedTarget: { ...reserved, changeNs: reserved.changeNs + 1n },
      }),
    ).toThrow('reserved target identity differs');
  });

  it.each([
    ['source main', (sourcePath: string) => sourcePath],
    ['source WAL name', (sourcePath: string) => `${sourcePath}-wal`],
    ['case-folded source WAL name', (sourcePath: string) => `${sourcePath}-WAL`],
  ])('rejects a %s destination without touching the source', (_title, destination) => {
    const directory = root();
    const sourcePath = join(directory, 'Source.db');
    writeFileSync(sourcePath, 'source');

    expect(() => prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath: destination(sourcePath) })).toThrow(
      'destination path overlaps the source physical file set',
    );
    expect(readFileSync(sourcePath, 'utf8')).toBe('source');
  });

  it('rejects every pre-existing destination member and a hard-link alias', () => {
    const directory = root();
    const sourcePath = join(directory, 'source.db');
    const destinationPath = join(directory, 'snapshot.db');
    writeFileSync(sourcePath, 'source');
    writeFileSync(`${destinationPath}-journal`, 'foreign');

    expect(() => prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath })).toThrow('destination physical file set already exists');
    rmSync(`${destinationPath}-journal`);
    linkSync(sourcePath, destinationPath);
    expect(() => prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath })).toThrow('destination physical file set already exists');
    expect(readFileSync(sourcePath, 'utf8')).toBe('source');
  });

  it('keeps a replacement main while still removing every independently-owned sidecar', () => {
    const directory = root();
    const sourcePath = join(directory, 'source.db');
    const destinationPath = join(directory, 'snapshot.db');
    writeFileSync(sourcePath, 'source');
    const target = prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath });
    renameSync(target.destinationPath, join(directory, 'detached-reservation.db'));
    writeFileSync(target.destinationPath, 'replacement');
    writeFileSync(`${target.destinationPath}-wal`, 'owned sidecar');
    writeFileSync(`${target.destinationPath}-shm`, 'owned sidecar');
    writeFileSync(`${target.destinationPath}-journal`, 'owned sidecar');

    expect(() => target.cleanup()).toThrow('Windows SQLite backup target cleanup failed');

    expect(readFileSync(target.destinationPath, 'utf8')).toBe('replacement');
    expect(existsSync(`${target.destinationPath}-wal`)).toBe(false);
    expect(existsSync(`${target.destinationPath}-shm`)).toBe(false);
    expect(existsSync(`${target.destinationPath}-journal`)).toBe(false);
  });

  it('rejects and cleans a nominal completion that retained any SQLite sidecar', () => {
    const directory = root();
    const sourcePath = join(directory, 'source.db');
    const destinationPath = join(directory, 'snapshot.db');
    writeFileSync(sourcePath, 'source');
    const target = prepareWindowsSqliteBackupTarget({ sourcePath, destinationPath });
    writeFileSync(target.destinationPath, 'snapshot');
    writeFileSync(`${target.destinationPath}-journal`, 'sidecar');

    expect(() => target.complete()).toThrow('completed backup retained sidecars');
    target.cleanup();
    expect(existsSync(target.destinationPath)).toBe(false);
    expect(existsSync(`${target.destinationPath}-journal`)).toBe(false);
  });
});
