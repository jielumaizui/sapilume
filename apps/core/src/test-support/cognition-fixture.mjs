/**
 * Seeds Cognition facts through one outer transaction. The caller supplies the
 * production repository instance so this test-only owner works from both
 * source-level Vitest suites and the built-Core E2E worker.
 */
export function seedCognitionFixtures(input) {
  const { database, repository, cognitions } = input;
  database.transaction(() => {
    for (const cognition of cognitions) {
      const { cognitionId } = cognition;
      const revisionId = cognition.revisionId ?? `revision-${cognitionId}`;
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
      repository.insertCognitionWithFirstRevision({
        cognitionId,
        revisionId,
        statement: cognition.statement,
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
        basisSpanRefs: (cognition.basisSpanRefs ?? []).map((ref, ordinal) => ({ ...ref, ordinal })),
        createdAtMs: cognition.createdAtMs ?? 10,
      });
    }
  });
}

export function seedCognitionFixture(input) {
  const { database, repository, cognitionId, statement, revisionId, basisSpanRefs, createdAtMs } = input;
  seedCognitionFixtures({
    database,
    repository,
    cognitions: [{ cognitionId, statement, revisionId, basisSpanRefs, createdAtMs }],
  });
}
