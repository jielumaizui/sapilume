import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { SqliteDatabase } from './database.js';

it('preserves nested rollback and independent later transactions on one connection', () => {
  const driver = new Database(':memory:');
  const db = new SqliteDatabase(driver);
  try {
    db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY)');
    const failure = new Error('nested failure');
    const insert = (id: number) => db.run('INSERT INTO records VALUES (?)', id);
    expect(
      db.transaction(() => {
        insert(1);
        expect(() =>
          db.transaction(() => {
            insert(2);
            throw failure;
          }),
        ).toThrow(failure);
        expect(db.inTransaction).toBe(true);
        db.transaction(() => insert(3));
        return 17;
      }),
    ).toBe(17);
    expect(db.inTransaction).toBe(false);
    expect(db.all('SELECT id FROM records ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }]);
    expect(() =>
      db.transaction(() => {
        db.transaction(() => insert(4));
        throw failure;
      }),
    ).toThrow(failure);
    expect(db.inTransaction).toBe(false);
    db.transaction(() => insert(5));
    expect(db.all('SELECT id FROM records ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }, { id: 5 }]);
  } finally {
    driver.close();
  }
});
