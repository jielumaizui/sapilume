import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

it.each(['transaction', 'iterator', 'progress-callback'] as const)('backs up the original connection snapshot held by %s', async (kind) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-backup-connection-'));
  const sourcePath = join(directory, 'source.db');
  const source = new Database(sourcePath);
  const writer = new Database(sourcePath);
  let iterator: IterableIterator<unknown> | undefined;
  let destination: Database.Database | undefined;
  try {
    source.pragma('journal_mode = WAL');
    source.exec(
      "CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('before'); CREATE TABLE body(value BLOB); INSERT INTO body VALUES (zeroblob(8388608))",
    );
    const pinAndWrite = (): void => {
      if (kind === 'iterator') {
        iterator = source.prepare('SELECT value FROM marker').iterate();
        expect(iterator.next().value).toEqual({ value: 'before' });
        expect(source.inTransaction).toBe(false);
      } else source.exec('BEGIN');
      expect(source.prepare('SELECT value FROM marker').pluck().get()).toBe('before');
      writer.exec("UPDATE marker SET value = 'after'");
    };
    if (kind !== 'progress-callback') pinAndWrite();
    let progressCalls = 0;
    const destinationPath = join(directory, 'copy.db');
    await source.backup(destinationPath, {
      progress: () => {
        if (++progressCalls === 1 && kind === 'progress-callback') pinAndWrite();
        return 32;
      },
    });
    destination = new Database(destinationPath, { readonly: true });
    expect(progressCalls).toBeGreaterThan(2);
    expect(destination.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(destination.prepare('SELECT value FROM marker').pluck().get()).toBe('before');
    expect(writer.prepare('SELECT value FROM marker').pluck().get()).toBe('after');
    expect(destination.prepare('SELECT length(value) FROM body').pluck().get()).toBe(8 * 1024 * 1024);
  } finally {
    iterator?.return?.();
    destination?.close();
    writer.close();
    source.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['wal', 'delete'] as const)('preserves %s source writes between copy steps and rolls back a rejected partial target', async (mode) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-backup-progress-'));
  const source = new Database(join(directory, 'source.db'));
  try {
    source.pragma(`journal_mode = ${mode}`);
    source.exec(
      "CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('before'); CREATE TABLE body(value BLOB); INSERT INTO body VALUES (zeroblob(8388608))",
    );
    for (const existing of [false, true]) {
      const path = join(directory, existing ? 'existing.db' : 'new.db');
      let inode: number | undefined;
      if (existing) {
        const old = new Database(path);
        old.exec("CREATE TABLE original(value TEXT); INSERT INTO original VALUES ('retain')");
        old.close();
        inode = statSync(path).ino;
      }
      const failure = new Error('caller rejected partial backup');
      let calls = 0;
      await expect(
        source.backup(path, {
          progress: (progress) => {
            if (++calls === 3) {
              expect(progress.remainingPages).toBeGreaterThan(0);
              expect(progress.remainingPages).toBeLessThan(progress.totalPages);
              throw failure;
            }
            return 32;
          },
        }),
      ).rejects.toBe(failure);
      expect(existsSync(path)).toBe(existing);
      if (existing) {
        expect(statSync(path).ino).toBe(inode);
        const retained = new Database(path, { readonly: true });
        try {
          expect(retained.prepare('SELECT value FROM original').pluck().get()).toBe('retain');
        } finally {
          retained.close();
        }
      }
      calls = 0;
      await source.backup(path, {
        progress: () => {
          if (++calls === 3) source.exec("UPDATE marker SET value = 'after'");
          return 32;
        },
      });
      const restored = new Database(path, { readonly: true });
      try {
        expect(restored.prepare('SELECT value FROM marker').pluck().get()).toBe('after');
        expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        restored.close();
      }
    }
  } finally {
    source.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
