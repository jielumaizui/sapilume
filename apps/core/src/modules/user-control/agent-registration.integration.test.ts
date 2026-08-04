import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { UserControl } from './user-control.js';

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to throw');
}

describe('UserControl agent registrations and connection preferences', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-agents-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('registers a supported agent with its initial preference in one authority', () => {
    const registered = userControl.registerAgent('codex', 'enabled');

    expect(registered.agentType).toBe('codex');
    expect(registered.preference).toBe('enabled');
    expect(registered.agentRegistrationId).toEqual(expect.any(String));
    expect(userControl.listAgentConnections()).toEqual([registered]);

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.listAgentConnections()).toEqual([registered]);
  });

  it('returns the existing registration on a repeated register without touching the preference', () => {
    const registered = userControl.registerAgent('codex', 'enabled');
    userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'disabled');

    const again = userControl.registerAgent('codex', 'enabled');

    expect(again).toEqual({ ...registered, preference: 'disabled' });
    expect(userControl.listAgentConnections()).toEqual([again]);
  });

  it('changes the connection preference only for known registrations', () => {
    const registered = userControl.registerAgent('codex', 'disabled');

    const updated = userControl.setAgentConnectionPreference(
      registered.agentRegistrationId,
      'enabled',
    );
    expect(updated).toEqual({ ...registered, preference: 'enabled' });

    expect(
      thrownBy(() => userControl.setAgentConnectionPreference('missing-agent', 'enabled')),
    ).toMatchObject({ code: 'AGENT_REGISTRATION_UNKNOWN' });
  });

  it('treats an unchanged preference as an idempotent no-op', () => {
    const registered = userControl.registerAgent('codex', 'enabled');

    const unchanged = userControl.setAgentConnectionPreference(
      registered.agentRegistrationId,
      'enabled',
    );

    expect(unchanged).toEqual(registered);
  });

  it('fails closed when a registration lost its preference row', () => {
    const registered = userControl.registerAgent('codex', 'enabled');
    db.exec('PRAGMA foreign_keys = OFF');
    db.run(
      'DELETE FROM uc_agent_connection_preferences WHERE agent_registration_id = ?',
      registered.agentRegistrationId,
    );
    db.exec('PRAGMA foreign_keys = ON');

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(thrownBy(() => reloaded.listAgentConnections())).toMatchObject({
      code: 'USER_CONTROL_STATE_CORRUPT',
    });
  });

  it('keeps registration ids stable across preference changes', () => {
    const registered = userControl.registerAgent('codex', 'disabled');
    userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'enabled');
    userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'disabled');

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.listAgentConnections()).toEqual([registered]);
  });
});
