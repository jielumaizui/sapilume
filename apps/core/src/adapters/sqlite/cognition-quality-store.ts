import { randomUUID } from 'node:crypto';
import type {
  CognitionQualityClaim,
  CognitionQualityFinding,
  CognitionQualityRepository,
  CognitionQualitySummary,
} from '../../modules/cognition/cognition-quality-contract.js';
import { qualityFindingOwnerObjectId } from '../../modules/cognition/cognition-quality-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SqliteCognitionQualityCurrentIndex } from './cognition-quality-current-index.js';
import { CognitionEpisodeRepository } from './cognition-episode-repository.js';
import {
  CognitionQualityStateCorrupt,
  digest,
  findingBatch,
  findingFromRow,
  findingIdentity,
  nextQualityStage,
  FINDING_INSERT_BATCH_SIZE,
  QUALITY_EVALUATION_BATCH_SIZE,
  QUALITY_EVALUATION_INTERVAL_MS,
  QUALITY_EVALUATION_STAGES,
  STALE_OPEN_TAIL_AFTER_MS,
  type DesiredFinding,
  type DesiredFindingBatch,
  type FindingRow,
  type QualityEvaluationStateRow,
  type QualityEvaluationStage,
  type RevisionHealthRow,
} from './cognition-quality-store-model.js';
import { canonicalJson } from '../../support/canonical-json.js';
import type { SqliteDatabase } from './database.js';

/** SQLite adapter for the one versioned Cognition quality owner. */
export class SqliteCognitionQualityStore implements CognitionQualityRepository {
  private readonly currentIndex: SqliteCognitionQualityCurrentIndex;
  private readonly coverage: CognitionEpisodeRepository;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
  ) {
    this.currentIndex = new SqliteCognitionQualityCurrentIndex(db);
    this.coverage = new CognitionEpisodeRepository(db);
  }

  recoverExpired(nowMs: number): number {
    return this.db.run(
      `UPDATE cg_quality_evaluation_state
       SET status = 'PENDING', due_at_ms = MIN(due_at_ms, ?),
           claim_token = NULL, lease_until_ms = NULL,
           last_error_code = 'LEASE_EXPIRED'
       WHERE state_id = 1 AND status = 'PROCESSING' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }

  claimDue(nowMs: number, leaseMs: number): CognitionQualityClaim | null {
    const claimToken = randomUUID();
    const leaseUntilMs = nowMs + leaseMs;
    const row = this.db.get<{ state_id: number }>(
      `UPDATE cg_quality_evaluation_state
       SET status = 'PROCESSING', claim_token = ?, lease_until_ms = ?, last_error_code = NULL
       WHERE state_id = 1 AND status = 'PENDING' AND due_at_ms <= ?
       RETURNING state_id`,
      claimToken,
      leaseUntilMs,
      nowMs,
    );
    return row === undefined
      ? null
      : {
          ownerId: 'cognition-quality',
          workId: 'cognition-quality-evaluation',
          claimToken,
          leaseUntilMs,
          deadlineMs: leaseUntilMs,
        };
  }

  renew(claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE cg_quality_evaluation_state SET lease_until_ms = ?
       WHERE state_id = 1 AND status = 'PROCESSING' AND claim_token = ?`,
        leaseUntilMs,
        claimToken,
      ).changes === 1
    );
  }

  reconcile(claimToken: string, nowMs: number): readonly CognitionQualityFinding[] {
    return this.db.transaction(() => {
      const state = this.db.get<QualityEvaluationStateRow>(
        `SELECT last_evaluated_at_ms, sweep_token, sweep_stage, scan_after_key,
                sweep_cognition_watermark, sweep_source_watermark,
                last_cognition_watermark, last_source_watermark
         FROM cg_quality_evaluation_state
         WHERE state_id = 1 AND status = 'PROCESSING' AND claim_token = ?`,
        claimToken,
      );
      if (state === undefined) throw new CognitionQualityStateCorrupt();
      let sweepToken = state.sweep_token;
      let stage = state.sweep_stage;
      let afterKey = state.scan_after_key;
      let cognitionWatermark = state.sweep_cognition_watermark;
      let sourceWatermark = state.sweep_source_watermark;
      if (stage !== 'IDLE') {
        const current = this.ownerWatermarks();
        if (current.cognition !== cognitionWatermark || current.source !== sourceWatermark) {
          this.db.run('DELETE FROM cg_quality_evaluation_seen');
          sweepToken = null;
          stage = 'IDLE';
          afterKey = null;
          cognitionWatermark = null;
          sourceWatermark = null;
        }
      }
      if (stage === 'IDLE') {
        const watermarks = this.ownerWatermarks();
        if (
          state.last_evaluated_at_ms !== null &&
          state.last_cognition_watermark === watermarks.cognition &&
          state.last_source_watermark === watermarks.source
        ) {
          this.releaseClaim({
            claimToken,
            dueAtMs: nowMs + QUALITY_EVALUATION_INTERVAL_MS,
            lastEvaluatedAtMs: nowMs,
            sweepToken: null,
            stage: 'IDLE',
            afterKey: null,
            cognitionWatermark: null,
            sourceWatermark: null,
            lastCognitionWatermark: watermarks.cognition,
            lastSourceWatermark: watermarks.source,
          });
          return [];
        }
        this.db.run('DELETE FROM cg_quality_evaluation_seen');
        sweepToken = randomUUID();
        stage = QUALITY_EVALUATION_STAGES[0];
        afterKey = null;
        cognitionWatermark = watermarks.cognition;
        sourceWatermark = watermarks.source;
      }
      if (sweepToken === null || cognitionWatermark === null || sourceWatermark === null) {
        throw new CognitionQualityStateCorrupt();
      }

      if (stage === 'RESOLVE') {
        return this.reconcileResolutions({
          claimToken,
          nowMs,
          state,
          sweepToken,
          cognitionWatermark,
          sourceWatermark,
          afterKey,
        });
      }

      let batch = this.desiredFindingBatch(stage, afterKey);
      while (batch.findings.length === 0 && batch.finished) {
        stage = nextQualityStage(stage);
        afterKey = null;
        if (stage === 'RESOLVE') {
          return this.reconcileResolutions({
            claimToken,
            nowMs,
            state,
            sweepToken,
            cognitionWatermark,
            sourceWatermark,
            afterKey: null,
          });
        }
        batch = this.desiredFindingBatch(stage, afterKey);
      }
      const keys = batch.findings.map(findingIdentity);
      this.markSeen(keys, sweepToken);
      const current = new Map(this.currentRowsFor(keys).map((row) => [row.finding_key, row]));
      const inserted = batch.findings.flatMap((condition) => {
        const finding = this.openFinding(condition, current.get(findingIdentity(condition)), nowMs);
        return finding === null ? [] : [finding];
      });
      this.insertFindings(inserted);
      this.recordProjectionChanges(inserted, nowMs);

      const nextStage = batch.finished ? nextQualityStage(stage) : stage;
      this.releaseClaim({
        claimToken,
        dueAtMs: nowMs,
        lastEvaluatedAtMs: state.last_evaluated_at_ms,
        sweepToken,
        stage: nextStage,
        afterKey: batch.finished ? null : batch.nextAfterKey,
        cognitionWatermark,
        sourceWatermark,
      });
      return inserted;
    });
  }

  fail(claimToken: string, failedAtMs: number, errorCode: string): boolean {
    return (
      this.db.run(
        `UPDATE cg_quality_evaluation_state
       SET status = 'PENDING', due_at_ms = ?, claim_token = NULL, lease_until_ms = NULL,
           last_error_code = ?
       WHERE state_id = 1 AND status = 'PROCESSING' AND claim_token = ?`,
        failedAtMs + QUALITY_EVALUATION_INTERVAL_MS,
        errorCode.slice(0, 256),
        claimToken,
      ).changes === 1
    );
  }

  inspectCognition(cognitionId: string, findingLimit: number): CognitionQualitySummary {
    const summary = this.db.get<{
      open_finding_count: number;
      first_active_from_ms: number;
      first_temporal_review_at_ms: number | null;
    }>(
      `SELECT open_finding_count, first_active_from_ms, first_temporal_review_at_ms
       FROM cg_quality_cognition_summary WHERE cognition_id = ?`,
      cognitionId,
    );
    const findings = this.db
      .all<FindingRow>(
        `SELECT finding.*
       FROM cg_quality_current_finding_cognitions AS member
       JOIN cg_quality_finding_versions AS finding
         USING (finding_key, finding_version)
       WHERE member.cognition_id = ? AND member.status = 'OPEN'
       ORDER BY finding.active_from_ms, finding.finding_key LIMIT ?`,
        cognitionId,
        findingLimit,
      )
      .map(findingFromRow);
    return {
      findings,
      openFindingCount: summary?.open_finding_count ?? 0,
      firstActiveFromMs: summary?.first_active_from_ms ?? null,
      firstTemporalReviewAtMs: summary?.first_temporal_review_at_ms ?? null,
    };
  }

  private desiredFindingBatch(stage: Exclude<QualityEvaluationStage, 'IDLE' | 'RESOLVE'>, afterKey: string | null): DesiredFindingBatch {
    const cursor = afterKey ?? '';
    const limit = QUALITY_EVALUATION_BATCH_SIZE + 1;
    if (stage === 'COVERAGE_GAP' || stage === 'STALE_OPEN_TAIL') {
      const rows = this.coverage.unresolvedSegments(stage === 'COVERAGE_GAP' ? 'HOLE' : 'OPEN_TAIL', cursor, limit);
      const selected = rows.slice(0, QUALITY_EVALUATION_BATCH_SIZE);
      const cognitionIds = this.cognitionIdsByOperation(selected.flatMap((row) => (row.operation_id === null ? [] : [row.operation_id])));
      return findingBatch(
        rows,
        (row) => row.segment_id,
        (row) => [
          {
            kind: stage,
            objectKind: 'COVERAGE_SEGMENT',
            objectId: row.segment_id,
            cognitionIds: row.operation_id === null ? [] : (cognitionIds.get(row.operation_id) ?? []),
            activeFromMs: stage === 'COVERAGE_GAP' ? row.created_at_ms : row.created_at_ms + STALE_OPEN_TAIL_AFTER_MS,
            detail: {
              subjectKey: row.subject_key,
              startSeq: row.start_seq,
              endSeq: row.end_seq,
              gapCode: row.gap_code,
            },
          },
        ],
      );
    }
    if (stage === 'UNRESOLVED_CONFLICT') {
      const rows = this.db.all<{
        relation_id: string;
        source_cognition_id: string;
        target_cognition_id: string;
        created_at_ms: number;
      }>(
        `SELECT relation.relation_id, source.cognition_id AS source_cognition_id,
                target.cognition_id AS target_cognition_id, relation.created_at_ms
         FROM cg_relations AS relation INDEXED BY cg_quality_relations_unresolved_conflict
         JOIN cg_revisions AS source ON source.cognitive_revision_id = relation.from_revision_id
         JOIN cg_revisions AS target ON target.cognitive_revision_id = relation.to_revision_id
         JOIN cg_cognitions AS source_owner
           ON source_owner.cognition_id = source.cognition_id
          AND source_owner.current_revision_id = source.cognitive_revision_id
          AND source_owner.lifecycle_state = 'ACTIVE'
         JOIN cg_cognitions AS target_owner
           ON target_owner.cognition_id = target.cognition_id
          AND target_owner.current_revision_id = target.cognitive_revision_id
          AND target_owner.lifecycle_state = 'ACTIVE'
         WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
           AND relation.relation_id > ?
         ORDER BY relation.relation_id LIMIT ?`,
        cursor,
        limit,
      );
      return findingBatch(
        rows,
        (row) => row.relation_id,
        (row) => [
          {
            kind: 'UNRESOLVED_CONFLICT',
            objectKind: 'RELATION',
            objectId: row.relation_id,
            cognitionIds: [row.source_cognition_id, row.target_cognition_id],
            activeFromMs: row.created_at_ms,
            detail: { relationType: 'CONTRADICTS' },
          },
        ],
      );
    }
    if (stage === 'REVISION_HEALTH') {
      const rows = this.db.all<RevisionHealthRow>(
        `WITH selected AS MATERIALIZED (
           SELECT cognition_id, current_revision_id
           FROM cg_cognitions
           WHERE lifecycle_state = 'ACTIVE' AND cognition_id > ?
           ORDER BY cognition_id LIMIT ?
         )
         SELECT selected.cognition_id, revision.cognitive_revision_id, revision.created_at_ms,
                SUM(CASE WHEN source_revision.source_revision_id IS NOT NULL AND EXISTS (
                  SELECT 1 FROM se_source_revisions AS newer
                  WHERE newer.source_id = source_revision.source_id
                    AND newer.revision_seq > source_revision.revision_seq
                ) THEN 1 ELSE 0 END) AS drift_count,
                SUM(CASE WHEN evidence.cognitive_revision_id IS NULL
                           OR source.lifecycle_state <> 'ACTIVE'
                           OR content.payload IS NULL THEN 1 ELSE 0 END) AS degraded_count
         FROM selected
         JOIN cg_revisions AS revision
           ON revision.cognitive_revision_id = selected.current_revision_id
          AND revision.lifecycle_state = 'ACTIVE'
         LEFT JOIN cg_revision_evidence AS evidence
           ON evidence.cognitive_revision_id = revision.cognitive_revision_id
          AND evidence.link_role = 'BASIS'
         LEFT JOIN se_source_revisions AS source_revision
           ON source_revision.source_revision_id = evidence.source_revision_id
         LEFT JOIN se_sources AS source ON source.source_id = source_revision.source_id
         LEFT JOIN se_content_objects AS content ON content.content_id = source_revision.content_id
         GROUP BY selected.cognition_id, revision.cognitive_revision_id, revision.created_at_ms
         ORDER BY selected.cognition_id`,
        cursor,
        limit,
      );
      return findingBatch(
        rows,
        (row) => row.cognition_id,
        (row) => [
          ...(row.drift_count > 0
            ? [
                {
                  kind: 'SOURCE_REVISION_DRIFT' as const,
                  objectKind: 'COGNITION_REVISION' as const,
                  objectId: row.cognitive_revision_id,
                  cognitionIds: [row.cognition_id],
                  activeFromMs: row.created_at_ms,
                  detail: { staleBasisCount: row.drift_count },
                },
              ]
            : []),
          ...(row.degraded_count > 0
            ? [
                {
                  kind: 'EVIDENCE_DEGRADATION' as const,
                  objectKind: 'COGNITION_REVISION' as const,
                  objectId: row.cognitive_revision_id,
                  cognitionIds: [row.cognition_id],
                  activeFromMs: row.created_at_ms,
                  detail: { unavailableBasisCount: row.degraded_count },
                },
              ]
            : []),
        ],
      );
    }
    if (stage === 'TEMPORAL_REVIEW') {
      const rows = this.db.all<{
        cognition_id: string;
        cognitive_revision_id: string;
        expires_at_ms: number;
      }>(
        `SELECT cognition.cognition_id, revision.cognitive_revision_id, revision.expires_at_ms
         FROM cg_revisions AS revision INDEXED BY cg_quality_revisions_temporal_review
         JOIN cg_cognitions AS cognition
           ON cognition.cognition_id = revision.cognition_id
          AND cognition.current_revision_id = revision.cognitive_revision_id
          AND cognition.lifecycle_state = 'ACTIVE'
         WHERE revision.lifecycle_state = 'ACTIVE' AND revision.expires_at_ms IS NOT NULL
           AND revision.cognition_id > ?
         ORDER BY revision.cognition_id LIMIT ?`,
        cursor,
        limit,
      );
      return findingBatch(
        rows,
        (row) => row.cognition_id,
        (row) => [
          {
            kind: 'TEMPORAL_REVIEW',
            objectKind: 'COGNITION_REVISION',
            objectId: row.cognitive_revision_id,
            cognitionIds: [row.cognition_id],
            activeFromMs: row.expires_at_ms,
            detail: { expiresAtMs: row.expires_at_ms },
          },
        ],
      );
    }
    const rows = this.db.all<{
      operation_id: string;
      state: string;
      failure_code: string | null;
      last_error_code: string | null;
      terminal_at_ms: number;
    }>(
      `SELECT failed.operation_id, failed.state, failed.failure_code,
              failed.last_error_code, failed.terminal_at_ms
       FROM cg_operations AS failed INDEXED BY cg_quality_operations_consolidation_failure
       JOIN cg_consolidation_cuts AS failed_cut ON failed_cut.operation_id = failed.operation_id
       WHERE failed.operation_kind = 'CONSOLIDATION'
         AND failed.state IN ('needs_target', 'blocked_model_setup', 'blocked_permission', 'conflict', 'failed')
         AND failed.operation_id > ?
         AND NOT EXISTS (
           SELECT 1 FROM cg_consolidation_cuts AS repaired_cut
           JOIN cg_operations AS repaired ON repaired.operation_id = repaired_cut.operation_id
           WHERE repaired_cut.subject_key = failed_cut.subject_key
             AND repaired.state = 'completed'
             AND repaired.created_at_ms > failed.created_at_ms
         )
       ORDER BY failed.operation_id LIMIT ?`,
      cursor,
      limit,
    );
    const cognitionIds = this.cognitionIdsByOperation(rows.slice(0, QUALITY_EVALUATION_BATCH_SIZE).map((row) => row.operation_id));
    return findingBatch(
      rows,
      (row) => row.operation_id,
      (row) => [
        {
          kind: 'CONSOLIDATION_FAILURE',
          objectKind: 'COGNITION_OPERATION',
          objectId: row.operation_id,
          cognitionIds: cognitionIds.get(row.operation_id) ?? [],
          activeFromMs: row.terminal_at_ms,
          detail: {
            state: row.state,
            failureCode: row.failure_code,
            lastErrorCode: row.last_error_code,
          },
        },
      ],
    );
  }

  private cognitionIdsByOperation(operationIds: readonly string[]): Map<string, readonly string[]> {
    const selected = [...new Set(operationIds)];
    if (selected.length === 0) return new Map();
    const grouped = new Map<string, Set<string>>();
    for (const row of this.db.all<{ operation_id: string; cognition_id: string }>(
      `SELECT revision.created_by_operation_id AS operation_id, revision.cognition_id
       FROM json_each(?) AS selected
       JOIN cg_revisions AS revision
         ON revision.created_by_operation_id = CAST(selected.value AS TEXT)
       UNION
       SELECT cut.operation_id, revision.cognition_id
       FROM json_each(?) AS selected
       JOIN cg_consolidation_cuts AS cut
         ON cut.operation_id = CAST(selected.value AS TEXT)
       JOIN json_each(cut.input_revision_ids_json) AS input
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = CAST(input.value AS TEXT)`,
      JSON.stringify(selected),
      JSON.stringify(selected),
    )) {
      const ids = grouped.get(row.operation_id) ?? new Set<string>();
      ids.add(row.cognition_id);
      grouped.set(row.operation_id, ids);
    }
    return new Map([...grouped].map(([operationId, ids]) => [operationId, [...ids].sort()]));
  }

  private reconcileResolutions(input: {
    claimToken: string;
    nowMs: number;
    state: QualityEvaluationStateRow;
    sweepToken: string;
    cognitionWatermark: number;
    sourceWatermark: number;
    afterKey: string | null;
  }): readonly CognitionQualityFinding[] {
    const rows = this.db.all<FindingRow>(
      `SELECT finding.* FROM cg_quality_finding_heads AS head
       JOIN cg_quality_finding_versions AS finding
         USING (finding_key, finding_version)
       WHERE finding.status = 'OPEN' AND finding.finding_key > ? AND NOT EXISTS (
         SELECT 1 FROM cg_quality_evaluation_seen AS seen
         WHERE seen.finding_key = finding.finding_key AND seen.sweep_token = ?
       ) ORDER BY finding.finding_key LIMIT ?`,
      input.afterKey ?? '',
      input.sweepToken,
      QUALITY_EVALUATION_BATCH_SIZE,
    );
    const inserted = rows.map((row) =>
      findingFromRow({
        ...row,
        finding_version: row.finding_version + 1,
        status: 'RESOLVED',
        evaluated_at_ms: input.nowMs,
      }),
    );
    this.insertFindings(inserted);
    this.recordProjectionChanges(inserted, input.nowMs);
    if (rows.length === QUALITY_EVALUATION_BATCH_SIZE) {
      this.releaseClaim({
        claimToken: input.claimToken,
        dueAtMs: input.nowMs,
        lastEvaluatedAtMs: input.state.last_evaluated_at_ms,
        sweepToken: input.sweepToken,
        stage: 'RESOLVE',
        afterKey: rows[rows.length - 1]!.finding_key,
        cognitionWatermark: input.cognitionWatermark,
        sourceWatermark: input.sourceWatermark,
      });
      return inserted;
    }

    const watermarks = this.ownerWatermarks();
    this.db.run('DELETE FROM cg_quality_evaluation_seen');
    if (watermarks.cognition !== input.cognitionWatermark || watermarks.source !== input.sourceWatermark) {
      this.releaseClaim({
        claimToken: input.claimToken,
        dueAtMs: input.nowMs,
        lastEvaluatedAtMs: input.state.last_evaluated_at_ms,
        sweepToken: null,
        stage: 'IDLE',
        afterKey: null,
        cognitionWatermark: null,
        sourceWatermark: null,
      });
      return inserted;
    }
    this.releaseClaim({
      claimToken: input.claimToken,
      dueAtMs: input.nowMs + QUALITY_EVALUATION_INTERVAL_MS,
      lastEvaluatedAtMs: input.nowMs,
      sweepToken: null,
      stage: 'IDLE',
      afterKey: null,
      cognitionWatermark: null,
      sourceWatermark: null,
      lastCognitionWatermark: watermarks.cognition,
      lastSourceWatermark: watermarks.source,
    });
    return inserted;
  }

  private openFinding(condition: DesiredFinding, previous: FindingRow | undefined, nowMs: number): CognitionQualityFinding | null {
    const cognitionIds = [...new Set(condition.cognitionIds)].sort();
    const conditionDigest = digest(
      canonicalJson({
        kind: condition.kind,
        objectKind: condition.objectKind,
        objectId: condition.objectId,
        cognitionIds,
        activeFromMs: condition.activeFromMs,
        detail: condition.detail,
      }),
    );
    if (previous?.status === 'OPEN' && previous.condition_digest === conditionDigest) return null;
    return {
      findingKey: findingIdentity(condition),
      version: (previous?.finding_version ?? 0) + 1,
      kind: condition.kind,
      objectKind: condition.objectKind,
      objectId: condition.objectId,
      cognitionIds,
      status: 'OPEN',
      activeFromMs: condition.activeFromMs,
      conditionDigest,
      detail: condition.detail,
      evaluatedAtMs: nowMs,
    };
  }

  private currentRowsFor(findingKeys: readonly string[]): FindingRow[] {
    if (findingKeys.length === 0) return [];
    return this.db.all<FindingRow>(
      `SELECT finding.* FROM json_each(?) AS selected
       JOIN cg_quality_finding_heads AS head
         ON head.finding_key = CAST(selected.value AS TEXT)
       JOIN cg_quality_finding_versions AS finding
         USING (finding_key, finding_version)`,
      JSON.stringify(findingKeys),
    );
  }

  private markSeen(findingKeys: readonly string[], sweepToken: string): void {
    if (findingKeys.length === 0) return;
    if (
      this.db.run(
        `INSERT INTO cg_quality_evaluation_seen (finding_key, sweep_token)
       SELECT CAST(value AS TEXT), ? FROM json_each(?)
       WHERE 1
       ON CONFLICT(finding_key) DO UPDATE SET sweep_token=excluded.sweep_token`,
        sweepToken,
        JSON.stringify(findingKeys),
      ).changes !== findingKeys.length
    )
      throw new CognitionQualityStateCorrupt();
  }

  private ownerWatermarks(): { cognition: number; source: number } {
    const cognition = this.db.get<{ watermark: number }>('SELECT watermark FROM cg_owner_state WHERE owner_id=1')?.watermark;
    const source = this.db.get<{ latest_written_owner_watermark: number }>(
      `SELECT latest_written_owner_watermark FROM app_projection_watermarks
       WHERE projection_kind='SOURCES'`,
    )?.latest_written_owner_watermark;
    if (cognition === undefined || source === undefined) throw new CognitionQualityStateCorrupt();
    return { cognition, source };
  }

  private releaseClaim(input: {
    claimToken: string;
    dueAtMs: number;
    lastEvaluatedAtMs: number | null;
    sweepToken: string | null;
    stage: QualityEvaluationStage;
    afterKey: string | null;
    cognitionWatermark: number | null;
    sourceWatermark: number | null;
    lastCognitionWatermark?: number;
    lastSourceWatermark?: number;
  }): void {
    if (
      this.db.run(
        `UPDATE cg_quality_evaluation_state
       SET status='PENDING', due_at_ms=?, claim_token=NULL, lease_until_ms=NULL,
           last_evaluated_at_ms=?, last_error_code=NULL, sweep_token=?, sweep_stage=?,
           scan_after_key=?, sweep_cognition_watermark=?, sweep_source_watermark=?,
           last_cognition_watermark=COALESCE(?, last_cognition_watermark),
           last_source_watermark=COALESCE(?, last_source_watermark)
       WHERE state_id=1 AND status='PROCESSING' AND claim_token=?`,
        input.dueAtMs,
        input.lastEvaluatedAtMs,
        input.sweepToken,
        input.stage,
        input.afterKey,
        input.cognitionWatermark,
        input.sourceWatermark,
        input.lastCognitionWatermark ?? null,
        input.lastSourceWatermark ?? null,
        input.claimToken,
      ).changes !== 1
    )
      throw new CognitionQualityStateCorrupt();
  }

  private insertFindings(findings: readonly CognitionQualityFinding[]): void {
    for (let offset = 0; offset < findings.length; offset += FINDING_INSERT_BATCH_SIZE) {
      const rows = findings.slice(offset, offset + FINDING_INSERT_BATCH_SIZE).map((finding) => ({
        ...finding,
        cognitionIdsJson: JSON.stringify(finding.cognitionIds),
        detailJson: canonicalJson(finding.detail),
      }));
      const changed = this.db.run(
        `INSERT INTO cg_quality_finding_versions (
           finding_key, finding_version, finding_kind, object_kind, object_id,
           cognition_ids_json, status, active_from_ms, condition_digest,
           detail_json, evaluated_at_ms
         )
         SELECT json_extract(value, '$.findingKey'), json_extract(value, '$.version'),
                json_extract(value, '$.kind'), json_extract(value, '$.objectKind'),
                json_extract(value, '$.objectId'), json_extract(value, '$.cognitionIdsJson'),
                json_extract(value, '$.status'), json_extract(value, '$.activeFromMs'),
                json_extract(value, '$.conditionDigest'), json_extract(value, '$.detailJson'),
                json_extract(value, '$.evaluatedAtMs')
         FROM json_each(?)`,
        JSON.stringify(rows),
      ).changes;
      if (changed !== rows.length) throw new CognitionQualityStateCorrupt();
      const memberships = rows.flatMap((finding) =>
        finding.cognitionIds.map((cognitionId) => ({
          findingKey: finding.findingKey,
          version: finding.version,
          cognitionId,
        })),
      );
      if (
        memberships.length > 0 &&
        this.db.run(
          `INSERT INTO cg_quality_finding_cognitions (
           finding_key, finding_version, cognition_id
         )
         SELECT value ->> '$.findingKey', CAST(value ->> '$.version' AS INTEGER),
                value ->> '$.cognitionId'
         FROM json_each(?)`,
          JSON.stringify(memberships),
        ).changes !== memberships.length
      )
        throw new CognitionQualityStateCorrupt();
      this.currentIndex.advance(findings.slice(offset, offset + FINDING_INSERT_BATCH_SIZE));
    }
  }

  private recordProjectionChanges(inserted: readonly CognitionQualityFinding[], nowMs: number): void {
    this.readModels.recordOwnerChanges(
      inserted.map((finding) => ({
        space: 'workshop' as const,
        ownerKind: 'QUALITY_FINDING',
        ownerObjectId: qualityFindingOwnerObjectId(finding),
        dueAtMs: nowMs,
        createdAtMs: nowMs,
        summaryDelta: 0,
      })),
    );
    const cognitionIds = new Set(inserted.flatMap((finding) => finding.cognitionIds));
    const cognitionIdList = [...cognitionIds];
    const alreadyPending = new Set(
      this.db
        .all<{ owner_object_id: string }>(
          `WITH selected(owner_object_id) AS MATERIALIZED (
         SELECT CAST(value AS TEXT) FROM json_each(?)
       )
       SELECT receipt.owner_object_id FROM selected
       CROSS JOIN app_projection_work_receipts AS receipt
         ON receipt.projection_kind='HIVE' AND receipt.owner_kind='COGNITION'
        AND receipt.owner_object_id=selected.owner_object_id
       WHERE receipt.status IN ('pending', 'scheduled') AND receipt.due_at_ms <= ?`,
          JSON.stringify(cognitionIdList),
          nowMs,
        )
        .map((row) => row.owner_object_id),
    );
    this.readModels.recordOwnerChanges(
      cognitionIdList
        .filter((cognitionId) => !alreadyPending.has(cognitionId))
        .sort()
        .map((cognitionId) => ({
          space: 'hive' as const,
          ownerKind: 'COGNITION',
          ownerObjectId: cognitionId,
          dueAtMs: nowMs,
          createdAtMs: nowMs,
          summaryDelta: 0,
        })),
    );
    const scheduled = new Map<string, { cognitionId: string; dueAtMs: number }>();
    for (const finding of inserted) {
      if (finding.status !== 'OPEN' || finding.activeFromMs <= nowMs) continue;
      for (const cognitionId of finding.cognitionIds) {
        scheduled.set(`${cognitionId}\0${finding.activeFromMs}`, {
          cognitionId,
          dueAtMs: finding.activeFromMs,
        });
      }
    }
    const scheduledRows = [...scheduled.values()];
    if (scheduledRows.length === 0) return;
    const existingScheduled = new Set(
      this.db
        .all<{ owner_object_id: string; due_at_ms: number }>(
          `WITH selected AS MATERIALIZED (
         SELECT value ->> '$.cognitionId' AS cognition_id,
                CAST(value ->> '$.dueAtMs' AS INTEGER) AS due_at_ms
         FROM json_each(?)
       )
       SELECT receipt.owner_object_id, receipt.due_at_ms
       FROM selected
       CROSS JOIN app_projection_work_receipts AS receipt
         ON receipt.projection_kind='HIVE' AND receipt.owner_kind='COGNITION'
        AND receipt.owner_object_id=selected.cognition_id
        AND receipt.due_at_ms=selected.due_at_ms
       WHERE receipt.status IN ('pending', 'scheduled')`,
          JSON.stringify(scheduledRows),
        )
        .map((row) => `${row.owner_object_id}\0${row.due_at_ms}`),
    );
    this.readModels.recordOwnerChanges(
      scheduledRows
        .filter((row) => !existingScheduled.has(`${row.cognitionId}\0${row.dueAtMs}`))
        .sort((left, right) => left.dueAtMs - right.dueAtMs || left.cognitionId.localeCompare(right.cognitionId))
        .map((row) => ({
          space: 'hive' as const,
          ownerKind: 'COGNITION',
          ownerObjectId: row.cognitionId,
          dueAtMs: row.dueAtMs,
          createdAtMs: nowMs,
          summaryDelta: 0,
        })),
    );
  }
}
