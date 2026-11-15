import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { assertDatabaseSourceIdentity, assertDatabaseSourceIdentityUnchanged, databaseSourceIdentity } from './database-source-identity.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-database-source-identity-'));
  directories.push(directory);
  const path = join(directory, 'source.db');
  writeFileSync(path, 'synthetic source');
  return path;
}

it('accepts the exact regular file and rejects replacement at the same path', () => {
  const sourcePath = fixture();
  const identity = databaseSourceIdentity(sourcePath);
  const expected = { sourcePath, expectedDev: identity.dev.toString(), expectedIno: identity.ino.toString() };
  expect(assertDatabaseSourceIdentity(expected)).toEqual(identity);
  expect(() => assertDatabaseSourceIdentityUnchanged(identity)).not.toThrow();
  expect(Object.isFrozen(identity)).toBe(true);
  renameSync(sourcePath, `${sourcePath}.retired`);
  writeFileSync(sourcePath, 'replacement source');
  expect(() => assertDatabaseSourceIdentity(expected)).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_CHANGED');
  expect(() => assertDatabaseSourceIdentityUnchanged(identity)).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_CHANGED');
});

it.each(['', '-1', '01', '1.5', 'NaN'])('rejects malformed native identity component %j before opening a source', (invalid) => {
  for (const [expectedDev, expectedIno] of [
    [invalid, '1'],
    ['1', invalid],
  ] as const) {
    expect(() => assertDatabaseSourceIdentity({ sourcePath: '', expectedDev, expectedIno })).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  }
});

it('rejects empty, missing and directory sources and a mismatched device', () => {
  const sourcePath = fixture();
  const identity = databaseSourceIdentity(sourcePath);
  for (const path of ['', `${sourcePath}.missing`, dirname(sourcePath)]) {
    expect(() => databaseSourceIdentity(path)).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  }
  expect(() => assertDatabaseSourceIdentity({ sourcePath, expectedDev: (identity.dev + 1n).toString(), expectedIno: identity.ino.toString() })).toThrow(
    'SQLITE_CHILD_SOURCE_IDENTITY_CHANGED',
  );
});
