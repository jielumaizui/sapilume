import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import type { CognitionTargetSpanRef } from '../modules/cognition/cognition-contract.js';

/**
 * Test fixture driver for the Cognition owner's canonical commit seam: one
 * EXPLICIT_COMMAND trigger + one completed operation + the cognition head
 * with its first revision and BASIS links. Test and e2e harnesses seed
 * through this — never through hand-copied INSERT blocks.
 */
export function seedCognitionFixture(input: {
  readonly database: SqliteDatabase;
  readonly cognitionId: string;
  readonly statement: string;
  readonly revisionId?: string | undefined;
  readonly basisSpanRefs?: readonly CognitionTargetSpanRef[] | undefined;
  readonly createdAtMs?: number | undefined;
}): void {
  const { database, cognitionId } = input;
  const revisionId = input.revisionId ?? `revision-${cognitionId}`;
  database.run(
    `INSERT INTO cg_triggers (
       trigger_id, kind, source_id, source_revision_id, request_id_fingerprint,
       target_span_refs_json, context_span_refs_json, observed_deletion_generation,
       processor_version, priority, subject_key, window_plan_json, created_at_ms
     ) VALUES (?, 'EXPLICIT_COMMAND', NULL, NULL, NULL, '[]', '[]', 0, 'cognition-fixture', 1, NULL, NULL, 1)`,
    `trigger-${cognitionId}`,
  );
  database.run(
    `INSERT INTO cg_operations (
       operation_id, trigger_id, state, input_digest, priority,
       created_at_ms, updated_at_ms, terminal_at_ms
     ) VALUES (?, ?, 'completed', ?, 1, 1, 1, 1)`,
    `operation-${cognitionId}`,
    `trigger-${cognitionId}`,
    `sha256:cognition-fixture-${cognitionId}`,
  );
  new SqliteCognitionRepository(database, new ReadModelStore(database))
    .insertCognitionWithFirstRevision({
      cognitionId,
      revisionId,
      statement: input.statement,
      type: 'WorldClaim',
      applicability: {
        summary: 'cognition fixture',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: `operation-${cognitionId}`,
      basisSpanRefs: (input.basisSpanRefs ?? []).map((ref, ordinal) => ({ ...ref, ordinal })),
      createdAtMs: input.createdAtMs ?? 10,
    });
}
