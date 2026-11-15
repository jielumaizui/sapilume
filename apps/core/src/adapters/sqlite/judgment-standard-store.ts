import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  canonicalJudgmentStandardPayloadV1,
  JUDGMENT_STANDARD_SEMANTIC_FORM,
  type JudgmentStandardPayloadV1,
} from '../../modules/cognition/judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from '../../modules/cognition/judgment-standard-digest.js';
import { temporalValidityFromRow } from './cognition-temporal-columns.js';
import type { SqliteDatabase } from './database.js';

interface JudgmentStandardRow {
  cognition_id: string;
  cognitive_revision_id: string;
  revision_no: number;
  statement: string;
  temporal_validity: string;
  effective_from_ms: number | null;
  expires_at_ms: number | null;
  lifecycle_state: string;
  current_revision_id: string;
  command_id: string;
  payload_json: string;
  canonical_digest: string;
  norm_source_revision_id: string;
  norm_evidence_span_id: string;
  material_applicability_covered: number;
  created_at_ms: number;
  command_fingerprint: string | null;
}

export interface StoredJudgmentStandard {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly revisionNo: number;
  readonly normativeText: string;
  readonly temporalValidity: import('../../modules/cognition/cognition-domain-contract.js').TemporalValidity;
  readonly payload: JudgmentStandardPayloadV1;
  readonly payloadDigest: string;
  readonly sourceRevisionId: string;
  readonly evidenceSpanId: string;
  readonly materialApplicabilityCovered: boolean;
  readonly isCurrentRevision: boolean;
  readonly commandId: string;
  readonly commandFingerprint: string;
  readonly createdAtMs: number;
}

export interface CurrentJudgmentRelation {
  readonly relationId: string;
  readonly kind: 'SUPPORT' | 'CHALLENGE';
  readonly targetRevisionId: string;
  readonly otherCognitionId: string;
  readonly otherRevisionId: string;
}

const SELECT_STANDARD = `SELECT revision.cognition_id, revision.cognitive_revision_id,
       revision.revision_no, revision.statement, revision.temporal_validity,
       revision.effective_from_ms, revision.expires_at_ms, revision.lifecycle_state,
       cognition.current_revision_id, payload.command_id, payload.payload_json,
       payload.canonical_digest, payload.norm_source_revision_id,
       payload.norm_evidence_span_id, payload.material_applicability_covered,
       payload.created_at_ms, receipt.command_fingerprint
  FROM cg_judgment_standard_payloads AS payload
  JOIN cg_revisions AS revision
    ON revision.cognitive_revision_id = payload.cognitive_revision_id
  JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id
  JOIN se_user_command_receipts AS receipt ON receipt.command_id = payload.command_id`;

/** SQLite adapter for Cognition-owned JudgmentStandard companion facts. */
export class SqliteJudgmentStandardStore {
  constructor(private readonly db: SqliteDatabase) {}

  restoreEpoch(): number {
    const value = this.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
    if (!Number.isSafeInteger(value) || value === undefined || value < 0) throw new CognitionStateCorrupt();
    return value;
  }

  findByCommandId(commandId: string): StoredJudgmentStandard | null {
    const row = this.db.get<JudgmentStandardRow>(`${SELECT_STANDARD} WHERE payload.command_id = ?`, commandId);
    if (
      row === undefined &&
      this.db.get(
        `SELECT 1 FROM se_user_command_receipts
         WHERE command_id = ? AND typed_kind = 'JUDGMENT_STANDARD_COMMAND_V1'`,
        commandId,
      ) !== undefined
    ) {
      throw new CognitionStateCorrupt();
    }
    return row === undefined ? null : this.decode(row);
  }

  findByOperationId(operationId: string): StoredJudgmentStandard | null {
    const row = this.db.get<JudgmentStandardRow>(`${SELECT_STANDARD} WHERE revision.created_by_operation_id = ?`, operationId);
    if (row === undefined) this.assertNoMissingOperationPayload(operationId);
    return row === undefined ? null : this.decode(row);
  }

  findCurrent(cognitionId: string): StoredJudgmentStandard | null {
    const row = this.db.get<JudgmentStandardRow>(
      `${SELECT_STANDARD}
       WHERE cognition.cognition_id = ?
         AND payload.cognitive_revision_id = cognition.current_revision_id
         AND cognition.lifecycle_state = 'ACTIVE'`,
      cognitionId,
    );
    if (row === undefined) {
      const current = this.db.get<{ revision_id: string }>(
        `SELECT current_revision_id AS revision_id FROM cg_cognitions
         WHERE cognition_id = ? AND lifecycle_state = 'ACTIVE'`,
        cognitionId,
      );
      if (current !== undefined) this.assertNoMissingRevisionPayload(current.revision_id);
    }
    return row === undefined ? null : this.decode(row);
  }

  findRevision(revisionId: string): StoredJudgmentStandard | null {
    const row = this.db.get<JudgmentStandardRow>(
      `${SELECT_STANDARD} WHERE revision.cognitive_revision_id = ? AND revision.lifecycle_state = 'ACTIVE' AND cognition.lifecycle_state = 'ACTIVE'`,
      revisionId,
    );
    return row === undefined ? null : this.decode(row);
  }

  findQuotedRevisions(text: string): readonly StoredJudgmentStandard[] {
    return this.db
      .all<JudgmentStandardRow>(
        `${SELECT_STANDARD}
         WHERE revision.lifecycle_state = 'ACTIVE'
           AND cognition.lifecycle_state = 'ACTIVE'
           AND instr(lower(?), lower(revision.statement)) > 0
         ORDER BY revision.created_at_ms DESC, revision.cognitive_revision_id DESC LIMIT 3`,
        text,
      )
      .map((row) => this.decode(row));
  }

  isStructuredRevision(revisionId: string): boolean {
    return this.db.get('SELECT 1 FROM cg_judgment_standard_payloads WHERE cognitive_revision_id = ?', revisionId) !== undefined;
  }

  currentEvidenceRelations(revisionId: string): readonly CurrentJudgmentRelation[] {
    return this.db
      .all<{
        relation_id: string;
        relation_type: 'SUPPORTS' | 'CONTRADICTS';
        cognition_id: string;
        cognitive_revision_id: string;
      }>(
        `SELECT relation.relation_id, relation.relation_type,
              other.cognition_id, other.cognitive_revision_id
       FROM cg_relations AS relation
       JOIN cg_revisions AS other ON other.cognitive_revision_id = CASE
         WHEN relation.from_revision_id = ? THEN relation.to_revision_id ELSE relation.from_revision_id END
       JOIN cg_cognitions AS cognition ON cognition.cognition_id = other.cognition_id
       WHERE relation.lifecycle_state = 'ACTIVE'
         AND relation.relation_type IN ('SUPPORTS', 'CONTRADICTS')
         AND (relation.from_revision_id = ? OR relation.to_revision_id = ?)
         AND other.lifecycle_state = 'ACTIVE'
         AND cognition.lifecycle_state = 'ACTIVE'
         AND cognition.current_revision_id = other.cognitive_revision_id
       ORDER BY CASE relation.relation_type WHEN 'CONTRADICTS' THEN 0 ELSE 1 END,
                relation.relation_id LIMIT 12`,
        revisionId,
        revisionId,
        revisionId,
      )
      .map((row) => ({
        relationId: row.relation_id,
        kind: row.relation_type === 'CONTRADICTS' ? 'CHALLENGE' : 'SUPPORT',
        targetRevisionId: revisionId,
        otherCognitionId: row.cognition_id,
        otherRevisionId: row.cognitive_revision_id,
      }));
  }

  insertPayload(input: {
    readonly revisionId: string;
    readonly commandId: string;
    readonly payload: JudgmentStandardPayloadV1;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
    readonly materialApplicabilityCovered: boolean;
    readonly createdAtMs: number;
  }): void {
    const payload = canonicalJudgmentStandardPayloadV1(input.payload);
    const result = this.db.run(
      `INSERT INTO cg_judgment_standard_payloads (
         cognitive_revision_id, semantic_form, command_id, payload_version,
         payload_json, canonical_digest, norm_source_revision_id,
         norm_evidence_span_id, material_applicability_covered, created_at_ms
       ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      input.revisionId,
      JUDGMENT_STANDARD_SEMANTIC_FORM,
      input.commandId,
      JSON.stringify(payload),
      judgmentStandardPayloadDigest(payload),
      input.sourceRevisionId,
      input.evidenceSpanId,
      input.materialApplicabilityCovered ? 1 : 0,
      input.createdAtMs,
    );
    if (result.changes !== 1) throw new CognitionStateCorrupt();
  }

  hasActiveChallenge(revisionId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM cg_relations
         WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'CONTRADICTS'
           AND (from_revision_id = ? OR to_revision_id = ?)
         LIMIT 1`,
        revisionId,
        revisionId,
      ) !== undefined
    );
  }

  counterexampleSignals(revisionId: string): readonly { signalId: string; evidenceSpanId: string; totalCount: number }[] {
    return this.db
      .all<{ signal_id: string; user_evidence_span_id: string; total_count: number }>(
        `SELECT signal.signal_id, signal.user_evidence_span_id, count(*) OVER () AS total_count
         FROM cg_judgment_signals AS signal
         JOIN cg_user_reference_facts AS reference ON reference.reference_id = signal.reference_id
         JOIN se_evidence_spans AS span ON span.evidence_span_id = signal.user_evidence_span_id
         JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
         JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
         JOIN se_sources AS source ON source.source_id = revision.source_id
         JOIN se_content_objects AS content ON content.content_id = revision.content_id
         WHERE signal.target_revision_id = ? AND signal.kind = 'PROVIDES_COUNTEREXAMPLE'
           AND ${currentJudgmentReference('reference')}
           AND evidence.role = 'USER' AND source.lifecycle_state = 'ACTIVE' AND content.payload IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM dl_deletion_tombstones AS tombstone
             WHERE tombstone.target_type = 'source' AND tombstone.target_key = source.source_id
           )
         ORDER BY ${judgmentFeedbackOrder('reference')} DESC, signal.signal_id DESC LIMIT 5`,
        revisionId,
      )
      .map((row) => ({ signalId: row.signal_id, evidenceSpanId: row.user_evidence_span_id, totalCount: row.total_count }));
  }

  completeOperation(operationId: string, revisionId: string, nowMs: number): void {
    const result = this.db.run(
      `UPDATE cg_operations
       SET state = 'completed', result_revision_id = ?, updated_at_ms = ?,
           terminal_at_ms = ?, finished_at_ms = ?
       WHERE operation_id = ? AND state = 'applying' AND terminal_at_ms IS NULL`,
      revisionId,
      nowMs,
      nowMs,
      nowMs,
      operationId,
    );
    if (result.changes !== 1) throw new CognitionStateCorrupt();
  }

  private assertNoMissingOperationPayload(operationId: string): void {
    if (
      this.db.get(
        `SELECT 1 FROM cg_admission_decisions
         WHERE operation_id = ? AND reason_code = 'DIRECT_USER_NORM'
           AND result_revision_id IS NOT NULL`,
        operationId,
      ) !== undefined
    ) {
      throw new CognitionStateCorrupt();
    }
  }

  private assertNoMissingRevisionPayload(revisionId: string): void {
    if (
      this.db.get(
        `SELECT 1 FROM cg_admission_decisions
         WHERE result_revision_id = ? AND reason_code = 'DIRECT_USER_NORM'`,
        revisionId,
      ) !== undefined
    ) {
      throw new CognitionStateCorrupt();
    }
  }

  private decode(row: JudgmentStandardRow): StoredJudgmentStandard {
    if (
      row.lifecycle_state !== 'ACTIVE' ||
      !Number.isSafeInteger(row.revision_no) ||
      row.revision_no < 1 ||
      ![0, 1].includes(row.material_applicability_covered) ||
      row.command_fingerprint === null
    ) {
      throw new CognitionStateCorrupt();
    }
    let payload: JudgmentStandardPayloadV1;
    try {
      payload = canonicalJudgmentStandardPayloadV1(JSON.parse(row.payload_json));
    } catch {
      throw new CognitionStateCorrupt();
    }
    if (judgmentStandardPayloadDigest(payload) !== row.canonical_digest) throw new CognitionStateCorrupt();
    return {
      cognitionId: row.cognition_id,
      revisionId: row.cognitive_revision_id,
      revisionNo: row.revision_no,
      normativeText: row.statement,
      temporalValidity: temporalValidityFromRow(row.temporal_validity, row.effective_from_ms, row.expires_at_ms),
      payload,
      payloadDigest: row.canonical_digest,
      sourceRevisionId: row.norm_source_revision_id,
      evidenceSpanId: row.norm_evidence_span_id,
      materialApplicabilityCovered: row.material_applicability_covered === 1,
      isCurrentRevision: row.current_revision_id === row.cognitive_revision_id,
      commandId: row.command_id,
      commandFingerprint: row.command_fingerprint,
      createdAtMs: row.created_at_ms,
    };
  }
}

import { currentJudgmentReference, judgmentFeedbackOrder } from './judgment-feedback-sql.js';
