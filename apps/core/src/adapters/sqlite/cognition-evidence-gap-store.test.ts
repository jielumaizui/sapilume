import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { evidenceGapSourceCutDigest } from '../../modules/cognition/evidence-gap-digest.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { CognitionEvidenceGapConflict, SqliteCognitionEvidenceGapStore } from './cognition-evidence-gap-store.js';
import { CognitionExternalEvidencePlanConflict, SqliteCognitionExternalEvidencePlanStore } from './cognition-external-evidence-plan-store.js';
import { runMigrations } from './migrations.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-evidence-gap-'));
  roots.push(root);
  const database = openDatabase(join(root, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(
    `INSERT INTO cg_triggers (
       trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
     ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'test', 1, 1)`,
  );
  database.run(
    `INSERT INTO cg_operations (
       operation_id, trigger_id, operation_kind, model_purpose, state, input_digest,
       created_at_ms, updated_at_ms, terminal_at_ms
     ) VALUES ('operation-1', 'trigger-1', 'INTERPRETATION', 'COGNITION_INTERPRETATION',
       'completed', 'sha256:test', 1, 1, 1)`,
  );
  database.run(`INSERT INTO cg_cognitions VALUES ('cognition-1', NULL, 'ACTIVE', 1, NULL)`);
  database.run(
    `INSERT INTO cg_revisions (
       cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
       applicability_json, allowed_influence_json, temporal_validity, uncertainty,
       assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
     ) VALUES ('revision-1', 'cognition-1', 1, 'Check maintenance history', 'UserDecision',
       '{"summary":"production dependencies","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
       '["RETRIEVAL"]', 'STANDING', 0, 'USER_CONFIRMED', 'operation-1', 'ACTIVE', 1)`,
  );
  database.run(`UPDATE cg_cognitions SET current_revision_id = 'revision-1' WHERE cognition_id = 'cognition-1'`);
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, source_generation,
       lifecycle_state, created_at_ms
     ) VALUES ('source-1', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 1)`,
    Buffer.from('source-1'),
  );
  database.run(`INSERT INTO se_content_objects VALUES ('content-1', ?, 4, ?, 1, NULL)`, 'a'.repeat(64), Buffer.from('norm'));
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, revision_seq, revision_kind, completeness,
       content_id, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES ('source-revision-1', 'source-1', 1, 'USER_COMMAND_RECORDED', 'COMPLETE',
       'content-1', 1, 0, 1, 1, 1)`,
  );
  database.run(
    `INSERT INTO se_evidence (
       evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms
     ) VALUES ('evidence-1', 'source-revision-1', 'USER', 0, NULL, 1)`,
  );
  database.run(`INSERT INTO se_evidence_spans VALUES ('span-1', 'evidence-1', 0, 4, ?, 1, 1, 1)`, 'a'.repeat(64));
  database.run(
    `INSERT INTO se_user_command_receipts (
       command_id, typed_kind, source_id, source_revision_id, evidence_span_id,
       command_fingerprint, created_at_ms
     ) VALUES ('standard-command-1', 'JUDGMENT_STANDARD_COMMAND_V1', 'source-1',
       'source-revision-1', 'span-1', ?, 1)`,
    'b'.repeat(64),
  );
  database.run(
    `INSERT INTO cg_judgment_standard_payloads (
       cognitive_revision_id, semantic_form, command_id, payload_version,
       payload_json, canonical_digest, norm_source_revision_id,
       norm_evidence_span_id, material_applicability_covered, created_at_ms
     ) VALUES ('revision-1', 'JUDGMENT_STANDARD_V1', 'standard-command-1', 1,
       '{}', ?, 'source-revision-1', 'span-1', 1, 1)`,
    'c'.repeat(64),
  );
  return { database, store: new SqliteCognitionEvidenceGapStore(database) };
}

const requirement = {
  role: 'SUPPORT' as const,
  description: 'Use primary maintenance records',
  acceptableSourceKindIds: ['FILE' as const],
  minIndependentGroups: 2,
  requiresObjectiveObservation: false,
};
const applicability = {
  summary: 'Production dependencies',
  activities: [],
  objects: [],
  toolsTechnologies: [],
  environments: [],
  audiences: [],
};

describe('Cognition EvidenceGap store', () => {
  it('materializes one idempotent STANDARD_REQUIREMENT gap and supports only legal local transitions', () => {
    const { store } = fixture();
    const sourceCutDigest = evidenceGapSourceCutDigest([{ sourceRevisionId: 'source-revision-1', evidenceSpanId: 'span-1', sourceGeneration: 1 }]);
    const created = store.ensureStandardRequirement({
      judgmentRevisionId: 'revision-1',
      requirementOrdinal: 0,
      requirement,
      applicability,
      sourceCutDigest,
      causalRootRef: 'judgment:revision-1',
      createdAtMs: 10,
    });
    expect(created).toMatchObject({ target: { kind: 'STANDARD_REQUIREMENT' }, state: 'OPEN', generation: 1, sourceCutDigest });
    expect(
      store.ensureStandardRequirement({
        judgmentRevisionId: 'revision-1',
        requirementOrdinal: 0,
        requirement,
        applicability,
        sourceCutDigest,
        causalRootRef: 'judgment:revision-1',
        createdAtMs: 11,
      }),
    ).toEqual(created);

    expect(() => store.transition({ gapId: created.gapId, expectedGeneration: 1, state: 'PARTIALLY_ADDRESSED', sourceCutDigest, updatedAtMs: 12 })).toThrow(
      CognitionEvidenceGapConflict,
    );
    const partialCut = evidenceGapSourceCutDigest([{ sourceRevisionId: 'source-revision-2', evidenceSpanId: 'span-2', sourceGeneration: 1 }]);
    const partial = store.transition({
      gapId: created.gapId,
      expectedGeneration: 1,
      state: 'PARTIALLY_ADDRESSED',
      sourceCutDigest: partialCut,
      updatedAtMs: 12,
    });
    expect(partial).toMatchObject({ state: 'PARTIALLY_ADDRESSED', generation: 2 });
    const addressedCut = evidenceGapSourceCutDigest([{ sourceRevisionId: 'source-revision-3', evidenceSpanId: 'span-3', sourceGeneration: 1 }]);
    const addressed = store.transition({ gapId: created.gapId, expectedGeneration: 2, state: 'ADDRESSED', sourceCutDigest: addressedCut, updatedAtMs: 13 });
    expect(addressed).toMatchObject({ state: 'ADDRESSED', generation: 3 });
    expect(() =>
      store.transition({ gapId: created.gapId, expectedGeneration: 3, state: 'PARTIALLY_ADDRESSED', sourceCutDigest: partialCut, updatedAtMs: 14 }),
    ).toThrow(CognitionEvidenceGapConflict);
  });

  it('reopens an addressed gap only for a changed eligible source cut and rejects stale CAS', () => {
    const { store } = fixture();
    const firstCut = evidenceGapSourceCutDigest([{ sourceRevisionId: 'r1', evidenceSpanId: 's1', sourceGeneration: 1 }]);
    const nextCut = evidenceGapSourceCutDigest([{ sourceRevisionId: 'r2', evidenceSpanId: 's2', sourceGeneration: 2 }]);
    const gap = store.ensureStandardRequirement({
      judgmentRevisionId: 'revision-1',
      requirementOrdinal: 0,
      requirement,
      applicability,
      sourceCutDigest: firstCut,
      causalRootRef: 'judgment:revision-1',
      createdAtMs: 20,
    });
    const addressedCut = evidenceGapSourceCutDigest([{ sourceRevisionId: 'r-addressed', evidenceSpanId: 's-addressed', sourceGeneration: 1 }]);
    const addressed = store.transition({ gapId: gap.gapId, expectedGeneration: 1, state: 'ADDRESSED', sourceCutDigest: addressedCut, updatedAtMs: 21 });
    expect(() => store.reopen({ gapId: gap.gapId, expectedGeneration: 1, sourceCutDigest: nextCut, updatedAtMs: 22 })).toThrow(CognitionEvidenceGapConflict);
    expect(() => store.reopen({ gapId: gap.gapId, expectedGeneration: 2, sourceCutDigest: addressedCut, updatedAtMs: 22 })).toThrow(
      CognitionEvidenceGapConflict,
    );
    expect(store.reopen({ gapId: gap.gapId, expectedGeneration: addressed.generation, sourceCutDigest: nextCut, updatedAtMs: 23 })).toMatchObject({
      state: 'OPEN',
      generation: 3,
      sourceCutDigest: nextCut,
    });
  });

  it('creates one deterministic Round 2 successor and closes an exhausted gap independently', () => {
    const { database, store } = fixture();
    const webRequirement = { ...requirement, acceptableSourceKindIds: ['WEB' as const], requiresObjectiveObservation: true };
    const firstCut = evidenceGapSourceCutDigest([{ sourceRevisionId: 'r1', evidenceSpanId: 's1', sourceGeneration: 1 }]);
    const gap = store.ensureStandardRequirement({
      judgmentRevisionId: 'revision-1',
      requirementOrdinal: 0,
      requirement: webRequirement,
      applicability,
      sourceCutDigest: firstCut,
      causalRootRef: 'judgment:revision-1',
      createdAtMs: 30,
    });
    const checkpointId = randomUUID();
    const summaryDigest = 'd'.repeat(64);
    database.run(
      `INSERT INTO cg_judgment_evidence_checkpoints (
         checkpoint_id, kind, judgment_revision_id, target_gap_id, target_gap_generation,
         checkpoint_ordinal, distinct_situation_count, owner_fact_refs_json, result, created_at_ms
       ) VALUES (?, 'AUTOMATIC_SEARCH_CHECKPOINT', 'revision-1', ?, 1, 3, 3, '[]', 'PUBLIC_QUERY_APPROVAL_REQUIRED', 30)`,
      checkpointId,
      gap.gapId,
    );
    database.run(
      `INSERT INTO cg_judgment_evidence_summaries
       (checkpoint_id, judgment_revision_id, summary_json, canonical_digest, created_at_ms)
       VALUES (?, 'revision-1', '{}', ?, 30)`,
      checkpointId,
      summaryDigest,
    );
    const plans = new SqliteCognitionExternalEvidencePlanStore(database);
    const initial = plans.ensureInitialPlan({
      gap,
      checkpointId,
      checkpointOrdinal: 3,
      rollingSummaryDigest: summaryDigest,
      publicQueryApprovalCommandId: randomUUID(),
      publicQuestion: 'What public maintenance evidence supports this requirement?',
      deleteGeneration: 0,
      nowMs: 31,
    });
    const successor = plans.ensureSuccessor({
      gap,
      expectedCurrentPlanId: initial.planId,
      expectedCurrentPlanGeneration: 1,
      roundOneResultSetDigest: 'e'.repeat(64),
      reformulationReason: 'SINGLE_PROVENANCE_GROUP',
      nowMs: 32,
    });
    expect(successor).toMatchObject({ planGeneration: 2, parentPlanRef: initial.planId });
    expect(successor.rounds[0]).toEqual(initial.rounds[0]);
    expect(successor.rounds[1]).toMatchObject({
      ordinal: 2,
      publicQuestion: 'Which independent public sources directly answer: What public maintenance evidence supports this requirement?',
      prerequisiteRoundRef: 'e'.repeat(64),
      reformulationReason: 'SINGLE_PROVENANCE_GROUP',
    });
    expect(successor.rounds[1]!.queryDigest).not.toBe(initial.rounds[0]!.queryDigest);
    expect(
      plans.ensureSuccessor({
        gap,
        expectedCurrentPlanId: initial.planId,
        expectedCurrentPlanGeneration: 1,
        roundOneResultSetDigest: 'e'.repeat(64),
        reformulationReason: 'SINGLE_PROVENANCE_GROUP',
        nowMs: 33,
      }).planId,
    ).toBe(successor.planId);
    expect(() =>
      plans.ensureSuccessor({
        gap,
        expectedCurrentPlanId: successor.planId,
        expectedCurrentPlanGeneration: 2,
        roundOneResultSetDigest: 'f'.repeat(64),
        reformulationReason: 'REQUIREMENT_NOT_COVERED',
        nowMs: 34,
      }),
    ).toThrow(CognitionExternalEvidencePlanConflict);

    expect(
      store.transition({
        gapId: gap.gapId,
        expectedGeneration: gap.generation,
        state: 'CLOSED_UNRESOLVED',
        sourceCutDigest: gap.sourceCutDigest,
        updatedAtMs: 35,
      }),
    ).toMatchObject({ state: 'CLOSED_UNRESOLVED', generation: 2, sourceCutDigest: gap.sourceCutDigest });
  });
});
