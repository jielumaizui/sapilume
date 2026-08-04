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

describe('UserControl Projects', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-projects-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates projects with stable ids and trims names', () => {
    const created = userControl.createProject('  Alpha Project  ');

    expect(created.name).toBe('Alpha Project');
    expect(created.projectId).toEqual(expect.any(String));
    expect(userControl.listProjects()).toEqual([created]);

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.listProjects()).toEqual([created]);
  });

  it('keeps project ids stable across renames', () => {
    const created = userControl.createProject('Before');

    const renamed = userControl.renameProject(created.projectId, 'After');

    expect(renamed.projectId).toBe(created.projectId);
    expect(renamed.name).toBe('After');
    expect(userControl.listProjects()).toEqual([renamed]);
  });

  it('rejects duplicate project names, ignoring case and surrounding whitespace', () => {
    userControl.createProject('Alpha');

    expect(thrownBy(() => userControl.createProject('Alpha'))).toMatchObject({
      code: 'PROJECT_NAME_CONFLICT',
    });
    expect(thrownBy(() => userControl.createProject('  alpha  '))).toMatchObject({
      code: 'PROJECT_NAME_CONFLICT',
    });
    expect(userControl.listProjects()).toHaveLength(1);
  });

  it('rejects empty project names', () => {
    expect(thrownBy(() => userControl.createProject('   '))).toMatchObject({
      code: 'PROJECT_NAME_INVALID',
    });
    expect(thrownBy(() => userControl.createProject(''))).toMatchObject({
      code: 'PROJECT_NAME_INVALID',
    });
    expect(userControl.listProjects()).toHaveLength(0);
  });

  it('rejects renames to a conflicting or empty name and unknown projects', () => {
    userControl.createProject('Alpha');
    const beta = userControl.createProject('Beta');

    expect(thrownBy(() => userControl.renameProject(beta.projectId, 'ALPHA'))).toMatchObject({
      code: 'PROJECT_NAME_CONFLICT',
    });
    expect(thrownBy(() => userControl.renameProject(beta.projectId, '  '))).toMatchObject({
      code: 'PROJECT_NAME_INVALID',
    });
    expect(thrownBy(() => userControl.renameProject('missing-project', 'Gamma'))).toMatchObject({
      code: 'PROJECT_UNKNOWN',
    });
    expect(userControl.listProjects().map((project) => project.name)).toEqual(['Alpha', 'Beta']);
  });

  it('allows renaming a project to its own name with different casing', () => {
    const created = userControl.createProject('Alpha');

    const renamed = userControl.renameProject(created.projectId, 'ALPHA');

    expect(renamed.name).toBe('ALPHA');
    expect(userControl.listProjects()).toEqual([renamed]);
  });

  it('selects the authorized default project and persists it', () => {
    const alpha = userControl.createProject('Alpha');
    const beta = userControl.createProject('Beta');

    expect(userControl.getState().defaultProjectId).toBeNull();

    const selected = userControl.selectProject(beta.projectId);
    expect(selected.defaultProjectId).toBe(beta.projectId);

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.getState().defaultProjectId).toBe(beta.projectId);
    expect(reloaded.getAccessSnapshot()).toEqual({
      userId: selected.userId,
      defaultProjectId: beta.projectId,
    });

    const reselected = userControl.selectProject(alpha.projectId);
    expect(reselected.defaultProjectId).toBe(alpha.projectId);
  });

  it('rejects selecting an unknown project without changing the default', () => {
    const alpha = userControl.createProject('Alpha');
    userControl.selectProject(alpha.projectId);

    expect(thrownBy(() => userControl.selectProject('missing-project'))).toMatchObject({
      code: 'PROJECT_UNKNOWN',
    });
    expect(userControl.getState().defaultProjectId).toBe(alpha.projectId);
  });

  it('fails on a dangling default project instead of falling back', () => {
    const alpha = userControl.createProject('Alpha');
    userControl.createProject('Beta');
    userControl.selectProject(alpha.projectId);

    // Simulate a lost default: the row is gone behind the foreign key guard.
    db.exec('PRAGMA foreign_keys = OFF');
    db.run('DELETE FROM uc_projects WHERE project_id = ?', alpha.projectId);
    db.exec('PRAGMA foreign_keys = ON');

    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(thrownBy(() => reloaded.getState())).toMatchObject({
      code: 'USER_CONTROL_STATE_CORRUPT',
    });
    expect(thrownBy(() => reloaded.getAccessSnapshot())).toMatchObject({
      code: 'USER_CONTROL_STATE_CORRUPT',
    });
  });
});
