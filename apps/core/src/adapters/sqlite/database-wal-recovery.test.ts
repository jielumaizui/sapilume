import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

it('publishes a multi-page WAL transaction only when its complete commit frame is recoverable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-recovery-'));
  const path = join(directory, 'writer.db');
  const writer = new Database(path);
  try {
    writer.pragma('page_size = 4096');
    writer.pragma('journal_mode = WAL');
    writer.pragma('synchronous = FULL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec('CREATE TABLE payload(id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)');
    writer.pragma('wal_checkpoint(TRUNCATE)');
    const bytes = Buffer.alloc(128 * 1024, 0x73);
    writer.prepare('INSERT INTO payload VALUES (1, ?)').run(bytes);

    const wal = readFileSync(`${path}-wal`);
    const pageSize = wal.readUInt32BE(8);
    const frameSize = 24 + pageSize;
    let commit = 32;
    while (commit + frameSize <= wal.length && wal.readUInt32BE(commit + 4) === 0) commit += frameSize;
    expect(commit).toBeGreaterThan(32 + 2 * frameSize);
    expect(commit + frameSize).toBeLessThanOrEqual(wal.length);
    for (const length of [32 + frameSize, commit + 24, commit + frameSize - 1, commit + frameSize]) {
      const snapshot = join(directory, `prefix-${length}.db`);
      copyFileSync(path, snapshot);
      writeFileSync(`${snapshot}-wal`, wal.subarray(0, length));
      const recovered = new Database(snapshot, { fileMustExist: true });
      try {
        expect(recovered.prepare('SELECT id, bytes FROM payload').all()).toEqual(length === commit + frameSize ? [{ id: 1, bytes }] : []);
        expect(recovered.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        recovered.close();
      }
    }
  } finally {
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
