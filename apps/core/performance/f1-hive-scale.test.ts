import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { CognitionHiveReadModel } from '../src/support/read-models/cognition-hive-read-model.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import {
  F1_SCALE,
  F1_SYNTHETIC_CORPUS_SEED,
  seedF1SyntheticCorpus,
} from './f1-synthetic-corpus.js';

describe('F1 fixed-scale Hive owner gate', () => {
  let dir: string | undefined;
  let db: SqliteDatabase | undefined;

  afterEach(() => {
    db?.close();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    db = undefined;
    dir = undefined;
  });

  it('materializes the fixed 200k owner corpus, then changes only one connected component', () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-f1-scale-'));
    const databasePath = join(dir, 'f1-scale.db');
    db = openDatabase(databasePath, 5000);
    runMigrations(db, defaultMigrationsDir);
    const seededAt = performance.now();
    const cpuStarted = process.cpuUsage();
    const corpus = seedF1SyntheticCorpus(db);
    const seededMs = performance.now() - seededAt;
    expect({
      sources: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n,
      evidenceSpans: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence_spans')?.n,
      cognitionOperations: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_operations')?.n,
      activeCognitiveRevisions: db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_cognitions WHERE lifecycle = 'ACTIVE'",
      )?.n,
      withdrawnDeletedCognitiveRevisions: db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_revisions WHERE deleted_at_ms IS NOT NULL",
      )?.n,
    }).toEqual({
      sources: F1_SCALE.sources,
      evidenceSpans: F1_SCALE.evidenceSpans,
      cognitionOperations: F1_SCALE.cognitionOperations,
      activeCognitiveRevisions: F1_SCALE.activeCognitiveRevisions,
      withdrawnDeletedCognitiveRevisions: F1_SCALE.withdrawnDeletedCognitiveRevisions,
    });
    expect(corpus.seed).toBe(F1_SYNTHETIC_CORPUS_SEED);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    db.close();
    db = openDatabase(databasePath, 5000);
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
    expect(db.get<{ n: number }>(`
      SELECT COUNT(*) AS n
      FROM cg_revisions AS revision
      LEFT JOIN cg_explicit_commands AS command
        ON command.command_id = revision.scope_authorization_command_id
       AND command.operation_id = revision.created_by_operation_id
      WHERE revision.effective_scope = 'USER_GLOBAL' AND command.command_id IS NULL
    `)).toEqual({ n: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    const hive = new CognitionHiveReadModel(db, new ReadModelStore(db));
    const visibleCognitionCount = (projectId: string): number =>
      db?.get<{ n: number }>(
        `SELECT COUNT(*) AS n
         FROM cg_cognitions AS cognition
         JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
         WHERE cognition.lifecycle = 'ACTIVE' AND revision.deleted_at_ms IS NULL
           AND (revision.scope_project_id = ? OR revision.effective_scope = 'USER_GLOBAL')`,
        projectId,
      )?.n ?? 0;
    const startedAt = performance.now();
    expect(hive.rebuildProject(corpus.projectId, Date.now())).toBe(true);
    const initialMs = performance.now() - startedAt;
    expect(db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM app_cognition_hive_cells WHERE project_id = ?', corpus.projectId,
    )?.n).toBe(visibleCognitionCount(corpus.projectId));
    expect(db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM app_cognition_hive_cells WHERE cognition_id = ?',
      corpus.withdrawnDeletedCognitionId,
    )?.n).toBe(0);
    expect(hive.tile({
      projectId: corpus.projectId, minTileQ: -500, maxTileQ: 500,
      minTileR: -500, maxTileR: 500, limit: 1200,
    }).cells.length).toBeLessThanOrEqual(1200);
    expect(hive.rebuildProject(corpus.unrelatedProjectId, Date.now())).toBe(true);
    expect(db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM app_cognition_hive_cells WHERE project_id = ?', corpus.unrelatedProjectId,
    )?.n).toBe(visibleCognitionCount(corpus.unrelatedProjectId));
    const unchangedBefore = db.get<{ axial_q: number; axial_r: number; layout_version: number }>(
      `SELECT axial_q, axial_r, layout_version FROM app_cognition_hive_cells
       WHERE project_id = ? AND cognition_id = ?`,
      corpus.projectId,
      corpus.unchangedCognitionId,
    );
    db.run(
      `UPDATE cg_revisions SET statement = 'Synthetic cognition 1, corrected.'
       WHERE cognitive_revision_id = 'revision-000001'`,
    );
    db.exec(`
      CREATE TRIGGER reject_unaffected_scale_cell_delete
      BEFORE DELETE ON app_cognition_hive_cells
      WHEN OLD.project_id = '${corpus.projectId}' AND OLD.cognition_id = '${corpus.unchangedCognitionId}'
      BEGIN SELECT RAISE(FAIL, 'unaffected Hive cell was deleted'); END;
    `);
    const changes = hive.applyCognition(corpus.changedCognitionId, Date.now());
    expect(changes.length).toBeLessThanOrEqual(F1_SCALE.connectedCognitions);
    expect(db.get<{ axial_q: number; axial_r: number; layout_version: number }>(
      `SELECT axial_q, axial_r, layout_version FROM app_cognition_hive_cells
       WHERE project_id = ? AND cognition_id = ?`,
      corpus.projectId,
      corpus.unchangedCognitionId,
    )).toEqual(unchangedBefore);
    console.info(JSON.stringify({
      f1ScaleEvidence: {
        corpus: corpus.counts,
        seededMs: Math.round(seededMs),
        initialHiveMaterializationMs: Math.round(initialMs),
        node: process.version,
        sqlite: db.get<{ version: string }>('SELECT sqlite_version() AS version')?.version,
        rssBytes: process.memoryUsage().rss,
        cpuMs: Object.fromEntries(
          Object.entries(process.cpuUsage(cpuStarted)).map(([key, value]) => [key, Math.round(value / 1_000)]),
        ),
        databasePages: db.get<{ page_count: number }>('PRAGMA page_count')?.page_count,
        databasePageSizeBytes: db.get<{ page_size: number }>('PRAGMA page_size')?.page_size,
        ftsRows: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')?.n,
        relationRows: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_semantic_relations')?.n,
      },
    }));
    // The report is intentionally emitted as test metadata rather than a
    // hard-coded machine threshold: the fixed corpus/seed/counts are stable,
    // while the machine, SQLite build and peak memory belong in the evidence file.
    expect({ corpus: corpus.counts, initialMs: Math.round(initialMs) }).toEqual({
      corpus: F1_SCALE,
      initialMs: expect.any(Number),
    });
    const authorization = db.get<{ command_id: string; revision_id: string }>(`
      SELECT command.command_id, revision.cognitive_revision_id AS revision_id
      FROM cg_revisions AS revision
      JOIN cg_explicit_commands AS command
        ON command.command_id = revision.scope_authorization_command_id
       AND command.operation_id = revision.created_by_operation_id
      WHERE revision.effective_scope = 'USER_GLOBAL'
      ORDER BY revision.cognitive_revision_id
      LIMIT 1
    `);
    expect(authorization).toBeDefined();
    db.run('DELETE FROM cg_explicit_commands WHERE command_id = ?', authorization!.command_id);
    db.close();
    const invalidDb = openDatabase(databasePath, 5000);
    db = invalidDb;
    expect(() => runMigrations(invalidDb, defaultMigrationsDir)).toThrow(
      new RegExp(`USER_GLOBAL revision ${authorization!.revision_id} has no auditable authorization evidence`),
    );
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  }, 180_000);
});
