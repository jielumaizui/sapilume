import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';

let database: SqliteDatabase | undefined;
let directory: string | undefined;
afterEach(() => {
  productionResourceCleanupPolicy.run('source availability fixture cleanup failed', [
    () => database?.close(),
    () => {
      if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    },
  ]);
  database = undefined;
  directory = undefined;
});

function harness() {
  directory = mkdtempSync(join(tmpdir(), 'sapilume-source-availability-'));
  database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  runMigrations(database, defaultMigrationsDir);
  database.run("INSERT INTO uc_users VALUES (?, 'en', 'done', 1, 1)", 'user-1');
  const { repository } = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database), process.platform);
  return { database, repository, sourceEvidence: new SourceEvidence(repository, { deletionBarrierFor: () => null }) };
}

it('preserves current command revision availability and corruption boundaries without retaining a prior result', () => {
  const { database, repository, sourceEvidence } = harness();
  const first = sourceEvidence.runFeedback.record({
    sourceId: 'availability-source',
    userId: 'user-1',
    commandId: 'availability-command',
    text: 'Synthetic availability evidence',
    permissionGeneration: 1,
  }).record;
  const available = (revisionId: string) => sourceEvidence.isSourceRevisionAvailable(first.sourceId, revisionId);
  expect(available(first.sourceRevisionId)).toBe(true);
  const previous = repository.findRevisionById(first.sourceRevisionId)!;
  const second = repository.insertRevision({ ...previous, parentSourceRevisionId: first.sourceRevisionId, revisionSeq: 2 });
  expect(available(first.sourceRevisionId)).toBe(false);
  expect(available(second.sourceRevisionId)).toBe(true);
  expect(available('missing-revision')).toBe(false);
  expect(sourceEvidence.isSourceRevisionAvailable('missing-source', second.sourceRevisionId)).toBe(false);
  const other = sourceEvidence.runFeedback.record({
    sourceId: 'other-availability-source',
    userId: 'user-1',
    commandId: 'other-availability-command',
    text: 'Independent synthetic evidence',
    permissionGeneration: 1,
  }).record;
  expect(available(other.sourceRevisionId)).toBe(false);

  database.run('UPDATE se_source_revisions SET committed_at_ms = -1 WHERE source_revision_id = ?', second.sourceRevisionId);
  expect(() => available(second.sourceRevisionId)).toThrow(SourceEvidenceStateCorrupt);
  expect(() => available(first.sourceRevisionId)).toThrow(SourceEvidenceStateCorrupt);
  expect(available('missing-revision')).toBe(false);
  expect(available(other.sourceRevisionId)).toBe(false);
  database.run("UPDATE se_sources SET lifecycle_state = 'DELETE_PENDING' WHERE source_id = ?", first.sourceId);
  expect(available(second.sourceRevisionId)).toBe(false);
  database.run("UPDATE se_sources SET lifecycle_state = 'ACTIVE' WHERE source_id = ?", first.sourceId);
  database.run('UPDATE se_source_revisions SET committed_at_ms = ? WHERE source_revision_id = ?', second.committedAtMs, second.sourceRevisionId);
  database.run('UPDATE se_source_revisions SET committed_at_ms = -1 WHERE source_revision_id = ?', first.sourceRevisionId);
  expect(() => available(first.sourceRevisionId)).toThrow(SourceEvidenceStateCorrupt);
  expect(available(second.sourceRevisionId)).toBe(true);
  database.run('UPDATE se_source_revisions SET content_id = NULL WHERE source_revision_id = ?', second.sourceRevisionId);
  expect(available(second.sourceRevisionId)).toBe(false);
  database.run('UPDATE se_source_revisions SET content_id = ? WHERE source_revision_id = ?', second.contentId, second.sourceRevisionId);
  expect(available(second.sourceRevisionId)).toBe(true);
});
