import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { CognitionMultiHeadMergeInsert } from '../../modules/cognition/cognition-persistence-contract.js';
import type { SqliteDatabase } from './database.js';
import { temporalColumns } from './cognition-temporal-columns.js';

export interface CommittedMergeParent {
  readonly cognitionId: string;
  readonly revisionId: string;
}

/** SQLite-local half of the existing Cognition repository's atomic merge write. */
export class CognitionSemanticMergeStore {
  constructor(private readonly db: SqliteDatabase) {}

  commit(record: CognitionMultiHeadMergeInsert): readonly CommittedMergeParent[] {
    const parents = [...record.parents];
    if (
      parents.length < 2 ||
      parents.length > 8 ||
      new Set(parents.map((parent) => parent.cognitionId)).size !== parents.length ||
      new Set(parents.map((parent) => parent.revisionId)).size !== parents.length ||
      parents[0]?.cognitionId !== record.cognitionId
    )
      throw new CognitionStateCorrupt();
    const parentJson = JSON.stringify(parents);
    const current = this.db.all<{ cognition_id: string; current_revision_id: string }>(
      `SELECT cognition.cognition_id, cognition.current_revision_id
       FROM cg_cognitions AS cognition
       JOIN json_each(?) AS expected
         ON cognition.cognition_id = json_extract(expected.value, '$.cognitionId')
        AND cognition.current_revision_id = json_extract(expected.value, '$.revisionId')
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = cognition.current_revision_id
        AND revision.cognition_id = cognition.cognition_id
        AND revision.lifecycle_state = 'ACTIVE'
       WHERE cognition.lifecycle_state = 'ACTIVE'
       ORDER BY expected.key`,
      parentJson,
    );
    if (
      current.length !== parents.length ||
      current.some((row, index) => row.cognition_id !== parents[index]?.cognitionId || row.current_revision_id !== parents[index]?.revisionId)
    )
      throw new CognitionStateCorrupt();

    const temporal = temporalColumns(record.temporalValidity);
    requireOne(
      this.db.run(
        `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
          applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
          expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
          lifecycle_state, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        record.revisionId,
        record.cognitionId,
        record.revisionNo,
        record.statement,
        record.type,
        JSON.stringify(record.applicability),
        JSON.stringify(record.allowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
        record.assertion,
        record.createdByOperationId,
        record.createdAtMs,
      ),
    );
    if (
      this.db.run(
        `INSERT INTO cg_revision_parents
         (cognitive_revision_id, parent_revision_id, relation, created_at_ms)
       SELECT ?, json_extract(value, '$.revisionId'), 'MERGES', ? FROM json_each(?)`,
        record.revisionId,
        record.createdAtMs,
        parentJson,
      ).changes !== parents.length
    )
      throw new CognitionStateCorrupt();
    for (const ref of record.basisSpanRefs) {
      requireOne(
        this.db.run(
          `INSERT INTO cg_revision_evidence
           (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
         VALUES (?, ?, ?, 'BASIS', ?)`,
          record.revisionId,
          ref.evidenceSpanId,
          ref.sourceRevisionId,
          ref.ordinal,
        ),
      );
    }
    requireOne(
      this.db.run(
        `UPDATE cg_cognitions
       SET current_revision_id = ?, current_statement_utf8_bytes = length(CAST(? AS BLOB))
       WHERE cognition_id = ? AND current_revision_id = ? AND lifecycle_state = 'ACTIVE'`,
        record.revisionId,
        record.statement,
        record.cognitionId,
        parents[0]!.revisionId,
      ),
    );
    const withdrawn = this.db.run(
      `UPDATE cg_cognitions AS cognition SET lifecycle_state = 'WITHDRAWN'
       WHERE EXISTS (
         SELECT 1 FROM json_each(?) AS expected
         WHERE json_extract(expected.value, '$.cognitionId') = cognition.cognition_id
           AND json_extract(expected.value, '$.revisionId') = cognition.current_revision_id
       ) AND cognition.lifecycle_state = 'ACTIVE'`,
      JSON.stringify(parents.slice(1)),
    ).changes;
    if (withdrawn !== parents.length - 1) throw new CognitionStateCorrupt();
    return parents;
  }
}

function requireOne(result: { readonly changes: number }): void {
  if (result.changes !== 1) throw new CognitionStateCorrupt();
}
