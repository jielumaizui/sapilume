import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cognitionFreshness } from '../../modules/cognition/cognition-quality-contract.js';
import { CognitionQuality } from '../../modules/cognition/cognition-quality.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { CognitionHiveReadModel } from '../../support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../../support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../../support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../../support/read-models/garden-summary-read-model.js';
import { ReadModelMaintenance } from '../../support/read-models/read-model-maintenance.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../../support/read-models/source-library-read-model.js';
import { createGlobalCognitionTestHarness, insertFinalRevision } from '../../test-support/global-cognition-test-support.js';
import { SqliteCognitionQualityStore } from './cognition-quality-store.js';
import { canonicalJson } from '../../support/canonical-json.js';
import type { SqliteDatabase } from './database.js';

const harness = createGlobalCognitionTestHarness();
const { setup } = harness;
afterEach(() => {
  vi.useRealTimers();
  harness.cleanup();
});

async function drainQuality(quality: CognitionQuality, evaluatedAtMs: number): Promise<void> {
  vi.setSystemTime(evaluatedAtMs);
  for (let batch = 0; batch < 32; batch += 1) {
    const claim = quality.claimDue(evaluatedAtMs, 1)[0];
    if (claim === undefined) return;
    await quality.executeClaim(claim, new AbortController().signal);
  }
  throw new Error('quality sweep exceeded its bounded test batches');
}

async function drainReadModels(maintenance: ReadModelMaintenance, nowMs: number): Promise<void> {
  for (;;) {
    const claim = maintenance.claimDue(nowMs, 1)[0];
    if (claim === undefined) return;
    await maintenance.executeClaim(claim, new AbortController().signal);
  }
}

function qualityRuntime(database: SqliteDatabase) {
  const readModels = new ReadModelStore(database);
  const store = new SqliteCognitionQualityStore(database, readModels);
  const attention = new NeedsAttention(database);
  const workshop = new CognitionWorkshopReadModel(database);
  const hive = new CognitionHiveReadModel(database);
  const quality = new CognitionQuality({ repository: store, claimLeaseMs: 10_000 });
  const maintenance = new ReadModelMaintenance({
    store: readModels,
    sources: new SourceLibraryReadModel(database),
    workshop,
    hive,
    moc: new CognitionMocReadModel(database),
    garden: new GardenSummaryReadModel(database),
    needsAttention: attention,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 10_000,
  });
  return { readModels, store, attention, workshop, hive, quality, maintenance };
}

describe('P2-03D Cognition quality owner', () => {
  it('uses UTF-16 code-unit canonical JSON and rejects unsupported values', () => {
    expect(canonicalJson({ ä: 1, z: 2 })).toBe('{"z":2,"ä":1}');
    expect(canonicalJson({ '\uE000': 1, '😀': 2 })).toBe('{"😀":2,"":1}');
    expect(() => canonicalJson({ invalid: undefined })).toThrow();
  });

  it('restarts a multi-claim sweep before resolution when an owner watermark drifts', () => {
    const { database, repository } = setup();
    for (let index = 0; index < 129; index += 1) {
      insertFinalRevision(repository, `drift-cognition-${index}`, `drift-r-${index}`, 'WorldClaim');
    }
    database.run(
      `UPDATE cg_revisions SET temporal_validity='EFFECTIVE_WINDOW', expires_at_ms=500
       WHERE cognitive_revision_id LIKE 'drift-r-%'`,
    );
    const store = new SqliteCognitionQualityStore(database, new ReadModelStore(database));
    const firstClaim = store.claimDue(1_000, 10_000)!;
    store.reconcile(firstClaim.claimToken, 1_000);
    const first = database.get<{
      sweep_token: string;
      sweep_stage: string;
      finding_versions: number;
    }>(
      `SELECT state.sweep_token, state.sweep_stage,
              (SELECT COUNT(*) FROM cg_quality_finding_versions) AS finding_versions
       FROM cg_quality_evaluation_state AS state WHERE state.state_id=1`,
    )!;
    expect(first.sweep_token).toBeTypeOf('string');
    expect(first.sweep_stage).not.toBe('IDLE');

    database.run('UPDATE cg_owner_state SET watermark=watermark+1 WHERE owner_id=1');
    const secondClaim = store.claimDue(1_000, 10_000)!;
    store.reconcile(secondClaim.claimToken, 1_000);
    const restarted = database.get<{ sweep_token: string; finding_versions: number }>(
      `SELECT state.sweep_token,
              (SELECT COUNT(*) FROM cg_quality_finding_versions) AS finding_versions
       FROM cg_quality_evaluation_state AS state WHERE state.state_id=1`,
    )!;
    expect(restarted.sweep_token).not.toBe(first.sweep_token);
    expect(restarted.finding_versions).toBe(first.finding_versions);
    expect(
      database.get<{ stale_seen: number }>(`SELECT COUNT(*) AS stale_seen FROM cg_quality_evaluation_seen WHERE sweep_token=?`, first.sweep_token),
    ).toEqual({ stale_seen: 0 });
  });

  it('versions every typed finding, schedules future attention, and rebuilds consumers', async () => {
    expect(
      cognitionFreshness(
        {
          openFindingCount: 1,
          firstActiveFromMs: 2_000,
          firstTemporalReviewAtMs: null,
        },
        2_000,
      ),
    ).toBe('NEEDS_ATTENTION');

    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { database, repository } = setup();
    insertFinalRevision(repository, 'quality-cognition-1', 'quality-r1', 'WorldClaim');
    insertFinalRevision(repository, 'quality-cognition-2', 'quality-r2', 'WorldClaim');
    database.run(
      `UPDATE cg_revisions SET temporal_validity = 'EFFECTIVE_WINDOW', expires_at_ms = 2000
       WHERE cognitive_revision_id = 'quality-r1'`,
    );
    database.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms)
       VALUES ('content-2', ?, 4, ?, 100)`,
      createHash('sha256').update('next').digest('hex'),
      Buffer.from('next'),
    );
    database.run(
      `INSERT INTO se_source_revisions (
         source_revision_id, source_id, parent_source_revision_id, revision_seq,
         revision_kind, completeness, content_id, permission_generation_observed,
         deletion_generation_observed, committed_at_ms
       ) VALUES (
         'source-revision-2', 'source-1', 'source-revision-1', 2,
         'FILE_IMPORTED', 'COMPLETE', 'content-2', 0, 0, 100
       )`,
    );
    database.run(
      `UPDATE se_content_objects SET payload = NULL, removed_at_ms = 900
       WHERE content_id = 'content-1'`,
    );
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, decision, reason_code,
         result_cognition_id, result_revision_id, created_at_ms
       ) VALUES (
         'quality-admission', 'operation-1', 'ACCEPT', 'QUALITY_FIXTURE',
         'quality-cognition-1', 'quality-r1', 500
       )`,
    );
    database.run(
      `INSERT INTO cg_relations (
         relation_id, from_revision_id, to_revision_id, relation_type,
         admission_decision_id, created_by_operation_id, lifecycle_state, created_at_ms
       ) VALUES (
         'quality-conflict', 'quality-r1', 'quality-r2', 'CONTRADICTS',
         'quality-admission', 'operation-1', 'ACTIVE', 500
       )`,
    );
    database.run(
      `INSERT INTO cg_distillation_states (
         subject_key, subject_kind, source_revision_id,
         contiguous_covered_through_seq, partial_covered_through_ordinal,
         processor_version, created_at_ms, updated_at_ms
       ) VALUES ('quality-subject', 'FILE', 'source-revision-1', 0, 0, 'quality-v1', 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_coverage_segments (
         segment_id, subject_key, contract_version, channel, kind,
         start_seq, end_seq, scan_through_seq, partial_through_ordinal,
         source_revision_refs_json, evidence_span_refs_json, window_status,
         revisit_trigger, gap_code, operation_id, created_at_ms, window_result_json
       ) VALUES
         ('quality-gap', 'quality-subject', 'P2_EXPLICIT_V1', 'EXPLICIT', 'HOLE',
          1, 2, 2, 0, '[]', '[]', 'FAILED', NULL, 'MISSING_RANGE', 'operation-1', 100, NULL),
         ('quality-tail', 'quality-subject', 'P2_EXPLICIT_V1', 'EXPLICIT', 'OPEN_TAIL',
          3, 4, 3, 0, '[]', '[]', 'WAITING_FOR_CONTEXT', 'NEXT_COMPLETE_TURN',
          'OPEN_TAIL', 'operation-1', 100,
          '{"kind":"DEFERRED","reasonCode":"OPEN_TAIL","revisitTrigger":"NEXT_COMPLETE_TURN"}')`,
    );
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version,
         priority, subject_key, created_at_ms
       ) VALUES ('quality-trigger-2', 'AUTOMATIC_WINDOW', 0, 'quality-v1', 1, 'quality-subject', 600)`,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, priority,
         interpretation_rounds, retry_count, failure_code, created_at_ms,
         updated_at_ms, terminal_at_ms, operation_kind
       ) VALUES (
         'quality-consolidation', 'quality-trigger-2', 'conflict', 'quality-input', 0,
         1, 0, 'CONSOLIDATION_CONFLICT', 600, 700, 700, 'CONSOLIDATION'
       )`,
    );
    database.run(
      `INSERT INTO cg_conversation_episodes (
         episode_id, subject_key, episode_seq, status, start_seq, end_seq,
         boundary_reason_code, open_claim_span_refs_json, processor_version,
         created_at_ms, updated_at_ms, closed_at_ms
       ) VALUES (
         'fixture-episode', 'quality-subject', 1, 'CLOSED', 1, 4,
         'FIXTURE_BOUNDARY', '[]', 'quality-v1', 500, 600, 600
       )`,
    );
    database.run(
      `INSERT INTO cg_consolidation_cuts (
         cut_id, operation_id, episode_id, subject_key, cut_seq, cut_digest,
         input_revision_ids_json, evidence_span_refs_json, allowed_influence_json,
         denied_agent_ids_json, created_at_ms
       ) VALUES (
         'quality-cut', 'quality-consolidation', 'fixture-episode', 'quality-subject', 1,
         'quality-cut-digest', '["quality-r1","quality-r2"]', '["span-1"]',
         '["RETRIEVAL"]', '[]', 600
       )`,
    );

    const { attention, workshop, hive, quality, maintenance } = qualityRuntime(database);
    await drainQuality(quality, 1_000);
    await drainReadModels(maintenance, 1_000);
    const projected = workshop.listQualityFindings({
      limit: 20,
      highSequence: workshop.qualityHighSequence(),
      beforeSequence: Number.MAX_SAFE_INTEGER,
      statuses: [],
    });
    expect(new Set(projected.map((finding) => finding.findingKind))).toEqual(
      new Set([
        'COVERAGE_GAP',
        'STALE_OPEN_TAIL',
        'UNRESOLVED_CONFLICT',
        'SOURCE_REVISION_DRIFT',
        'EVIDENCE_DEGRADATION',
        'TEMPORAL_REVIEW',
        'CONSOLIDATION_FAILURE',
      ]),
    );
    expect(attention.pageOpen({ limit: 50 }).issues).toHaveLength(7);
    expect(
      database.get(
        `SELECT status, due_at_ms FROM app_projection_work_receipts
       WHERE projection_kind='HIVE' AND owner_kind='COGNITION'
         AND owner_object_id='quality-cognition-1' AND due_at_ms=2000`,
      ),
    ).toEqual({ status: 'scheduled', due_at_ms: 2_000 });
    expect(
      database.all(
        `SELECT status, due_at_ms, COUNT(*) AS count
       FROM app_projection_work_receipts
       WHERE projection_kind='HIVE' AND owner_kind='COGNITION'
         AND owner_object_id='quality-cognition-1'
       GROUP BY status, due_at_ms ORDER BY due_at_ms`,
      ),
    ).toEqual([
      { status: 'done', due_at_ms: 2, count: 1 },
      { status: 'scheduled', due_at_ms: 2_000, count: 1 },
      { status: 'scheduled', due_at_ms: 86_400_100, count: 1 },
    ]);

    expect(quality.inspectCognition('quality-cognition-1', 1_000).freshness).toBe('NEEDS_ATTENTION');
    expect(quality.inspectCognition('quality-cognition-1', 90_000_000).freshness).toBe('EXPIRED');

    const conflict = quality.inspectCognition('quality-cognition-1', 1_000).findings.find((finding) => finding.kind === 'UNRESOLVED_CONFLICT')!;
    const conflictIssue = attention.pageOpen({ limit: 50 }).issues.find((issue) => issue.objectKey === conflict.findingKey)!;
    expect(attention.dismiss(conflictIssue.issueId)).toBe(true);
    await drainQuality(quality, 1_000);
    await drainReadModels(maintenance, 1_000);
    expect(attention.pageOpen({ limit: 50 }).issues.some((issue) => issue.objectKey === conflict.findingKey)).toBe(false);
    expect(
      workshop.listQualityFindings({
        limit: 20,
        highSequence: workshop.qualityHighSequence(),
        beforeSequence: Number.MAX_SAFE_INTEGER,
        statuses: [],
      }),
    ).toHaveLength(projected.length);
    expect(hive.cell('quality-cognition-1')).toMatchObject({
      freshnessStatus: 'NEEDS_ATTENTION',
      qualityFindingCount: expect.any(Number),
    });

    // A future temporal refresh cannot stand in for a quality change that is
    // visible now. Simulate the earlier immediate receipt already completing,
    // then resolve the conflict before the scheduled temporal boundary.
    database.run(
      `UPDATE app_projection_work_receipts SET status='done', applied_at_ms=1200
       WHERE projection_kind='HIVE' AND owner_kind='COGNITION'
         AND owner_object_id='quality-cognition-1' AND status='pending'`,
    );
    database.run(
      `UPDATE cg_relations SET lifecycle_state='HISTORICAL'
       WHERE relation_id='quality-conflict'`,
    );
    database.run(
      `UPDATE cg_owner_state SET watermark=watermark+1, context_watermark=context_watermark+1
       WHERE owner_id=1`,
    );
    database.run(`UPDATE cg_quality_evaluation_state SET due_at_ms=1500 WHERE state_id=1`);
    await drainQuality(quality, 1_500);
    await drainReadModels(maintenance, 1_500);
    expect(
      workshop
        .listQualityFindings({
          limit: 20,
          highSequence: workshop.qualityHighSequence(),
          beforeSequence: Number.MAX_SAFE_INTEGER,
          statuses: [],
        })
        .find((finding) => finding.findingKey === conflict.findingKey),
    ).toMatchObject({ status: 'RESOLVED', findingVersion: 2 });
    expect(
      database.get(
        `SELECT status, due_at_ms FROM app_projection_work_receipts
       WHERE projection_kind='HIVE' AND owner_kind='COGNITION'
         AND owner_object_id='quality-cognition-1' AND due_at_ms=1500`,
      ),
    ).toEqual({ status: 'done', due_at_ms: 1_500 });

    database.run(
      `INSERT INTO cg_coverage_segments (
         segment_id, subject_key, contract_version, channel, kind,
         start_seq, end_seq, scan_through_seq, partial_through_ordinal,
         source_revision_refs_json, evidence_span_refs_json, window_status,
         window_result_json, operation_id, created_at_ms
       ) VALUES (
         'quality-covered', 'quality-subject', 'P2_EXPLICIT_V1', 'EXPLICIT', 'COVERED',
         1, 4, 4, 0, '[]', '[]', 'COVERED', '{"kind":"COVERED","candidateCount":0}',
         'operation-1', 60_500
       )`,
    );
    database.run(
      `UPDATE cg_owner_state SET watermark=watermark+1, context_watermark=context_watermark+1
       WHERE owner_id=1`,
    );
    await drainQuality(quality, 61_500);
    await drainReadModels(maintenance, 61_500);
    expect(
      workshop
        .listQualityFindings({
          limit: 20,
          highSequence: workshop.qualityHighSequence(),
          beforeSequence: Number.MAX_SAFE_INTEGER,
          statuses: [],
        })
        .find((finding) => finding.findingKind === 'COVERAGE_GAP'),
    ).toMatchObject({
      status: 'RESOLVED',
      findingVersion: 2,
    });
    database.exec(
      `INSERT INTO cg_distillation_states (
         subject_key, subject_kind, source_revision_id,
         contiguous_covered_through_seq, partial_covered_through_ordinal,
         processor_version, created_at_ms, updated_at_ms
       ) VALUES ('unrelated-subject', 'FILE', 'source-revision-1', 0, 0,
                 'quality-v1', 61600, 61600);
       INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version,
         priority, subject_key, created_at_ms
       ) VALUES ('unrelated-repair-trigger', 'AUTOMATIC_WINDOW', 0, 'quality-v1', 1,
                 'unrelated-subject', 61600);
       INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, priority,
         interpretation_rounds, retry_count, created_at_ms, updated_at_ms,
         terminal_at_ms, operation_kind
       ) VALUES ('unrelated-consolidation-repair', 'unrelated-repair-trigger', 'completed',
                 'unrelated-repair-input', 0, 1, 0, 61600, 61610, 61610, 'CONSOLIDATION');
       INSERT INTO cg_conversation_episodes (
         episode_id, subject_key, episode_seq, status, start_seq, end_seq,
         boundary_reason_code, open_claim_span_refs_json, processor_version,
         created_at_ms, updated_at_ms, closed_at_ms
       ) VALUES ('unrelated-repair-episode', 'unrelated-subject', 1, 'CLOSED', 1, 2,
                 'FIXTURE_BOUNDARY', '[]', 'quality-v1', 61600, 61610, 61610);
       INSERT INTO cg_consolidation_cuts (
         cut_id, operation_id, episode_id, subject_key, cut_seq, cut_digest,
         input_revision_ids_json, evidence_span_refs_json, allowed_influence_json,
         denied_agent_ids_json, created_at_ms
       ) VALUES ('unrelated-repair-cut', 'unrelated-consolidation-repair',
                 'unrelated-repair-episode', 'unrelated-subject', 1, 'unrelated-repair-cut-digest',
                 '["quality-r1","quality-r2"]', '["span-1"]', '["RETRIEVAL"]', '[]', 61600)`,
    );
    database.run(
      `UPDATE cg_owner_state SET watermark=watermark+1, context_watermark=context_watermark+1
       WHERE owner_id=1`,
    );
    database.run(`UPDATE cg_quality_evaluation_state SET due_at_ms=61650 WHERE state_id=1`);
    await drainQuality(quality, 61_650);
    await drainReadModels(maintenance, 61_650);
    expect(
      workshop
        .listQualityFindings({
          limit: 50,
          highSequence: workshop.qualityHighSequence(),
          beforeSequence: Number.MAX_SAFE_INTEGER,
          statuses: [],
        })
        .find((finding) => finding.findingKind === 'CONSOLIDATION_FAILURE'),
    ).toMatchObject({
      status: 'OPEN',
      findingVersion: 1,
    });
    database.exec(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version,
         priority, subject_key, created_at_ms
       ) VALUES ('quality-repair-trigger', 'AUTOMATIC_WINDOW', 0, 'quality-v1', 1,
                 'quality-subject', 61700);
       INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, priority,
         interpretation_rounds, retry_count, created_at_ms, updated_at_ms,
         terminal_at_ms, operation_kind
       ) VALUES ('quality-consolidation-repair', 'quality-repair-trigger', 'completed',
                 'quality-repair-input', 0, 1, 0, 61700, 61800, 61800, 'CONSOLIDATION');
       INSERT INTO cg_conversation_episodes (
         episode_id, subject_key, episode_seq, status, start_seq, end_seq,
         boundary_reason_code, open_claim_span_refs_json, processor_version,
         created_at_ms, updated_at_ms, closed_at_ms
       ) VALUES ('fixture-episode-repair', 'quality-subject', 2, 'CLOSED', 1, 4,
                 'FIXTURE_BOUNDARY', '[]', 'quality-v1', 61700, 61800, 61800);
       INSERT INTO cg_consolidation_cuts (
         cut_id, operation_id, episode_id, subject_key, cut_seq, cut_digest,
         input_revision_ids_json, evidence_span_refs_json, allowed_influence_json,
         denied_agent_ids_json, created_at_ms
       ) VALUES ('quality-repair-cut', 'quality-consolidation-repair',
                 'fixture-episode-repair', 'quality-subject', 1, 'quality-repair-cut-digest',
                 '["quality-r1","quality-r2"]', '["span-1"]', '["RETRIEVAL"]', '[]', 61700)`,
    );
    database.run(
      `UPDATE cg_owner_state SET watermark=watermark+1, context_watermark=context_watermark+1
       WHERE owner_id=1`,
    );
    database.run(`UPDATE cg_quality_evaluation_state SET due_at_ms=62000 WHERE state_id=1`);
    await drainQuality(quality, 62_000);
    await drainReadModels(maintenance, 62_000);
    expect(
      workshop
        .listQualityFindings({
          limit: 50,
          highSequence: workshop.qualityHighSequence(),
          beforeSequence: Number.MAX_SAFE_INTEGER,
          statuses: [],
        })
        .find((finding) => finding.findingKind === 'CONSOLIDATION_FAILURE'),
    ).toMatchObject({
      status: 'RESOLVED',
      findingVersion: 2,
    });
    expect(() => database.run(`UPDATE cg_quality_finding_versions SET status = 'OPEN' WHERE finding_key = ?`, conflict.findingKey)).toThrow(/immutable/u);
    expect(
      database.all<{ owner_kind: string }>(
        `SELECT DISTINCT owner_kind FROM app_projection_work_receipts
       WHERE owner_kind IN ('QUALITY_FINDING', 'COGNITION') ORDER BY owner_kind`,
      ),
    ).toEqual([{ owner_kind: 'COGNITION' }, { owner_kind: 'QUALITY_FINDING' }]);

    database.exec(
      `CREATE TRIGGER reject_redundant_quality_sweep
       BEFORE INSERT ON cg_quality_evaluation_seen
       BEGIN SELECT RAISE(ABORT, 'redundant quality sweep'); END`,
    );
    await drainQuality(quality, 122_000);
    database.exec('DROP TRIGGER reject_redundant_quality_sweep');
    expect(
      database.get(
        `SELECT sweep_stage, last_evaluated_at_ms
       FROM cg_quality_evaluation_state WHERE state_id=1`,
      ),
    ).toEqual({ sweep_stage: 'IDLE', last_evaluated_at_ms: 122_000 });
  });

  it('resolves a coverage gap only with a same-channel covering segment at the exact boundary', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { database } = setup();
    database.run(
      `INSERT INTO cg_distillation_states (
         subject_key, subject_kind, source_revision_id,
         contiguous_covered_through_seq, partial_covered_through_ordinal,
         processor_version, created_at_ms, updated_at_ms
       ) VALUES ('shared-subject', 'CONVERSATION', NULL, 0, 0, 'quality-v1', 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_conversation_episodes (
         episode_id, subject_key, episode_seq, status, start_seq, end_seq,
         boundary_reason_code, open_claim_span_refs_json, processor_version,
         created_at_ms, updated_at_ms, closed_at_ms
       ) VALUES (
         'shared-episode', 'shared-subject', 1, 'CLOSED', 1, 4,
         'QUALITY_FIXTURE', '[]', 'quality-v1', 100, 100, 100
       )`,
    );
    database.run(
      `INSERT INTO cg_coverage_segments (
         segment_id, subject_key, episode_id, contract_version, channel, kind,
         start_seq, end_seq, scan_through_seq, partial_through_ordinal,
         source_revision_refs_json, evidence_span_refs_json, window_status,
         window_result_json, boundary_review_json, gap_code, operation_id, created_at_ms
       ) VALUES
         ('automatic-gap', 'shared-subject', 'shared-episode', 'P2_EPISODE_V1', 'AUTOMATIC', 'HOLE',
          1, 4, 4, 0, '[]', '[]', 'FAILED', NULL, NULL, 'MISSING_RANGE', NULL, 100),
         ('explicit-covered', 'shared-subject', NULL, 'P2_EXPLICIT_V1', 'EXPLICIT', 'COVERED',
          1, 4, 4, 0, '[]', '[]', 'COVERED', '{"kind":"COVERED","candidateCount":0}',
          NULL, NULL, NULL, 100)`,
    );
    const { workshop, quality, maintenance } = qualityRuntime(database);
    await drainQuality(quality, 1_000);
    await drainReadModels(maintenance, 1_000);
    expect(
      workshop.listQualityFindings({
        limit: 10,
        highSequence: workshop.qualityHighSequence(),
        beforeSequence: Number.MAX_SAFE_INTEGER,
        statuses: [],
      }),
    ).toEqual([
      expect.objectContaining({
        findingKind: 'COVERAGE_GAP',
        objectId: 'automatic-gap',
        status: 'OPEN',
      }),
    ]);

    database.run(
      `INSERT INTO cg_coverage_segments (
         segment_id, subject_key, episode_id, contract_version, channel, kind,
         start_seq, end_seq, scan_through_seq, partial_through_ordinal,
         source_revision_refs_json, evidence_span_refs_json, window_status,
         window_result_json, boundary_review_json, gap_code, operation_id, created_at_ms
       ) VALUES (
         'automatic-covered', 'shared-subject', 'shared-episode', 'P2_EPISODE_V1', 'AUTOMATIC', 'COVERED',
         1, 4, 4, 0, '[]', '[]', 'COVERED', '{"kind":"COVERED","candidateCount":0}',
         '{"closeEpisode":false,"reasonCode":"QUALITY_FIXTURE"}', NULL, NULL, 100
       )`,
    );
    database.run(
      `UPDATE cg_owner_state SET watermark=watermark+1, context_watermark=context_watermark+1
       WHERE owner_id=1`,
    );
    await drainQuality(quality, 61_000);
    await drainReadModels(maintenance, 61_000);
    expect(
      workshop.listQualityFindings({
        limit: 10,
        highSequence: workshop.qualityHighSequence(),
        beforeSequence: Number.MAX_SAFE_INTEGER,
        statuses: [],
      }),
    ).toEqual([
      expect.objectContaining({
        findingKind: 'COVERAGE_GAP',
        objectId: 'automatic-gap',
        status: 'RESOLVED',
        findingVersion: 2,
      }),
      expect.objectContaining({
        findingKind: 'COVERAGE_GAP',
        objectId: 'automatic-gap',
        status: 'OPEN',
        findingVersion: 1,
      }),
    ]);
  });
});
