import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteDatabase, type GroupedTuplePage } from './database.js';

type NativeGroupedStatement = Database.Statement & {
  getGroupedTuplePage(...values: unknown[]): GroupedTuplePage;
};

describe('bounded grouped SQL tuple pages', () => {
  let driver: Database.Database;
  let db: SqliteDatabase;
  const none = [0, 0, 0, 0] as const;
  const emptyPrefixes = { prefixes: ['[]', '[]', '[]', '[]'], prefixCounts: [0, 0, 0, 0] };
  beforeEach(() => {
    driver = new Database(':memory:');
    db = new SqliteDatabase(driver);
    db.exec('CREATE TABLE entries (id TEXT PRIMARY KEY, category TEXT NOT NULL, value TEXT)');
  });
  afterEach(() => db.close());

  const page = 'SELECT id, category, json_array(id,value) FROM entries WHERE id > ? ORDER BY id LIMIT 1024';
  const bucketPage = `SELECT id, CASE WHEN category='SELECTED' THEN CAST(id AS INTEGER) % 4 ELSE category END,
    json_array(id,value) FROM entries WHERE id > ? ORDER BY id LIMIT 1024`;
  const native = (sql: string): NativeGroupedStatement => driver.prepare(sql) as NativeGroupedStatement;

  it('preserves SQLite JSON encoding, ordered cursors and counts through empty and rejected pages', () => {
    expect(db.groupedTuplePage(page, 'SELECTED', none, '')).toEqual({
      rowCount: 0,
      lastKey: null,
      selectedCount: 0,
      members: '[]',
      counts: {},
      ...emptyPrefixes,
    });
    db.transaction(() => {
      for (let i = 0; i < 2050; i++) {
        db.run('INSERT INTO entries VALUES(?,?,?)', i.toString().padStart(5, '0'), i < 1024 ? 'REJECTED' : 'SELECTED', '引文\0"\\\n');
      }
    });
    const first = db.groupedTuplePage(page, 'SELECTED', none, '');
    expect(first).toEqual({ rowCount: 1024, lastKey: '01023', selectedCount: 0, members: '[]', counts: { REJECTED: 1024 }, ...emptyPrefixes });
    const second = db.groupedTuplePage(page, 'SELECTED', none, first.lastKey!);
    const third = db.groupedTuplePage(page, 'SELECTED', none, second.lastKey!);
    expect([second.rowCount, third.rowCount]).toEqual([1024, 2]);
    expect(JSON.parse(second.members).concat(JSON.parse(third.members))).toEqual(
      db.all<{ id: string; value: string }>('SELECT id,value FROM entries WHERE category=? ORDER BY id', 'SELECTED').map((r) => [r.id, r.value]),
    );
  });

  it('fails atomically on overflow and writes, then releases the statement and transaction', () => {
    db.transaction(() => {
      for (let i = 0; i < 1025; i++) db.run('INSERT INTO entries VALUES(?,?,?)', String(i), 'selected', null);
    });
    expect(() => db.transaction(() => db.groupedTuplePage('SELECT id,category,json_array(id,value) FROM entries', 'selected', none))).toThrow('1024');
    expect(db.inTransaction).toBe(false);
    expect(() => db.groupedTuplePage('DELETE FROM entries RETURNING id,category,value', 'selected', none)).toThrow('readonly');
    expect(db.get<{ n: number }>('SELECT count(*) n FROM entries')?.n).toBe(1025);
    expect(db.groupedTuplePage(page, 'selected', none, '').rowCount).toBe(1024);
  });

  it('defines result fields without invoking inherited setters', () => {
    let calls = 0;
    const fields = ['rowCount', 'lastKey', 'selectedCount', 'members', 'counts', 'prefixes', 'prefixCounts', '__proto__'];
    const previous = fields.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
    try {
      for (const key of fields)
        Object.defineProperty(Object.prototype, key, {
          configurable: true,
          set() {
            calls++;
            throw new Error('inherited setter');
          },
        });
      db.run('INSERT INTO entries VALUES(?,?,?)', 'a', '__proto__', 'v');
      const result = db.groupedTuplePage(page.replace('id, category,', 'id, 0,'), '__proto__', [1, 0, 0, 0], '');
      expect(calls).toBe(0);
      expect(result.rowCount).toBe(1);
      expect(Object.hasOwn(result.counts, '__proto__')).toBe(true);
      expect(result.counts['__proto__']).toBe(1);
      expect(Object.hasOwn(result.prefixes, '0')).toBe(true);
      expect(Object.hasOwn(result.prefixCounts, '0')).toBe(true);
      expect(result.prefixCounts).toEqual([1, 0, 0, 0]);
    } finally {
      fields.forEach((key, i) => {
        if (previous[i]) Object.defineProperty(Object.prototype, key, previous[i]!);
        else Reflect.deleteProperty(Object.prototype, key);
      });
    }
  });

  it('returns each bounded prefix as unchanged SQL tuple bytes without changing members', () => {
    for (let i = 0; i < 24; i++) db.run('INSERT INTO entries VALUES(?,?,?)', String(i).padStart(5, '0'), i % 5 === 0 ? 'REJECTED' : 'SELECTED', '雪\0😀"\\\n');
    const actual = db.groupedTuplePage(bucketPage, 'SELECTED', [1, 2, 3, 0], '');
    const rows = db.all<{ id: string; value: string; bucket: number }>(
      "SELECT id,value,CAST(id AS INTEGER)%4 AS bucket FROM entries WHERE category='SELECTED' ORDER BY id",
    );
    expect(JSON.parse(actual.members)).toEqual(rows.map((row) => [row.id, row.value]));
    expect(actual.prefixCounts).toEqual([1, 2, 3, 0]);
    for (let bucket = 0; bucket < 4; bucket++) {
      expect(JSON.parse(actual.prefixes[bucket]!)).toEqual(
        rows
          .filter((row) => row.bucket === bucket)
          .slice(0, [1, 2, 3, 0][bucket])
          .map((row) => [row.id, row.value]),
      );
      expect(Buffer.byteLength(actual.prefixes[bucket]!)).toBeLessThanOrEqual(Buffer.byteLength(actual.members));
    }
    expect(actual.rowCount).toBe(24);
    expect(actual.counts).toEqual({ REJECTED: 5, SELECTED: 19 });
  });

  it('keeps cross-page prefix capacity bounded while reading all rejected and later rows', () => {
    db.transaction(() => {
      for (let i = 0; i < 4098; i++) db.run('INSERT INTO entries VALUES(?,?,?)', String(i).padStart(5, '0'), i < 2050 ? 'REJECTED' : 'SELECTED', 'v');
    });
    const capacities: [number, number, number, number] = [80, 80, 80, 80];
    const collected: [string, string][][] = [[], [], [], []];
    let cursor = '';
    let rows = 0;
    let selected = 0;
    for (;;) {
      const result = db.groupedTuplePage(bucketPage, 'SELECTED', capacities, cursor);
      rows += result.rowCount;
      selected += result.selectedCount;
      for (let bucket = 0; bucket < 4; bucket++) {
        const tuples = JSON.parse(result.prefixes[bucket]!) as [string, string][];
        expect(tuples).toHaveLength(result.prefixCounts[bucket]!);
        collected[bucket]!.push(...tuples);
        capacities[bucket]! -= tuples.length;
        expect(capacities[bucket]).toBeGreaterThanOrEqual(0);
      }
      if (result.rowCount < 1024) break;
      cursor = result.lastKey!;
    }
    expect(rows).toBe(4098);
    expect(selected).toBe(2048);
    expect(collected.map((tuples) => tuples.length)).toEqual([80, 80, 80, 80]);
    for (let bucket = 0; bucket < 4; bucket++) {
      expect(collected[bucket]).toEqual(
        db
          .all<{ id: string; value: string }>("SELECT id,value FROM entries WHERE category='SELECTED' AND CAST(id AS INTEGER)%4=? ORDER BY id LIMIT 80", bucket)
          .map((row) => [row.id, row.value]),
      );
    }
  });

  it('accepts an unbucketed text group and keeps classification out of complete members', () => {
    db.run('INSERT INTO entries VALUES(?,?,?)', 'a', 'SELECTED', 'v');
    const result = db.groupedTuplePage(page, 'SELECTED', [80, 80, 80, 80], '');
    expect(result.members).toBe('[["a","v"]]');
    expect(result).toMatchObject(emptyPrefixes);
  });

  it('keeps arbitrary text classifications distinct from numeric buckets', () => {
    const statement = native('SELECT ?,?,json_array(?,?)');
    for (const group of ['0', '', 'OTHER', '雪\0group', '__proto__']) {
      const result = statement.getGroupedTuplePage('a', group, 'a', 'v', group, new Float64Array([80, 80, 80, 80]));
      expect(result.selectedCount).toBe(1);
      expect(result.members).toBe('[["a","v"]]');
      expect(Object.hasOwn(result.counts, group)).toBe(true);
      expect(result.counts[group]).toBe(1);
      expect(result).toMatchObject(emptyPrefixes);
    }
    const rejected = statement.getGroupedTuplePage('a', '0', 'a', 'v', 'SELECTED', new Float64Array([80, 80, 80, 80]));
    expect(rejected).toMatchObject({ selectedCount: 0, members: '[]', counts: { '0': 1 }, ...emptyPrefixes });
  });

  it('normalizes every numeric bucket to the caller-selected group without adding a second count', () => {
    const statement = native("SELECT CAST(value AS TEXT),value,json_array(value,'v') FROM json_each('[0,1,2,3]') ORDER BY value");
    const result = statement.getGroupedTuplePage('custom-selected', new Float64Array([1, 1, 1, 1]));
    expect(result).toMatchObject({ rowCount: 4, selectedCount: 4, counts: { 'custom-selected': 4 }, prefixCounts: [1, 1, 1, 1] });
    expect(JSON.parse(result.members)).toEqual([
      [0, 'v'],
      [1, 'v'],
      [2, 'v'],
      [3, 'v'],
    ]);
    result.prefixes.forEach((prefix, bucket) => expect(JSON.parse(prefix)).toEqual([[bucket, 'v']]));
  });

  it.each([
    [42, 'REJECTED', '[]'],
    ['a', 'REJECTED', 42],
  ])('preserves text key and tuple validation: %s/%s/%s', (key, group, tuple) => {
    const statement = native('SELECT ?,?,?');
    expect(() => statement.getGroupedTuplePage(key, group, tuple, 'SELECTED', new Float64Array(4))).toThrow('text key and JSON tuple');
    expect(statement.getGroupedTuplePage('a', 'SELECTED', '[]', 'SELECTED', new Float64Array(4)).members).toBe('[[]]');
  });

  it.each([-1n, 4n, 42n, 0, 42, 1.5, null, Buffer.from([0])])('rejects invalid classification %s even with zero capacity', (classification) => {
    const statement = native('SELECT \'a\',?,\'["a","v"]\'');
    expect(() => statement.getGroupedTuplePage(classification, 'SELECTED', new Float64Array(none))).toThrow('text group or integer bucket');
    const recovered = statement.getGroupedTuplePage('REJECTED', 'SELECTED', new Float64Array(none));
    expect(recovered).toMatchObject({ rowCount: 1, selectedCount: 0, members: '[]', counts: { REJECTED: 1 } });
    expect(db.inTransaction).toBe(false);
  });

  it('validates later classifications after the prefix capacity has filled', () => {
    const statement = native('SELECT \'a\' AS id,0,\'["a","v"]\' UNION ALL SELECT \'b\',?,\'["b","v"]\' ORDER BY id');
    expect(() => statement.getGroupedTuplePage(4n, 'SELECTED', new Float64Array([1, 0, 0, 0]))).toThrow('bucket');
    expect(driver.prepare('SELECT typeof(?) AS storage').get(0)).toEqual({ storage: 'real' });
    expect(driver.prepare('SELECT typeof(?) AS storage').get(0n)).toEqual({ storage: 'integer' });
    expect(() => statement.getGroupedTuplePage(0, 'SELECTED', new Float64Array([1, 0, 0, 0]))).toThrow('bucket');
    const result = statement.getGroupedTuplePage(0n, 'SELECTED', new Float64Array([1, 0, 0, 0]));
    expect(result.selectedCount).toBe(2);
    expect(result.prefixCounts).toEqual([1, 0, 0, 0]);
    expect(result.members).toBe('[["a","v"],["b","v"]]');
  });

  it.each([[], [0, 0, 0], [0, 0, 0, 0, 0], [-1, 0, 0, 0], [81, 0, 0, 0], [0.5, 0, 0, 0], [NaN, 0, 0, 0], [Infinity, 0, 0, 0]])(
    'rejects malformed prefix capacities %j before consuming the statement',
    (...caps) => {
      const statement = native('SELECT \'a\',0,\'["a","v"]\'');
      expect(() => statement.getGroupedTuplePage('SELECTED', new Float64Array(caps))).toThrow('prefix capacit');
      expect(statement.getGroupedTuplePage('SELECTED', new Float64Array([1, 0, 0, 0])).prefixCounts).toEqual([1, 0, 0, 0]);
    },
  );

  it('rejects other typed arrays and detached buffers before consuming the statement', () => {
    const statement = native('SELECT \'a\',0,\'["a","v"]\'');
    for (const caps of [[0, 0, 0, 0], new Int32Array(4), new Float32Array(4)]) {
      expect(() => statement.getGroupedTuplePage('SELECTED', caps)).toThrow('Float64Array');
    }
    const caps = new Float64Array(4);
    structuredClone(caps.buffer, { transfer: [caps.buffer] });
    expect(() => statement.getGroupedTuplePage('SELECTED', caps)).toThrow('prefix capacit');
    expect(statement.getGroupedTuplePage('SELECTED', new Float64Array(4)).rowCount).toBe(1);
  });

  it('preserves prebound parameters and rejects additional bindings without consuming them', () => {
    const statement = native("SELECT ?, 0, json_array(?, 'v')");
    statement.bind('a', 'a');
    expect(() => statement.getGroupedTuplePage('extra', 'SELECTED', new Float64Array([1, 0, 0, 0]))).toThrow('already has bound');
    expect(statement.getGroupedTuplePage('SELECTED', new Float64Array([1, 0, 0, 0])).members).toBe('[["a","v"]]');
  });

  it('preserves SQLite errors and releases busy, bindings and transaction state after a failing row', () => {
    driver.function('fail_bucket', () => {
      throw new Error('bucket SQL failure');
    });
    expect(() => db.transaction(() => db.groupedTuplePage('SELECT \'a\',fail_bucket(),\'["a","v"]\'', 'SELECTED', [1, 0, 0, 0]))).toThrow('bucket SQL failure');
    expect(db.inTransaction).toBe(false);
    const statement = native("SELECT 'a',0,json_array('a',?)");
    expect(() => statement.getGroupedTuplePage('SELECTED', new Float64Array(4))).toThrow();
    expect(statement.getGroupedTuplePage('v', 'SELECTED', new Float64Array([1, 0, 0, 0])).members).toBe('[["a","v"]]');
  });

  it('requires exactly three readonly flat columns and rejects the retired four-column shape', () => {
    for (const sql of ["SELECT 'a','SELECTED'", "SELECT 'a','SELECTED','[]',NULL"]) {
      expect(() => db.groupedTuplePage(sql, 'SELECTED', none)).toThrow('three readonly flat');
    }
    const statement = native("SELECT 'a','SELECTED','[]'");
    statement.raw();
    expect(() => statement.getGroupedTuplePage('SELECTED', new Float64Array(4))).toThrow('three readonly flat');
    statement.raw(false);
    expect(statement.getGroupedTuplePage('SELECTED', new Float64Array(4)).members).toBe('[[]]');
  });
});
