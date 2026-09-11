import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openTransientScratchDatabase } from '../../composition/database-platform-policy.js';
import type { SqliteDatabase } from './database.js';
import { SqlitePortableArchiveRelationshipIndex } from './portable-archive-relationship-index.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];

function indexIn(root: string): SqlitePortableArchiveRelationshipIndex {
  const path = join(root, 'relations.sqlite');
  writeFileSync(path, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return SqlitePortableArchiveRelationshipIndex.open({
    path,
    busyTimeoutMs: 1_000,
    fail: () => {
      throw new Error('portable relationship index rejected');
    },
  });
}

function index(): SqlitePortableArchiveRelationshipIndex {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-relations-'));
  roots.push(root);
  return indexIn(root);
}

afterEach(() => {
  productionResourceCleanupPolicy.run('relationship index fixture cleanup failed', [
    ...databases.splice(0).map((database) => () => {
      if (database.isOpen) database.close();
    }),
    ...roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  ]);
});

describe('portable archive relationship index', () => {
  it('keeps only one canonical value per relation key and streams sorted entries', () => {
    const subject = index();
    try {
      subject.put('sources', 'source-b', { userId: 'user-1' });
      subject.put('sources', 'source-a', { userId: 'user-1' });
      expect(subject.get('sources', 'source-b')).toEqual({ userId: 'user-1' });
      expect([...subject.entries('sources')]).toEqual([
        ['source-a', { userId: 'user-1' }],
        ['source-b', { userId: 'user-1' }],
      ]);
      expect(() => subject.put('sources', 'source-a', { userId: 'user-2' })).toThrow('portable relationship index rejected');
      subject.replace('sources', 'source-a', { userId: 'user-2' });
      expect(subject.get('sources', 'source-a')).toEqual({ userId: 'user-2' });
    } finally {
      subject.close();
    }
  });

  it('round-trips a DELETION_GENERATION scalar through the production relationship index', () => {
    const subject = index();
    try {
      subject.put('deletion-generations', 'source\0source-1', 9);
      expect(subject.get('deletion-generations', 'source\0source-1')).toBe(9);
      expect([...subject.entries('deletion-generations')]).toEqual([['source\0source-1', 9]]);
    } finally {
      subject.close();
    }
  });

  it('closes the acquired database when relationship table creation fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-relations-create-failure-'));
    roots.push(root);
    const path = join(root, 'relations.sqlite');
    writeFileSync(path, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const database = openTransientScratchDatabase({ filePath: path, busyTimeoutMs: 1_000, maximumBytes: 4 * 1024 * 1024 * 1024 });
    if (process.platform === 'win32') databases.push(database);
    const primary = new Error('CREATE_RELATIONSHIP_TABLE_FAILED');
    vi.spyOn(database, 'exec').mockImplementationOnce(() => {
      throw primary;
    });

    let failure: unknown;
    try {
      SqlitePortableArchiveRelationshipIndex.open(
        {
          path,
          busyTimeoutMs: 1_000,
          fail: () => {
            throw new Error('portable relationship index rejected');
          },
        },
        () => database,
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(primary);
    expect(() => rmSync(root, { recursive: true })).not.toThrow();
    roots.splice(roots.indexOf(root), 1);
  });

  it('preserves both table creation and database cleanup failures', () => {
    const primary = new Error('CREATE_RELATIONSHIP_TABLE_FAILED');
    const cleanup = new Error('RELATIONSHIP_DATABASE_CLOSE_FAILED');
    const database = {
      exec: vi.fn(() => {
        throw primary;
      }),
      close: vi.fn(() => {
        throw cleanup;
      }),
    } as unknown as SqliteDatabase;

    let failure: unknown;
    try {
      SqlitePortableArchiveRelationshipIndex.open(
        {
          path: 'reserved-relationship-index.sqlite',
          busyTimeoutMs: 1_000,
          fail: () => {
            throw new Error('portable relationship index rejected');
          },
        },
        () => database,
      );
    } catch (error) {
      failure = error;
    }
    expect(database.close).toHaveBeenCalledTimes(1);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([primary, cleanup]);
  });

  it('rejects a relation value that exceeds the derived-reference contract', () => {
    const subject = index();
    try {
      expect(() => subject.put('sources', 'source-a', 'x'.repeat(4 * 1024))).toThrow('portable relationship index rejected');
    } finally {
      subject.close();
    }
  });

  it('opens the reserved relationship file beyond the Windows MAX_PATH boundary', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-relations-long-'));
    roots.push(root);
    const deep = join(root, 'a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80));
    mkdirSync(deep, { recursive: true });
    expect(join(deep, 'relations.sqlite').length).toBeGreaterThan(260);
    const subject = indexIn(deep);
    try {
      subject.put('sources', 'source-a', { userId: 'user-1' });
      expect(subject.get('sources', 'source-a')).toEqual({ userId: 'user-1' });
    } finally {
      subject.close();
    }
  });
});
