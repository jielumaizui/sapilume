import { createHash, randomUUID } from 'node:crypto';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import { CognitionTypeSchema } from '../../modules/cognition/cognition-domain-contract.js';
import { evidenceGapSourceCutDigest } from '../../modules/cognition/evidence-gap-digest.js';
import type {
  CognitionHeadIdentity,
  ExclusiveSourceCognition,
  ExclusiveSourceCognitionCandidatePage,
  ExclusiveSourceCognitionSnapshot,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase } from './database.js';

interface ExclusiveRow {
  cognition_id: string;
  current_revision_id: string;
  statement: string;
  cognition_type: string;
  basis_count: number;
}

interface SourceDeletionImpactRow {
  degrade_count: number;
}

interface CognitionHeadStateRow {
  watermark: number;
  active_head_count: number;
}

interface CognitionHeadRow {
  cognition_id: string;
  current_revision_id: string;
}

interface ExclusiveCandidatePageRow {
  cognition_id: string;
  current_revision_id: string;
  current_statement_utf8_bytes: number | null;
  is_exclusive: number;
}

function utf8Excerpt(statement: string): string {
  const bytes = Buffer.from(statement, 'utf8');
  if (bytes.byteLength <= 512) return statement;
  let end = 512;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export const EXCLUSIVE_SOURCE_CTE = `WITH target_revision(source_revision_id) AS MATERIALIZED (
  SELECT CAST(value AS TEXT) FROM json_each(?)
), exclusive AS (
  SELECT cognition.cognition_id, cognition.current_revision_id,
         cognition.current_statement_utf8_bytes,
         COUNT(*) AS basis_count
  FROM target_revision
  JOIN cg_revision_evidence AS target_basis
    ON target_basis.source_revision_id = target_revision.source_revision_id
   AND target_basis.link_role = 'BASIS'
  JOIN cg_cognitions AS cognition
    ON cognition.current_revision_id = target_basis.cognitive_revision_id
   AND cognition.lifecycle_state = 'ACTIVE'
  WHERE NOT EXISTS (
      SELECT 1 FROM cg_revision_evidence AS other_basis
      WHERE other_basis.cognitive_revision_id = cognition.current_revision_id
        AND other_basis.link_role = 'BASIS'
        AND other_basis.source_revision_id NOT IN (
          SELECT source_revision_id FROM target_revision
        )
    )
  GROUP BY cognition.cognition_id, cognition.current_revision_id,
           cognition.current_statement_utf8_bytes
)`;

export const EXCLUSIVE_SOURCE_CANDIDATE_PAGE_SQL = `WITH target_revision(source_revision_id) AS MATERIALIZED (
  SELECT CAST(value AS TEXT) FROM json_each(?)
), candidate AS MATERIALIZED (
  SELECT cognition.cognition_id, cognition.current_revision_id,
         cognition.current_statement_utf8_bytes
  FROM target_revision
  JOIN cg_revision_evidence AS target_basis
    ON target_basis.source_revision_id = target_revision.source_revision_id
   AND target_basis.link_role = 'BASIS'
  JOIN cg_cognitions AS cognition
    ON cognition.current_revision_id = target_basis.cognitive_revision_id
   AND cognition.lifecycle_state = 'ACTIVE'
  WHERE cognition.current_revision_id > ?
  GROUP BY cognition.current_revision_id
  ORDER BY cognition.current_revision_id
  LIMIT ?
)
SELECT candidate.cognition_id, candidate.current_revision_id,
       candidate.current_statement_utf8_bytes,
       NOT EXISTS (
         SELECT 1 FROM cg_revision_evidence AS other_basis
         WHERE other_basis.cognitive_revision_id = candidate.current_revision_id
           AND other_basis.link_role = 'BASIS'
           AND other_basis.source_revision_id NOT IN (
             SELECT source_revision_id FROM target_revision
           )
       ) AS is_exclusive
FROM candidate
ORDER BY candidate.current_revision_id`;

/** Set-based Cognition owner leaf for Source cascade preview and confirmation. */
export class CognitionSourceDeletionRepository {
  // Rebuildable process-local cache. cg_owner_state remains the sole version
  // authority, and every cache miss hashes the exact sorted owner set.
  private cachedHeadIdentity: CognitionHeadIdentity | null = null;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
  ) {}

  private cognitionHeadState(): CognitionHeadStateRow {
    const state = this.db.get<CognitionHeadStateRow>(
      `SELECT watermark, active_head_count
       FROM cg_owner_state WHERE owner_id = 1`,
    );
    if (
      state === undefined ||
      !Number.isSafeInteger(state.watermark) ||
      state.watermark < 0 ||
      !Number.isSafeInteger(state.active_head_count) ||
      state.active_head_count < 0
    )
      throw new CognitionStateCorrupt();
    return state;
  }

  cognitionHeadIdentity(): CognitionHeadIdentity {
    const state = this.cognitionHeadState();
    const cached = this.cachedHeadIdentity;
    if (cached !== null && cached.watermark === state.watermark && cached.activeHeadCount === state.active_head_count) return cached;
    const hash = createHash('sha256');
    const length = Buffer.allocUnsafe(4);
    let activeHeadCount = 0;
    // Valid heads have unique cognition IDs. A second ordering term adds a
    // temporary SQLite sort without changing their canonical digest order.
    for (const row of this.db.iterate<CognitionHeadRow>(
      `SELECT cognition_id, current_revision_id FROM cg_cognitions
       WHERE lifecycle_state = 'ACTIVE' AND current_revision_id IS NOT NULL
       ORDER BY cognition_id`,
    )) {
      if (row.cognition_id.length === 0 || row.current_revision_id.length === 0) {
        throw new CognitionStateCorrupt();
      }
      for (const value of [row.cognition_id, row.current_revision_id]) {
        length.writeUInt32BE(Buffer.byteLength(value, 'utf8'));
        hash.update(length).update(value, 'utf8');
      }
      activeHeadCount += 1;
    }
    const confirmed = this.cognitionHeadState();
    if (confirmed.watermark !== state.watermark || confirmed.active_head_count !== state.active_head_count || activeHeadCount !== state.active_head_count)
      throw new CognitionStateCorrupt();
    const identity: CognitionHeadIdentity = {
      watermark: state.watermark,
      currentHeadDigest: hash.digest('hex'),
      activeHeadCount,
    };
    this.cachedHeadIdentity = identity;
    return identity;
  }

  scanExclusiveSourceDeletionCandidates(input: {
    readonly sourceRevisionIds: readonly string[];
    readonly afterRevisionId: string | null;
    readonly limit: number;
  }): ExclusiveSourceCognitionCandidatePage {
    const watermark = this.cognitionHeadState().watermark;
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 5_000) {
      throw new CognitionStateCorrupt();
    }
    if (input.sourceRevisionIds.length === 0) {
      return {
        watermark,
        scannedCount: 0,
        exclusiveCount: 0,
        minimumReceiptItemBytes: 0,
        nextRevisionId: null,
      };
    }
    const rows = this.db.all<ExclusiveCandidatePageRow>(
      EXCLUSIVE_SOURCE_CANDIDATE_PAGE_SQL,
      JSON.stringify(input.sourceRevisionIds),
      input.afterRevisionId ?? '',
      input.limit,
    );
    let exclusiveCount = 0;
    let minimumReceiptItemBytes = 0;
    for (const row of rows) {
      if (row.cognition_id.length === 0 || row.current_revision_id.length === 0 || (row.is_exclusive !== 0 && row.is_exclusive !== 1))
        throw new CognitionStateCorrupt();
      if (row.is_exclusive === 0) continue;
      if (row.current_statement_utf8_bytes === null || !Number.isSafeInteger(row.current_statement_utf8_bytes) || row.current_statement_utf8_bytes < 1)
        throw new CognitionStateCorrupt();
      exclusiveCount += 1;
      minimumReceiptItemBytes +=
        157 +
        Buffer.byteLength(row.cognition_id, 'utf8') +
        Buffer.byteLength(row.current_revision_id, 'utf8') +
        Math.min(row.current_statement_utf8_bytes, 509);
    }
    return {
      watermark,
      scannedCount: rows.length,
      exclusiveCount,
      minimumReceiptItemBytes,
      nextRevisionId: rows.length === input.limit ? (rows.at(-1)?.current_revision_id ?? null) : null,
    };
  }

  materializeExclusiveSourceDeletionSnapshot(input: {
    readonly sourceRevisionIds: readonly string[];
    readonly expectedWatermark: number;
    readonly expectedCount: number;
  }): ExclusiveSourceCognitionSnapshot | null {
    if (
      !Number.isSafeInteger(input.expectedCount) ||
      input.expectedCount < 0 ||
      input.expectedCount > 50_000 ||
      this.cognitionHeadState().watermark !== input.expectedWatermark
    )
      return null;
    if (input.sourceRevisionIds.length === 0) {
      if (input.expectedCount !== 0) return null;
    }
    const targetRevisionIds = JSON.stringify(input.sourceRevisionIds);
    const rows = this.db.iterate<ExclusiveRow>(
      `${EXCLUSIVE_SOURCE_CTE}
       SELECT exclusive.cognition_id, exclusive.current_revision_id,
              revision.statement, revision.cognition_type, exclusive.basis_count
       FROM exclusive
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = exclusive.current_revision_id
       ORDER BY exclusive.cognition_id
       LIMIT 50001`,
      targetRevisionIds,
    );
    const items: ExclusiveSourceCognition[] = [];
    for (const row of rows) {
      const type = CognitionTypeSchema.safeParse(row.cognition_type);
      if (
        row.cognition_id.length === 0 ||
        row.current_revision_id.length === 0 ||
        row.statement.length === 0 ||
        !type.success ||
        !Number.isSafeInteger(row.basis_count) ||
        row.basis_count < 1
      )
        throw new CognitionStateCorrupt();
      items.push({
        cognitionId: row.cognition_id,
        currentRevisionId: row.current_revision_id,
        cognitionType: type.data,
        statementExcerpt: utf8Excerpt(row.statement),
        basisCount: row.basis_count,
      });
    }
    const headIdentity = this.cognitionHeadIdentity();
    if (items.length !== input.expectedCount || headIdentity.watermark !== input.expectedWatermark) {
      return null;
    }
    const impact = this.db.get<SourceDeletionImpactRow>(
      `WITH target_revision(source_revision_id) AS MATERIALIZED (
         SELECT CAST(value AS TEXT) FROM json_each(?)
       ), degraded AS (
         SELECT cognition.cognition_id
         FROM target_revision
         JOIN cg_revision_evidence AS target_basis
           ON target_basis.source_revision_id = target_revision.source_revision_id
          AND target_basis.link_role = 'BASIS'
         JOIN cg_cognitions AS cognition
           ON cognition.current_revision_id = target_basis.cognitive_revision_id
          AND cognition.lifecycle_state = 'ACTIVE'
         WHERE EXISTS (
           SELECT 1 FROM cg_revision_evidence AS other_basis
           WHERE other_basis.cognitive_revision_id = cognition.current_revision_id
             AND other_basis.link_role = 'BASIS'
             AND other_basis.source_revision_id NOT IN (
               SELECT source_revision_id FROM target_revision
             )
         )
         GROUP BY cognition.cognition_id
       )
       SELECT COUNT(*) AS degrade_count FROM degraded`,
      targetRevisionIds,
    );
    if (impact === undefined) throw new CognitionStateCorrupt();
    const keepCount = headIdentity.activeHeadCount - items.length - impact.degrade_count;
    if (keepCount < 0 || headIdentity.watermark !== input.expectedWatermark) return null;
    return {
      watermark: input.expectedWatermark,
      overflow: false,
      currentHeadDigest: headIdentity.currentHeadDigest,
      deleteCount: items.length,
      degradeCount: impact.degrade_count,
      keepCount,
      items,
    };
  }

  retractExclusiveSourceCognitions(input: {
    readonly operationId: string;
    readonly sourceId: string;
    readonly items: readonly ExclusiveSourceCognition[];
    readonly createdAtMs: number;
  }): void {
    const operation = () => {
      if (input.sourceId.length === 0) throw new CognitionStateCorrupt();
      const rows = input.items
        .map((item) => ({
          cognitionId: item.cognitionId,
          expectedRevisionId: item.currentRevisionId,
          nextRevisionId: randomUUID(),
        }))
        .sort((left, right) => (left.nextRevisionId < right.nextRevisionId ? -1 : left.nextRevisionId > right.nextRevisionId ? 1 : 0));
      // Bound SQLite JSON/sort working memory while the outer transaction
      // still commits every successor and the Source barrier atomically.
      for (let offset = 0; offset < rows.length; offset += 1_000) {
        const batch = rows.slice(offset, offset + 1_000);
        const payload = this.db.get<{ payload: Buffer }>(
          'SELECT jsonb(?) AS payload',
          JSON.stringify(batch.map(({ cognitionId, expectedRevisionId, nextRevisionId }) => [cognitionId, expectedRevisionId, nextRevisionId])),
        )?.payload;
        if (!Buffer.isBuffer(payload)) throw new CognitionStateCorrupt();
        const inserted = this.db.run(
          `INSERT INTO cg_revisions (
             cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
             applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
             expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
             lifecycle_state, created_at_ms
           )
           SELECT json_extract(item.value, '$[2]'), revision.cognition_id,
                  revision.revision_no + 1, revision.statement, revision.cognition_type,
                  revision.applicability_json, revision.allowed_influence_json,
                  revision.temporal_validity, revision.effective_from_ms, revision.expires_at_ms,
                  revision.uncertainty, revision.assertion_status, ?, 'RETRACTED', ?
           FROM jsonb_each(?) AS item
           JOIN cg_cognitions AS cognition
             ON cognition.cognition_id = json_extract(item.value, '$[0]')
            AND cognition.current_revision_id = json_extract(item.value, '$[1]')
            AND cognition.lifecycle_state = 'ACTIVE'
           JOIN cg_revisions AS revision
             ON revision.cognitive_revision_id = cognition.current_revision_id
            AND revision.lifecycle_state = 'ACTIVE'`,
          input.operationId,
          input.createdAtMs,
          payload,
        ).changes;
        if (inserted !== batch.length) throw new CognitionStateCorrupt();
        const parents = this.db.run(
          `INSERT INTO cg_revision_parents (
             cognitive_revision_id, parent_revision_id, relation, created_at_ms
           )
           SELECT json_extract(value, '$[2]'),
                  json_extract(value, '$[1]'), 'RETRACTS', ?
           FROM jsonb_each(?)`,
          input.createdAtMs,
          payload,
        ).changes;
        if (parents !== batch.length) throw new CognitionStateCorrupt();
        const evidence = this.db.run(
          `INSERT INTO cg_revision_evidence (
             cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
           )
           SELECT json_extract(item.value, '$[2]'), evidence.evidence_span_id,
                  evidence.source_revision_id, evidence.link_role, evidence.ordinal
           FROM jsonb_each(?) AS item
           JOIN cg_revision_evidence AS evidence
             ON evidence.cognitive_revision_id = json_extract(item.value, '$[1]')`,
          payload,
        ).changes;
        // Every retracted head must copy at least its BASIS row. The INSERT is
        // the canonical copy itself, so its affected-row count proves both
        // existence and completion without repeating the same 10k evidence join.
        if (evidence < batch.length) throw new CognitionStateCorrupt();
        const expectedStandardPayloads = this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count
           FROM jsonb_each(?) AS item
           JOIN cg_judgment_standard_payloads AS standard
             ON standard.cognitive_revision_id = json_extract(item.value, '$[1]')`,
          payload,
        )?.count;
        if (!Number.isSafeInteger(expectedStandardPayloads) || expectedStandardPayloads === undefined || expectedStandardPayloads < 0) {
          throw new CognitionStateCorrupt();
        }
        const admittedStandardRevisions = this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count
           FROM jsonb_each(?) AS item
           WHERE EXISTS (
             SELECT 1 FROM cg_admission_decisions AS decision
             WHERE decision.result_revision_id = json_extract(item.value, '$[1]')
               AND decision.reason_code = 'DIRECT_USER_NORM'
           )`,
          payload,
        )?.count;
        if (admittedStandardRevisions !== expectedStandardPayloads) throw new CognitionStateCorrupt();
        const copiedStandardPayloads = this.db.run(
          `INSERT INTO cg_judgment_standard_payloads (
             cognitive_revision_id, semantic_form, command_id, payload_version,
             payload_json, canonical_digest, norm_source_revision_id,
             norm_evidence_span_id, material_applicability_covered, created_at_ms
           )
           SELECT json_extract(item.value, '$[2]'), standard.semantic_form,
                  NULL, standard.payload_version, standard.payload_json,
                  standard.canonical_digest, standard.norm_source_revision_id,
                  standard.norm_evidence_span_id, standard.material_applicability_covered, ?
           FROM jsonb_each(?) AS item
           JOIN cg_judgment_standard_payloads AS standard
             ON standard.cognitive_revision_id = json_extract(item.value, '$[1]')`,
          input.createdAtMs,
          payload,
        ).changes;
        if (copiedStandardPayloads !== expectedStandardPayloads) throw new CognitionStateCorrupt();
        const changed = this.db.run(
          `UPDATE cg_cognitions AS cognition
           SET current_revision_id = json_extract(item.value, '$[2]'),
               lifecycle_state = 'WITHDRAWN'
           FROM jsonb_each(?) AS item
           WHERE cognition.cognition_id = json_extract(item.value, '$[0]')
             AND cognition.current_revision_id = json_extract(item.value, '$[1]')`,
          payload,
        ).changes;
        if (changed !== batch.length) throw new CognitionStateCorrupt();
      }
      if (
        this.db.run(
          `UPDATE cg_owner_state SET active_head_count = active_head_count - ?
         WHERE owner_id = 1 AND active_head_count >= ?`,
          rows.length,
          rows.length,
        ).changes !== 1
      )
        throw new CognitionStateCorrupt();
      const invalidatedGapCut = evidenceGapSourceCutDigest([]);
      this.db.run(
        `UPDATE cg_evidence_gaps
         SET state = 'INVALIDATED', source_cut_digest = ?, generation = generation + 1,
             updated_at_ms = ?
         WHERE state <> 'INVALIDATED' AND judgment_revision_id IN (
           SELECT DISTINCT evidence.cognitive_revision_id
           FROM cg_revision_evidence AS evidence
           JOIN se_source_revisions AS source_revision
             ON source_revision.source_revision_id = evidence.source_revision_id
           WHERE source_revision.source_id = ?
         )`,
        invalidatedGapCut,
        input.createdAtMs,
        input.sourceId,
      );
      this.db.run(
        `UPDATE cg_relation_candidates
         SET state = 'REJECTED', decision_reason_code = 'SOURCE_EVIDENCE_DELETED',
             updated_at_ms = ?
         WHERE state = 'PROPOSED' AND from_proposal_id IN (
           SELECT proposal.proposal_id
           FROM cg_proposals AS proposal
           JOIN cg_judgment_standard_proposal_payloads AS standard
             ON standard.proposal_id = proposal.proposal_id
           JOIN cg_interpretations AS interpretation
             ON interpretation.interpretation_id = proposal.interpretation_id
           JOIN json_each(interpretation.target_span_refs_json) AS target_ref
           JOIN se_evidence_spans AS span
             ON span.evidence_span_id = CAST(target_ref.value AS TEXT)
           JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
           JOIN se_source_revisions AS source_revision
             ON source_revision.source_revision_id = evidence.source_revision_id
           WHERE source_revision.source_id = ?
         )`,
        input.createdAtMs,
        input.sourceId,
      );
      const previousRevisionIds = this.db.get<{ payload: Buffer }>(
        'SELECT jsonb(?) AS payload',
        JSON.stringify(rows.map((row) => row.expectedRevisionId)),
      )?.payload;
      if (!Buffer.isBuffer(previousRevisionIds)) throw new CognitionStateCorrupt();
      const historicalRelations = this.db.run(
        `UPDATE cg_relations SET lifecycle_state = 'HISTORICAL'
         WHERE lifecycle_state = 'ACTIVE'
           AND (from_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
             OR to_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))`,
        previousRevisionIds,
        previousRevisionIds,
      ).changes;
      if (historicalRelations > 0) {
        this.db.run(
          `UPDATE cg_relation_candidates SET state = 'HISTORICAL', updated_at_ms = ?
           WHERE state = 'ACCEPTED' AND accepted_relation_id IN (
             SELECT relation_id FROM cg_relations
             WHERE lifecycle_state = 'HISTORICAL'
               AND (from_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
                 OR to_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
           )`,
          input.createdAtMs,
          previousRevisionIds,
          previousRevisionIds,
        );
      }
      this.advanceOwnerWatermark();
      this.readModels.recordOwnerChange({
        space: 'hive',
        ownerKind: 'COGNITION_OPERATION',
        ownerObjectId: input.operationId,
        dueAtMs: input.createdAtMs,
        createdAtMs: input.createdAtMs,
        summaryDelta: 0,
      });
      this.readModels.recordOwnerChange({
        space: 'garden',
        ownerKind: 'COGNITION_OPERATION',
        ownerObjectId: input.operationId,
        dueAtMs: input.createdAtMs,
        createdAtMs: input.createdAtMs,
        summaryDelta: 0,
      });
    };
    if (this.db.inTransaction) operation();
    else this.db.transaction(operation);
  }

  private advanceOwnerWatermark(): void {
    if (
      this.db.run(
        `UPDATE cg_owner_state
       SET watermark = watermark + 1, context_watermark = context_watermark + 1
       WHERE owner_id = 1`,
      ).changes !== 1
    )
      throw new CognitionStateCorrupt();
  }
}
