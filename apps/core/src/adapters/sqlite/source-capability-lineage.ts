import type { SqliteDatabase } from './database.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';

type SourceReadDatabase = Pick<SqliteDatabase, 'get' | 'all'>;
export interface SourceExactRef {
  readonly sourceId?: string;
  readonly sourceRevisionId: string;
  readonly evidenceSpanId: string;
}

export function sourceExactRefAvailable(db: SourceReadDatabase, ref: SourceExactRef, userId?: string, nowMs = Date.now()): boolean {
  const source = db.get<{ source_id: string; source_kind: string }>(
    `SELECT source.source_id, source.source_kind FROM se_evidence_spans AS span
    JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
    JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
    JOIN se_sources AS source ON source.source_id = revision.source_id
    JOIN se_content_objects AS content ON content.content_id = revision.content_id
    WHERE span.evidence_span_id = ? AND revision.source_revision_id = ?
      AND (? IS NULL OR source.source_id = ?) AND (? IS NULL OR source.user_id = ?)
      AND source.lifecycle_state = 'ACTIVE' AND content.payload IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM dl_deletion_tombstones WHERE lower(target_type) = 'source' AND target_key = source.source_id)
      AND NOT EXISTS (SELECT 1 FROM se_web_source_receipts WHERE source_id = source.source_id AND expires_at_ms <= ?)
      AND NOT EXISTS (SELECT 1 FROM se_portable_web_sources WHERE source_id = source.source_id AND expires_at_ms <= ?)`,
    ref.evidenceSpanId,
    ref.sourceRevisionId,
    ref.sourceId ?? null,
    ref.sourceId ?? null,
    userId ?? null,
    userId ?? null,
    nowMs,
    nowMs,
  );
  return source !== undefined && (source.source_kind !== 'CAPABILITY_OUTPUT' || capabilityOutputAvailable(db, source.source_id, nowMs));
}

export function capabilityOutputInputRefs(
  db: SourceReadDatabase,
  sourceId: string,
): readonly { sourceId: string; sourceRevisionId: string; evidenceSpanId: string }[] {
  const row = db.get<{ input_refs_json: string }>(
    `SELECT input_refs_json FROM se_capability_output_receipts WHERE source_id = ? UNION ALL SELECT input_refs_json FROM
     se_portable_capability_outputs WHERE source_id = ?`,
    sourceId,
    sourceId,
  );
  return row === undefined ? [] : (JSON.parse(row.input_refs_json) as readonly Required<SourceExactRef>[]);
}

export function capabilityOutputAvailable(db: SourceReadDatabase, sourceId: string, nowMs = Date.now()): boolean {
  const receipt = db.get<{ input_refs_json: string }>(
    `SELECT input_refs_json FROM se_capability_output_receipts WHERE source_id = ? UNION ALL SELECT input_refs_json FROM
     se_portable_capability_outputs WHERE source_id = ?`,
    sourceId,
    sourceId,
  );
  if (receipt === undefined) return false;
  const unavailable = db.get(
    `SELECT 1 FROM json_each(?) AS input
      LEFT JOIN se_sources AS source ON source.source_id = json_extract(input.value, '$.sourceId')
      LEFT JOIN se_source_revisions AS revision ON revision.source_revision_id = json_extract(input.value, '$.sourceRevisionId') AND
      revision.source_id = source.source_id
      LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id
      LEFT JOIN se_web_source_receipts AS web ON web.source_revision_id = revision.source_revision_id
      LEFT JOIN se_portable_web_sources AS portable_web ON portable_web.source_id = source.source_id
      WHERE COALESCE(web.expires_at_ms, portable_web.expires_at_ms, ?) <= ? OR source.source_id IS NULL OR source.lifecycle_state <> 'ACTIVE' OR
      content.payload IS NULL OR EXISTS (
        SELECT 1 FROM dl_deletion_tombstones WHERE lower(target_type) = 'source' AND target_key = source.source_id
      ) OR NOT EXISTS (
        SELECT 1 FROM se_evidence_spans AS span JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
        WHERE span.evidence_span_id = json_extract(input.value, '$.evidenceSpanId') AND evidence.source_revision_id = revision.source_revision_id
      ) LIMIT 1`,
    receipt.input_refs_json,
    Number.MAX_SAFE_INTEGER,
    nowMs,
  );
  return unavailable === undefined;
}

export function capabilityOutputsDependingOn(
  db: SourceReadDatabase,
  sourceId: string,
  limit: number,
): readonly { sourceId: string; sourceGeneration: number }[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new SourceEvidenceStateCorrupt();
  return db.all<{ sourceId: string; sourceGeneration: number }>(
    `SELECT source.source_id AS sourceId, source.source_generation AS sourceGeneration
      FROM (SELECT source_id, input_refs_json FROM se_capability_output_receipts
        UNION ALL SELECT source_id, input_refs_json FROM se_portable_capability_outputs) AS output
      JOIN se_sources AS source ON source.source_id = output.source_id
      WHERE source.lifecycle_state <> 'CONTENT_REMOVED' AND EXISTS (
        SELECT 1 FROM json_each(output.input_refs_json) AS input WHERE json_extract(input.value, '$.sourceId') = ?
      ) ORDER BY source.source_id LIMIT ?`,
    sourceId,
    limit,
  );
}
