import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { removeWindowsSqliteFileSet, sweepWindowsSqliteBackupScratchFiles, windowsSqliteFileSetPaths } from './windows-sqlite-physical-files.js';

const directories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-windows-sqlite-physical-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'file fixture cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

it('removes the complete Windows SQLite physical file set', () => {
  const databasePath = join(temporaryDirectory(), 'snapshot.db');
  const physicalPaths = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`, `${databasePath}-journal`];
  expect(windowsSqliteFileSetPaths(databasePath)).toEqual(physicalPaths);
  for (const path of physicalPaths) writeFileSync(path, path);

  removeWindowsSqliteFileSet(databasePath);

  for (const path of physicalPaths) expect(existsSync(path)).toBe(false);
});

it('sweeps exact lowercase RFC 4122 v4 main-only and sidecar-only scratch file sets', () => {
  const directory = temporaryDirectory();
  const snapshot = join(directory, '.sapilume-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db');
  const restore = join(directory, '.sapilume-restore-13c22714-745a-4bbd-92aa-6ca0af814a58.db');
  writeFileSync(snapshot, 'main-only');
  writeFileSync(`${restore}-wal`, 'wal-only');
  writeFileSync(`${restore}-shm`, 'shm-only');
  writeFileSync(`${restore}-journal`, 'journal-only');

  sweepWindowsSqliteBackupScratchFiles(directory);

  expect(existsSync(snapshot)).toBe(false);
  expect(existsSync(`${restore}-wal`)).toBe(false);
  expect(existsSync(`${restore}-shm`)).toBe(false);
  expect(existsSync(`${restore}-journal`)).toBe(false);
});

it('rejects every malformed, aliased or UUID-adjacent scratch leaf', () => {
  const directory = temporaryDirectory();
  const validUuid = '03c22714-745a-4bbd-92aa-6ca0af814a58';
  const foreignLeaves = [
    '.sapilume-snapshot-dead-beef.db',
    '.sapilume-snapshot-00000000-0000-0000-0000-000000000000.db',
    '.sapilume-snapshot-03c22714-745a-5bbd-92aa-6ca0af814a58.db',
    '.sapilume-snapshot-03c22714-745a-4bbd-72aa-6ca0af814a58.db',
    '.sapilume-snapshot-03C22714-745A-4BBD-92AA-6CA0AF814A58.db',
    `.Sapilume-snapshot-${validUuid}.db`,
    `.sapilume-snapshot-${validUuid}.DB`,
    '.sapilume-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a5.db',
    '.sapilume-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a588.db',
    `.sapilume-snapshot-a${validUuid}.db`,
    `.sapilume-snapshot-${validUuid}a.db`,
    `.sapilume-snapshot-${validUuid}-journal`,
    `.sapilume-snapshot-${validUuid}.db-JOURNAL`,
    `.sapilume-snapshot-${validUuid}.db-journal-extra`,
  ];
  const foreignPaths = foreignLeaves.map((leaf) => join(directory, leaf));
  for (const path of foreignPaths) writeFileSync(path, 'foreign');

  sweepWindowsSqliteBackupScratchFiles(directory);

  for (const path of foreignPaths) expect(existsSync(path), path).toBe(true);
});
