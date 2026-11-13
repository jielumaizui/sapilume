import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { CognitionContextReadFacade } from '../../modules/cognition/cognition-context-read-facade.js';
import { ContextIndexStale } from '../../modules/context/context-errors.js';
import { ContextEvidencePackager } from '../../modules/context/context-evidence-packager.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  productionResourceCleanupPolicy.run('SQLite fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()!.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

describe('Context exact EvidenceSpan production composition', () => {
  it('packages current Cognition links through byte-verified SourceEvidence and rejects removal', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-context-evidence-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const readModels = new ReadModelStore(database);
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, readModels), {
      deletionBarrierFor: () => null,
    });
    const quote = 'Exact owner evidence.';
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-1',
      fileOriginId: 'origin-1',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'evidence.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(quote),
      target: null,
      receivedAtMs: 1,
    });
    database.exec(`
      INSERT INTO cg_triggers (
        trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
      ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'test', 1, 1);
      INSERT INTO cg_operations (
        operation_id, trigger_id, state, input_digest, due_at_ms,
        created_at_ms, updated_at_ms, terminal_at_ms
      ) VALUES ('operation-1', 'trigger-1', 'completed', 'test', 1, 1, 1, 1);
      INSERT INTO cg_cognitions (
        cognition_id, current_revision_id, lifecycle_state, created_at_ms
      ) VALUES ('cognition-1', NULL, 'ACTIVE', 1);
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
        applicability_json, allowed_influence_json, temporal_validity, uncertainty,
        assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
      ) VALUES (
        'revision-1', 'cognition-1', 1, 'Use exact evidence', 'UserDirective',
        '{"summary":"global","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
        '["RETRIEVAL"]', 'STANDING', 0,
        'USER_CONFIRMED', 'operation-1', 'ACTIVE', 1
      );
      UPDATE cg_cognitions SET current_revision_id = 'revision-1'
      WHERE cognition_id = 'cognition-1';
    `);
    database.run(`INSERT INTO cg_revision_evidence VALUES (?, ?, ?, 'BASIS', 0)`, 'revision-1', imported.evidenceSpanId, imported.sourceRevisionId);

    const cognition = new CognitionContextReadFacade({
      repository: new SqliteCognitionRepository(database, readModels),
      sourceEvidence,
    });
    const packager = new ContextEvidencePackager({ cognition });
    const exact = sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'CONTEXT_PACKAGING',
      evidenceSpanIds: [imported.evidenceSpanId],
    }).spans[0]!;
    const reads = vi.spyOn(sourceEvidence, 'read');
    const packaged = packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])[0]!.evidenceSpans[0]!;

    expect(reads).toHaveBeenCalledOnce();
    expect(reads).toHaveBeenCalledWith({ mode: 'EXACT_SPANS', purpose: 'CONTEXT_PACKAGING', evidenceSpanIds: [imported.evidenceSpanId] });
    expect(exact.quote).toBe(quote);
    expect(exact.quoteSha256).toBe(createHash('sha256').update(quote).digest('hex'));
    expect(packaged).toMatchObject({
      evidenceSpanId: imported.evidenceSpanId,
      sourceRevisionId: imported.sourceRevisionId,
      sourceId: imported.sourceId,
      quoteSha256: exact.quoteSha256,
      startUtf8Byte: exact.startUtf8Byte,
      endUtf8Byte: exact.endUtf8Byte,
    });
    expect(packaged).not.toHaveProperty('quote');

    const target = sourceEvidence.findSourceDeletionTarget(imported.sourceId)!;
    const pending = sourceEvidence.markSourceDeletePending(target.sourceId, target.sourceGeneration);
    sourceEvidence.removeSourceContent(target.sourceId, pending.sourceGeneration);
    expect(() => packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toThrow(ContextIndexStale);
  });
});
