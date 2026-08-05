import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UserControl } from '../../modules/user-control/user-control.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteUserControlRepository } from './user-control-repository.js';
import { SqliteAgentSessionRepository } from './agent-session-repository.js';

describe('SqliteAgentSessionRepository bounds', () => {
  let dir: string;
  let db: SqliteDatabase;
  let registrationId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-agent-session-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    const userControl = new UserControl(new SqliteUserControlRepository(db));
    registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('preserves real last-seen values and evicts only the least-recent session', () => {
    const sessions = new SqliteAgentSessionRepository(db, 2);
    const opened = sessions.openNext(registrationId, 'installation-1', 'agent-session-1', 'old');
    db.run(
      'UPDATE lag_agent_sessions SET native_sessions_last_seen = ? WHERE agent_session_id = ?',
      JSON.stringify({ old: 1, recent: 2 }),
      opened.agentSessionId,
    );

    expect(sessions.observeNativeSession(registrationId, 'new').activeNativeSessionIds).toEqual([
      'new',
      'recent',
    ]);
    const stored = JSON.parse(
      db.get<{ value: string }>(
        'SELECT native_sessions_last_seen AS value FROM lag_agent_sessions WHERE agent_session_id = ?',
        opened.agentSessionId,
      )?.value as string,
    ) as Record<string, number>;
    expect(stored['recent']).toBe(2);
    expect(stored['new']).toBeGreaterThan(2);

    expect(sessions.endNativeSession(registrationId, 'recent')).toBe(true);
    expect(sessions.findOpen(registrationId)?.activeNativeSessionIds).toEqual(['new']);
  });

  it('keeps generation monotonic while pruning transient closed history', () => {
    const sessions = new SqliteAgentSessionRepository(db, 2);
    sessions.openNext(registrationId, 'installation-1', 'agent-session-1', 'native-1');
    sessions.closeOpen(registrationId);
    expect(
      sessions.openNext(registrationId, 'installation-1', 'agent-session-2', 'native-2')
        .generation,
    ).toBe(2);
    sessions.closeOpen(registrationId);
    expect(
      sessions.openNext(registrationId, 'installation-1', 'agent-session-3', 'native-3')
        .generation,
    ).toBe(3);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM lag_agent_sessions')?.n,
    ).toBe(1);
  });
});
