import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { UserControl } from './user-control.js';
import { CODEX_AGENT_TYPE } from './agent-catalog.js';
import { agentTypeId } from './user-control-contract.js';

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
  const directories: string[] = [];
  const databases: SqliteDatabase[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-agents-'));
    directories.push(dir);
    db = openDatabase(join(dir, 'test.db'), 5000);
    databases.push(db);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
  });

  afterEach(() => {
    runAllCleanups('agent registration fixture cleanup failed', [
      ...databases
        .splice(0)
        .reverse()
        .map((database) => () => database.close()),
      ...directories
        .splice(0)
        .reverse()
        .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
    ]);
  });

  it('registers a supported agent with its initial preference in one authority', () => {
    const registered = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');

    expect(registered.agentType).toBe('codex');
    expect(registered.preference).toBe('enabled');
    expect(registered.agentRegistrationId).toEqual(expect.any(String));
    expect(userControl.listAgentConnections()).toEqual([registered]);

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.listAgentConnections()).toEqual([registered]);
  });

  it('rejects an open identifier that is not in the current build catalog', () => {
    expect(thrownBy(() => userControl.registerAgent(agentTypeId('future-agent'), 'enabled'))).toMatchObject({
      code: 'AGENT_TYPE_NOT_SUPPORTED',
    });
    expect(userControl.listAgentConnections()).toEqual([]);
  });

  it('fails closed when persisted state names an agent outside the current build catalog', () => {
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      'future-registration',
      'future-agent',
      'primary',
      1,
      1,
    );
    db.run(
      `INSERT INTO uc_agent_connection_preferences
         (agent_registration_id, preference, updated_at_ms) VALUES (?, ?, ?)`,
      'future-registration',
      'enabled',
      1,
    );

    expect(thrownBy(() => userControl.listAgentConnections())).toMatchObject({ code: 'USER_CONTROL_STATE_CORRUPT' });
  });

  it('returns the existing registration on a repeated register without touching the preference', () => {
    const registered = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');
    userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'disabled');

    const again = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');

    expect(again).toEqual({ ...registered, preference: 'disabled' });
    expect(userControl.listAgentConnections()).toEqual([again]);
  });

  it('changes the connection preference only for known registrations', () => {
    const registered = userControl.registerAgent(CODEX_AGENT_TYPE, 'disabled');

    const updated = userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'enabled');
    expect(updated).toEqual({ ...registered, preference: 'enabled' });

    expect(thrownBy(() => userControl.setAgentConnectionPreference('missing-agent', 'enabled'))).toMatchObject({
      code: 'AGENT_REGISTRATION_UNKNOWN',
    });
  });

  it('treats an unchanged preference as an idempotent no-op', () => {
    const registered = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');

    const unchanged = userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'enabled');

    expect(unchanged).toEqual(registered);
  });

  it('fails closed when a registration lost its preference row', () => {
    const registered = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');
    db.exec('PRAGMA foreign_keys = OFF');
    db.run('DELETE FROM uc_agent_connection_preferences WHERE agent_registration_id = ?', registered.agentRegistrationId);
    db.exec('PRAGMA foreign_keys = ON');

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(thrownBy(() => reloaded.listAgentConnections())).toMatchObject({
      code: 'USER_CONTROL_STATE_CORRUPT',
    });
  });

  it('keeps registration ids stable across preference changes', () => {
    const registered = userControl.registerAgent(CODEX_AGENT_TYPE, 'disabled');
    userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'enabled');
    userControl.setAgentConnectionPreference(registered.agentRegistrationId, 'disabled');

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.listAgentConnections()).toEqual([registered]);
  });
});
