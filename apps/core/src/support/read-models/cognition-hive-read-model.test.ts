import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { CognitionHiveReadModel } from './cognition-hive-read-model.js';
import { ReadModelStore } from './read-model-store.js';

describe('CognitionHiveReadModel', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-hive-read-model-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.exec(`
      INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
      VALUES ('project-1', 'Alpha', 1, 1), ('project-2', 'Beta', 1, 1);
      INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
      VALUES ('cognition-1', 'revision-1', 'ACTIVE', 1), ('cognition-2', 'revision-2', 'ACTIVE', 1);
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
        scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity,
        uncertainty, assertion, created_by_operation_id, created_at_ms, deleted_at_ms, delete_reason_code
      ) VALUES
        ('revision-1', 'cognition-1', 1, 'Keep this architecture simple.', 'ProjectDecision', 'PROJECT', 'project-1', NULL, '["CONTEXT"]', 'STANDING', 'LOW', 'USER_CONFIRMED', 'operation-1', 1, NULL, NULL),
        ('revision-2', 'cognition-2', 1, 'Prefer direct ownership.', 'OperationalLearning', 'PROJECT', 'project-1', NULL, '["CONTEXT"]', 'STANDING', 'LOW', 'USER_CONFIRMED', 'operation-2', 1, NULL, NULL);
      INSERT INTO cg_semantic_relations (relation_id, revision_id, related_revision_id, relation, created_by_operation_id, created_at_ms)
      VALUES ('relation-1', 'revision-1', 'revision-2', 'NARROWS', 'operation-1', 1);
    `);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('rebuilds a bounded tile and does not churn the layout version for a duplicate receipt', () => {
    const hive = new CognitionHiveReadModel(db, new ReadModelStore(db));
    hive.rebuildProject('project-1', 10);
    const first = hive.tile({ projectId: 'project-1', minTileQ: -10, maxTileQ: 10, minTileR: -10, maxTileR: 10, limit: 1200 });
    hive.rebuildProject('project-1', 11);
    const second = hive.tile({ projectId: 'project-1', minTileQ: -10, maxTileQ: 10, minTileR: -10, maxTileR: 10, limit: 1200 });

    expect(first).toMatchObject({ layoutVersion: 1, cells: [{ cognitionId: 'cognition-1' }, { cognitionId: 'cognition-2' }] });
    expect(first.edges).toEqual([expect.objectContaining({ cognitionId: 'cognition-1', relatedCognitionId: 'cognition-2', relation: 'NARROWS' })]);
    expect(first.edges[0]?.path).toEqual([
      { axialQ: first.cells[0]!.axialQ, axialR: first.cells[0]!.axialR },
      { axialQ: first.cells[1]!.axialQ, axialR: first.cells[1]!.axialR },
    ]);
    expect(second.layoutVersion).toBe(1);
  });

  it('updates every materialized global Hive and lazily builds dormant Projects', () => {
    const hive = new CognitionHiveReadModel(db, new ReadModelStore(db));
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-3', 'Gamma', 1, 1)`,
    );
    hive.rebuildProject('project-1', 5);
    hive.rebuildProject('project-2', 5);
    // This read-model fixture represents an already-authorized revision. The
    // UserControl/Cognition tests own authorization behavior; the database
    // still requires its immutable command provenance on every global row.
    db.run(
      `UPDATE cg_revisions
       SET effective_scope = 'USER_GLOBAL',
           scope_authorization_kind = 'COMMAND_TEXT',
           scope_authorization_command_id = 'command-global'
       WHERE cognitive_revision_id = 'revision-1'`,
    );

    expect(hive.applyCognition('cognition-1', 10)).toEqual(
      expect.arrayContaining([
        { projectId: 'project-1', entityId: 'cognition-1', kind: 'upsert' },
        { projectId: 'project-2', entityId: 'cognition-1', kind: 'upsert' },
      ]),
    );
    expect(
      db.get<{ project_id: string }>(
        "SELECT project_id FROM app_cognition_hive_layout_meta WHERE project_id = 'project-3'",
      ),
    ).toBeUndefined();
    expect(
      hive.list({
        projectId: 'project-2',
        limit: 20,
        cursor: null,
        cognitionType: null,
        effectiveScope: null,
      }).map((cell) => cell.cognitionId),
    ).toEqual(['cognition-1']);
    expect(
      hive.list({
        projectId: 'project-3',
        limit: 20,
        cursor: null,
        cognitionType: null,
        effectiveScope: null,
      }).map((cell) => cell.cognitionId),
    ).toEqual(['cognition-1']);

    db.run(
      `UPDATE cg_revisions
       SET effective_scope = 'PROJECT',
           scope_authorization_kind = NULL,
           scope_authorization_command_id = NULL
       WHERE cognitive_revision_id = 'revision-1'`,
    );
    expect(hive.applyCognition('cognition-1', 20)).toEqual(
      expect.arrayContaining([
        { projectId: 'project-1', entityId: 'cognition-1', kind: 'upsert' },
        { projectId: 'project-2', entityId: 'cognition-1', kind: 'delete' },
        { projectId: 'project-3', entityId: 'cognition-1', kind: 'delete' },
      ]),
    );
    expect(
      hive.list({
        projectId: 'project-2',
        limit: 20,
        cursor: null,
        cognitionType: null,
        effectiveScope: null,
      }),
    ).toEqual([]);
    expect(
      hive.list({
        projectId: 'project-3',
        limit: 20,
        cursor: null,
        cognitionType: null,
        effectiveScope: null,
      }),
    ).toEqual([]);
  });

  it('reflows only the changed connected component and preserves unrelated cells', () => {
    db.exec(`
      INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
      VALUES ('cognition-3', 'revision-3', 'ACTIVE', 1);
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
        scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity,
        uncertainty, assertion, created_by_operation_id, created_at_ms, deleted_at_ms, delete_reason_code
      ) VALUES
        ('revision-3', 'cognition-3', 1, 'Unaffected cognition.', 'ProjectDecision', 'PROJECT', 'project-1', NULL, '[]', 'STANDING', 'LOW', 'USER_CONFIRMED', 'operation-3', 1, NULL, NULL);
    `);
    const hive = new CognitionHiveReadModel(db, new ReadModelStore(db));
    hive.rebuildProject('project-1', 10);
    const unaffectedBefore = db.get<{ axial_q: number; axial_r: number; layout_version: number }>(
      `SELECT axial_q, axial_r, layout_version FROM app_cognition_hive_cells
       WHERE project_id = 'project-1' AND cognition_id = 'cognition-3'`,
    );

    db.exec(`
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
        scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity,
        uncertainty, assertion, created_by_operation_id, created_at_ms, deleted_at_ms, delete_reason_code
      ) VALUES
        ('revision-1b', 'cognition-1', 2, 'Keep this architecture deliberately simple.', 'ProjectDecision', 'PROJECT', 'project-1', NULL, '["CONTEXT"]', 'STANDING', 'LOW', 'USER_CONFIRMED', 'operation-1b', 2, NULL, NULL);
      UPDATE cg_cognitions SET current_revision_id = 'revision-1b' WHERE cognition_id = 'cognition-1';
      CREATE TRIGGER reject_unrelated_hive_delete
      BEFORE DELETE ON app_cognition_hive_cells
      WHEN OLD.project_id = 'project-1' AND OLD.cognition_id = 'cognition-3'
      BEGIN
        SELECT RAISE(FAIL, 'unrelated Hive component was rebuilt');
      END;
    `);

    expect(hive.applyCognition('cognition-1', 20)).toEqual(
      expect.arrayContaining([{ projectId: 'project-1', entityId: 'cognition-1', kind: 'upsert' }]),
    );
    expect(
      db.get<{ axial_q: number; axial_r: number; layout_version: number }>(
        `SELECT axial_q, axial_r, layout_version FROM app_cognition_hive_cells
         WHERE project_id = 'project-1' AND cognition_id = 'cognition-3'`,
      ),
    ).toEqual(unaffectedBefore);
  });

  it('materializes 16,384 isolated cognitions without expanding them into SQL variables', () => {
    const rows = 16_384;
    db.transaction(() => {
      for (let index = 3; index < rows + 3; index += 1) {
        const cognitionId = `bulk-cognition-${String(index).padStart(5, '0')}`;
        const revisionId = `bulk-revision-${String(index).padStart(5, '0')}`;
        db.run(
          `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
           VALUES (?, ?, 'ACTIVE', 1)`,
          cognitionId,
          revisionId,
        );
        db.run(
          `INSERT INTO cg_revisions (
             cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
             scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity,
             uncertainty, assertion, created_by_operation_id, created_at_ms, deleted_at_ms, delete_reason_code
           ) VALUES (?, ?, 1, ?, 'ProjectDecision', 'PROJECT', 'project-1', NULL, '[]', 'STANDING', 'LOW', 'USER_CONFIRMED', ?, 1, NULL, NULL)`,
          revisionId,
          cognitionId,
          `Bulk cognition ${index}`,
          `bulk-operation-${index}`,
        );
      }
    });
    const hive = new CognitionHiveReadModel(db, new ReadModelStore(db));

    expect(hive.rebuildProject('project-1', 10)).toBe(true);
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM app_cognition_hive_cells WHERE project_id = 'project-1'`,
      ),
    ).toEqual({ n: rows + 2 });
  });
});
