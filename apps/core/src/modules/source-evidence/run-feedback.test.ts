import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SourceEvidence } from './source-evidence.js';
import { RunFeedbackConflict, RunFeedbackInvalid } from './source-run-feedback.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-run-feedback-source-'));
  roots.push(root);
  const database = openDatabase(join(root, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)), {
    deletionBarrierFor: () => null,
  });
  return { database, sourceEvidence };
}

describe('SourceEvidence Run feedback', () => {
  it('stores one USER_COMMAND revision and one exact USER span without a second body owner', () => {
    const { sourceEvidence } = fixture();
    const text = `Useful result ${'🙂'.repeat(3_986)}`;
    const first = sourceEvidence.runFeedback.record({
      sourceId: sourceEvidence.runFeedback.allocateSourceId(),
      userId: 'user-1',
      commandId: '11111111-1111-4111-8111-111111111111',
      text,
      permissionGeneration: 1,
    });

    expect(first.created).toBe(true);
    const inspected = sourceEvidence.inspectSource(first.record.sourceId);
    expect(inspected?.source.sourceKind).toBe('USER_COMMAND');
    expect(inspected?.latestRevision?.revisionKind).toBe('USER_COMMAND_RECORDED');
    expect(inspected?.spans).toMatchObject([{ evidenceSpanId: first.record.evidenceSpanId, role: 'USER', quote: text }]);

    expect(
      sourceEvidence.runFeedback.record({
        sourceId: first.record.sourceId,
        userId: 'user-1',
        commandId: '11111111-1111-4111-8111-111111111111',
        text,
        permissionGeneration: 1,
      }),
    ).toMatchObject({ created: false, record: { sourceId: first.record.sourceId } });
  });

  it('rejects invalid scalar lengths and conflicting command replay', () => {
    const { sourceEvidence } = fixture();
    const input = {
      sourceId: sourceEvidence.runFeedback.allocateSourceId(),
      userId: 'user-1',
      commandId: '22222222-2222-4222-8222-222222222222',
      text: 'original',
      permissionGeneration: 1,
    };
    sourceEvidence.runFeedback.record(input);
    expect(() => sourceEvidence.runFeedback.record({ ...input, text: 'changed' })).toThrow(RunFeedbackConflict);
    expect(() => sourceEvidence.runFeedback.record({ ...input, commandId: '33333333-3333-4333-8333-333333333333', text: '' })).toThrow(RunFeedbackInvalid);
    expect(() => sourceEvidence.runFeedback.record({ ...input, commandId: '44444444-4444-4444-8444-444444444444', text: 'x'.repeat(4_001) })).toThrow(
      RunFeedbackInvalid,
    );
  });

  it('stores an opted-in correction as one typed Source and reads only its exact body', () => {
    const { database, sourceEvidence } = fixture();
    const commandId = '55555555-5555-4555-8555-555555555555';
    const input = {
      sourceId: sourceEvidence.runFeedback.allocateSourceId(),
      userId: 'user-1',
      commandId,
      correctionId: commandId,
      text: 'Use the corrected meaning.',
      permissionGeneration: 1,
    };
    const first = sourceEvidence.runFeedback.record(input);
    expect(first.created).toBe(true);
    expect(sourceEvidence.readEvolutionCorrection(commandId)).toBe(input.text);
    expect(database.get<{ typed_kind: string }>('SELECT typed_kind FROM se_user_command_receipts WHERE command_id = ?', commandId)).toEqual({
      typed_kind: 'COGNITION_CORRECTION_V1',
    });
    expect(sourceEvidence.runFeedback.record(input)).toMatchObject({ created: false });
    expect(() => sourceEvidence.runFeedback.record({ ...input, text: 'Different correction' })).toThrow(RunFeedbackConflict);
    expect(() => sourceEvidence.runFeedback.record({ ...input, correctionId: 'different-command' })).toThrow(RunFeedbackInvalid);
  });
});
