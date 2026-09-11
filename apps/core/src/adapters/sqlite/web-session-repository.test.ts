import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { SqliteWebSessionRepository } from './web-session-repository.js';

let database: SqliteDatabase | undefined;
let directory: string | undefined;

afterEach(() => {
  productionResourceCleanupPolicy.run('web session fixture cleanup failed', [
    () => vi.restoreAllMocks(),
    () => database?.close(),
    () => {
      if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    },
  ]);
  database = undefined;
  directory = undefined;
});

describe('SQLite web sessions', () => {
  it('coalesces Windows last-seen writes without weakening verification or expiry', () => {
    directory = mkdtempSync(join(tmpdir(), 'sapilume-web-session-'));
    database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    runMigrations(database, defaultMigrationsDir);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const sessions = new SqliteWebSessionRepository(database, 10_000);
    const issued = sessions.issue();
    const token = `${issued.sessionId}.${issued.secret}`;
    const lastSeen = () =>
      database!.get<{ last_seen_at_ms: number }>('SELECT last_seen_at_ms FROM app_web_sessions WHERE session_id = ?', issued.sessionId)!.last_seen_at_ms;

    now.mockReturnValue(1_500);
    const verified = sessions.verify(token);
    expect(verified).toEqual({ sessionId: issued.sessionId, csrfToken: issued.csrfToken });
    expect(sessions.verifyCsrfToken(verified!, issued.csrfToken)).toBe(true);
    expect(lastSeen()).toBe(process.platform === 'win32' ? 1_000 : 1_500);

    now.mockReturnValue(2_001);
    expect(sessions.verify(token)).not.toBeNull();
    expect(lastSeen()).toBe(2_001);

    now.mockReturnValue(11_001);
    expect(sessions.verify(token)).toBeNull();
  });
});
