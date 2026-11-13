import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openTransientScratchDatabase } from '../../composition/database-platform-policy.js';
import type { SqliteDatabase } from './database.js';
import { SqlitePortableArchiveRelationshipIndex } from './portable-archive-relationship-index.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { parsePortableCapabilityProvenance } from '../../composition/portable-capability-source-semantic.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];

function indexIn(root: string, opened?: (database: SqliteDatabase) => void): SqlitePortableArchiveRelationshipIndex {
  const path = join(root, 'relations.sqlite');
  writeFileSync(path, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return SqlitePortableArchiveRelationshipIndex.open(
    {
      path,
      busyTimeoutMs: 1_000,
      fail: () => {
        throw new Error('portable relationship index rejected');
      },
    },
    (input) => {
      const database = openTransientScratchDatabase(input);
      opened?.(database);
      return database;
    },
  );
}

function index(opened?: (database: SqliteDatabase) => void): SqlitePortableArchiveRelationshipIndex {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-relations-'));
  roots.push(root);
  return indexIn(root, opened);
}

function maximumProvenance() {
  const inputRefs = Array.from({ length: 64 }, (_, i) => ({
    sourceId: `s${i}`.padEnd(64, 's'),
    sourceRevisionId: `r${i}`.padEnd(64, 'r'),
    evidenceSpanId: `e${i}`.padEnd(64, 'e'),
  }));
  inputRefs[0]!.sourceId += 's'.repeat(16384 - Buffer.byteLength(JSON.stringify(inputRefs)));
  const value = { methodVersion: '\u0001'.repeat(128), methodDigest: 'a'.repeat(64), inputRefs };
  expect(Buffer.byteLength(JSON.stringify(inputRefs))).toBe(16384);
  expect(Buffer.byteLength(canonicalJsonScj1(value))).toBe(17267);
  expect(parsePortableCapabilityProvenance(value)).toEqual(value);
  return value;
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
  it('roundtrips the complete legal 17267-byte capability provenance through put, get, entries and replace', () => {
    const subject = index();
    const maximum = maximumProvenance();
    const small = { ...maximum, methodVersion: 'v1', inputRefs: [maximum.inputRefs[1]!] };
    try {
      expect(() => {
        subject.put('capability-sources', 'result', maximum);
        expect(subject.get('capability-sources', 'result')).toEqual(maximum);
        expect([...subject.entries('capability-sources')]).toEqual([['result', maximum]]);
      }).not.toThrow();
      expect(() => subject.put('capability-sources', 'result', small)).toThrow('portable relationship index rejected');
      subject.replace('capability-sources', 'result', small);
      expect(subject.get('capability-sources', 'result')).toEqual(small);
      subject.replace('capability-sources', 'result', maximum);
      expect([...subject.entries('capability-sources')]).toEqual([['result', maximum]]);
      const oversized = { ...maximum, inputRefs: maximum.inputRefs.map((ref, i) => (i === 0 ? { ...ref, sourceId: `${ref.sourceId}x` } : ref)) };
      expect(Buffer.byteLength(canonicalJsonScj1(oversized))).toBe(17268);
      expect(() => parsePortableCapabilityProvenance(oversized)).toThrow();
      expect(() => parsePortableCapabilityProvenance({ ...maximum, methodVersion: `${maximum.methodVersion}x` })).toThrow();
      expect(() => subject.replace('capability-sources', 'result', oversized)).toThrow('portable relationship index rejected');
      expect(subject.get('capability-sources', 'result')).toEqual(maximum);
      expect(() => subject.put('capability-sources', 'too-large', oversized)).toThrow('portable relationship index rejected');
      expect(subject.get('capability-sources', 'too-large')).toBeUndefined();
      expect(() => subject.replace('capability-sources', 'missing', small)).toThrow('portable relationship index rejected');
    } finally {
      subject.close();
    }
    expect(() => subject.get('capability-sources', 'result')).toThrow('portable relationship index rejected');
    expect(() => [...subject.entries('capability-sources')]).toThrow('portable relationship index rejected');
  });

  it('retains 4096-byte limits for every other relationship kind', () => {
    const subject = index();
    try {
      for (const kind of ['sources', 'capability-source', 'CAPABILITY-SOURCES']) {
        for (const bytes of [4095, 4096]) {
          const value = 'x'.repeat(bytes - 2);
          subject.put(kind, `size-${bytes}`, value);
          expect(subject.get(kind, `size-${bytes}`)).toBe(value);
        }
        expect(() => subject.put(kind, 'over', 'x'.repeat(4095))).toThrow('portable relationship index rejected');
        expect(() => subject.replace(kind, 'size-4096', 'x'.repeat(4095))).toThrow('portable relationship index rejected');
        expect(subject.get(kind, 'size-4096')).toBe('x'.repeat(4094));
      }
    } finally {
      subject.close();
    }
  });

  it.each(['capability-sources', 'sources'])('rejects oversized or noncanonical stored bytes in both readers for %s', (kind) => {
    let database!: SqliteDatabase;
    const subject = index((opened) => (database = opened));
    try {
      subject.put(kind, 'entry', 0);
      const oversized = Buffer.from(canonicalJsonScj1('x'.repeat((kind === 'capability-sources' ? 17267 : 4096) - 1)));
      for (const bytes of [oversized, Buffer.from(' {"value":1}')]) {
        database.run('UPDATE portable_archive_relationship_index SET value_scj1 = ? WHERE relation_kind = ?', bytes, kind);
        expect(() => subject.get(kind, 'entry')).toThrow('portable relationship index rejected');
        expect(() => [...subject.entries(kind)]).toThrow('portable relationship index rejected');
      }
    } finally {
      subject.close();
    }
  });

  it('retains the actual 500000-entry limit while replacement does not consume another entry', () => {
    let database!: SqliteDatabase;
    const subject = index((opened) => (database = opened));
    try {
      database.transaction(() => {
        for (let i = 0; i < 500_000; i += 1) subject.put('sources', String(i), 0);
        subject.replace('sources', '0', 1);
        expect(() => subject.put('sources', 'over-limit', 0)).toThrow('portable relationship index rejected');
      });
      expect(database.get('SELECT COUNT(*) AS count FROM portable_archive_relationship_index')).toEqual({ count: 500_000 });
      expect(subject.get('sources', '0')).toBe(1);
    } finally {
      subject.close();
    }
  }, 30_000);

  it('keeps the 4GiB page cap and closes after an actual bounded SQLITE_FULL fault', () => {
    let database!: SqliteDatabase;
    const subject = index((opened) => (database = opened));
    try {
      expect(database.get('PRAGMA page_size')).toEqual({ page_size: 4096 });
      expect(database.get('PRAGMA max_page_count')).toEqual({ max_page_count: 1048576 });
      const pages = database.get<{ page_count: number }>('PRAGMA page_count')!.page_count;
      database.exec(`PRAGMA max_page_count = ${pages + 1}`);
      let failure: unknown;
      const run = database.run.bind(database);
      const spy = vi.spyOn(database, 'run').mockImplementation((sql, ...params) => {
        try {
          return run(sql, ...params);
        } catch (error) {
          failure = error;
          throw error;
        }
      });
      try {
        expect(() => subject.put('capability-sources', 'max-value', maximumProvenance())).toThrow('portable relationship index rejected');
        expect(failure).toMatchObject({ code: 'SQLITE_FULL' });
      } finally {
        spy.mockRestore();
      }
    } finally {
      subject.close();
    }
    expect(database.isOpen).toBe(false);
  });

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
