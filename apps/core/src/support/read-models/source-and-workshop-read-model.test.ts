import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { CognitionWorkshopReadModel } from './cognition-workshop-read-model.js';
import { SourceLibraryReadModel } from './source-library-read-model.js';

describe('Source and Workshop read models', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-source-workshop-read-model-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.exec(`
      INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
      VALUES ('project-1', 'Projection', 1, 1);
      INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
      VALUES ('content-1', 'sha256:body', 'A local document.', 1);
      INSERT INTO se_sources
        (source_id, source_kind, source_key, project_id, project_status, source_generation, created_at_ms)
      VALUES ('source-1', 'MANUAL_FILE', 'file-1', 'project-1', 'RESOLVED', 1, 1);
      INSERT INTO se_source_revisions
        (source_revision_id, source_id, revision_seq, project_id, revision_kind, completeness,
         event_identity_key, acceptance_seq, content_id, received_at_ms, committed_at_ms)
      VALUES ('revision-1', 'source-1', 1, 'project-1', 'MANUAL_FILE_IMPORTED', 'COMPLETE',
              'file-1', 1, 'content-1', 10, 10);
      INSERT INTO se_evidence (evidence_id, source_revision_id, project_id, role, fragment_ordinal, created_at_ms)
      VALUES ('evidence-1', 'revision-1', 'project-1', 'DOCUMENT', 1, 10);
      INSERT INTO se_evidence_spans
        (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, created_at_ms)
      VALUES ('span-1', 'evidence-1', 0, 17, 'sha256:body', 10);
      INSERT INTO cg_triggers
        (trigger_id, kind, source_revision_id, observed_deletion_generation, processor_version, priority, created_at_ms)
      VALUES ('trigger-1', 'AUTOMATIC_WINDOW', 'revision-1', 0, 'f1-test', 1, 11);
      INSERT INTO cg_operations
        (operation_id, trigger_id, state, input_digest, interpretation_rounds, retry_count,
         created_at_ms, updated_at_ms, terminal_at_ms)
      VALUES ('operation-1', 'trigger-1', 'completed', 'sha256:operation', 0, 0, 11, 12, 12);
    `);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('rebuilds source coverage from the triggering owner operation and exposes a bounded workshop row', () => {
    const sources = new SourceLibraryReadModel(db);
    const workshop = new CognitionWorkshopReadModel(db);

    sources.applySource('source-1', 20);
    workshop.applyOperation('operation-1', 20);

    expect(sources.list({
      projectId: 'project-1',
      limit: 10,
      cursor: null,
      sourceKind: null,
      coverageState: 'PROCESSED',
    })).toEqual([expect.objectContaining({
      sourceId: 'source-1', evidenceSpanCount: 1, referencedOperationCount: 1, coverageState: 'PROCESSED',
    })]);
    expect(workshop.list({ projectId: 'project-1', limit: 10, cursor: null, states: ['completed'] }))
      .toEqual([expect.objectContaining({ operationId: 'operation-1', state: 'completed' })]);
  });

  it('evicts projection rows when the canonical owner no longer has the object', () => {
    const sources = new SourceLibraryReadModel(db);
    const workshop = new CognitionWorkshopReadModel(db);
    sources.applySource('source-1');
    workshop.applyOperation('operation-1');

    db.run('DELETE FROM cg_operations WHERE operation_id = ?', 'operation-1');
    db.run('DELETE FROM cg_triggers WHERE trigger_id = ?', 'trigger-1');
    db.run('DELETE FROM se_evidence_spans WHERE evidence_span_id = ?', 'span-1');
    db.run('DELETE FROM se_evidence WHERE evidence_id = ?', 'evidence-1');
    db.run('DELETE FROM se_source_revisions WHERE source_revision_id = ?', 'revision-1');
    db.run('DELETE FROM se_sources WHERE source_id = ?', 'source-1');
    sources.applySource('source-1');
    workshop.applyOperation('operation-1');

    expect(db.all('SELECT * FROM app_source_library_rows')).toEqual([]);
    expect(db.all('SELECT * FROM app_cognition_workshop_rows')).toEqual([]);
  });
});
