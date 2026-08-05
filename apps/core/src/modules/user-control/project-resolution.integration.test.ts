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

describe('UserControl ProjectResolution', () => {
  const connectorInstallationId = 'codex-installation-1';
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let registrationId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-resolution-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function project(name: string) {
    return userControl.createProject(name);
  }

  it('resolves UNBOUND when nothing maps and no default exists', () => {
    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId,
        nativeSessionId: 'session-1',
        cwd: '/Users/alice/work',
      }),
    ).toEqual({ outcome: 'UNBOUND' });
  });

  it('resolves EXACT from a native-session mapping', () => {
    const alpha = project('Alpha');
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId,
      kind: 'native_session',
      key: 'session-1',
      projectId: alpha.projectId,
    });

    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId,
        nativeSessionId: 'session-1',
      }),
    ).toEqual({ outcome: 'EXACT', projectId: alpha.projectId, source: 'native_session' });
  });

  it('does not carry a native-session mapping across connector installations', () => {
    const alpha = project('Alpha');
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId,
      kind: 'native_session',
      key: 'session-1',
      projectId: alpha.projectId,
    });

    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId: 'codex-installation-2',
        nativeSessionId: 'session-1',
      }),
    ).toEqual({ outcome: 'UNBOUND' });
  });

  it('resolves EXACT from a cwd mapping', () => {
    const beta = project('Beta');
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/work',
      projectId: beta.projectId,
    });

    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId,
        cwd: '/Users/alice/work',
      }),
    ).toEqual({ outcome: 'EXACT', projectId: beta.projectId, source: 'cwd' });
  });

  it('resolves AMBIGUOUS when session and cwd mappings disagree', () => {
    const alpha = project('Alpha');
    const beta = project('Beta');
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId,
      kind: 'native_session',
      key: 'session-1',
      projectId: alpha.projectId,
    });
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/work',
      projectId: beta.projectId,
    });

    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId,
        nativeSessionId: 'session-1',
        cwd: '/Users/alice/work',
      }),
    ).toEqual({ outcome: 'AMBIGUOUS', candidateProjectIds: [alpha.projectId, beta.projectId] });
  });

  it('resolves AUTHORIZED_DEFAULT from the registration default project', () => {
    const alpha = project('Alpha');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);

    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId,
        cwd: '/nowhere',
      }),
    ).toEqual({ outcome: 'AUTHORIZED_DEFAULT', projectId: alpha.projectId });
  });

  it('prefers an exact mapping over the default', () => {
    const alpha = project('Alpha');
    const beta = project('Beta');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/work',
      projectId: beta.projectId,
    });

    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId,
        cwd: '/Users/alice/work',
      }),
    ).toEqual({ outcome: 'EXACT', projectId: beta.projectId, source: 'cwd' });
  });

  it('fails closed on a dangling registration default instead of falling back', () => {
    const alpha = project('Alpha');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);
    db.exec('PRAGMA foreign_keys = OFF');
    db.run('DELETE FROM uc_projects WHERE project_id = ?', alpha.projectId);
    db.exec('PRAGMA foreign_keys = ON');

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(
      thrownBy(() =>
        reloaded.resolveAgentProject({
          agentRegistrationId: registrationId,
          connectorInstallationId,
          cwd: '/nowhere',
        }),
      ),
    ).toMatchObject({ code: 'USER_CONTROL_STATE_CORRUPT' });
  });

  it('rejects defaults and mappings for unknown projects or registrations', () => {
    const alpha = project('Alpha');
    expect(thrownBy(() => userControl.setAgentDefaultProject('missing', alpha.projectId)))
      .toMatchObject({ code: 'AGENT_REGISTRATION_UNKNOWN' });
    expect(thrownBy(() => userControl.setAgentDefaultProject(registrationId, 'missing')))
      .toMatchObject({ code: 'PROJECT_UNKNOWN' });
    expect(
      thrownBy(() =>
        userControl.upsertAgentProjectMapping({
          agentRegistrationId: registrationId,
          connectorInstallationId: null,
          kind: 'cwd',
          key: '/x',
          projectId: 'missing',
        }),
      ),
    ).toMatchObject({ code: 'PROJECT_UNKNOWN' });
  });

  it('upserts a mapping for the same key and removes mappings by id', () => {
    const alpha = project('Alpha');
    const beta = project('Beta');
    const first = userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/work',
      projectId: alpha.projectId,
    });
    const second = userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/work',
      projectId: beta.projectId,
    });

    expect(second.mappingId).toBe(first.mappingId);
    expect(second.projectId).toBe(beta.projectId);
    expect(userControl.listAgentProjectMappings(registrationId)).toEqual([second]);

    userControl.removeAgentProjectMapping(second.mappingId);
    expect(userControl.listAgentProjectMappings(registrationId)).toEqual([]);
  });

  it('clears the registration default explicitly', () => {
    const alpha = project('Alpha');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);
    userControl.setAgentDefaultProject(registrationId, null);

    expect(
      userControl.resolveAgentProject({
        agentRegistrationId: registrationId,
        connectorInstallationId,
        cwd: '/nowhere',
      }),
    ).toEqual({ outcome: 'UNBOUND' });
    expect(userControl.getAgentConnection(registrationId)?.defaultProjectId).toBeNull();
  });
});
