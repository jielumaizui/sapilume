import type { CognitionQualityFinding } from '../../modules/cognition/cognition-quality-contract.js';
import { CognitionQualityStateCorrupt } from './cognition-quality-store-model.js';
import type { SqliteDatabase } from './database.js';

/** Mutable current pointers derived atomically from immutable quality versions. */
export class SqliteCognitionQualityCurrentIndex {
  constructor(private readonly db: SqliteDatabase) {}

  advance(findings: readonly CognitionQualityFinding[]): void {
    if (findings.length === 0) return;
    const findingRows = findings.map((finding) => ({
      findingKey: finding.findingKey,
      version: finding.version,
      kind: finding.kind,
      status: finding.status,
      activeFromMs: finding.activeFromMs,
      cognitionIds: finding.cognitionIds,
    }));
    const findingPayload = JSON.stringify(findingRows);
    const priorCognitionIds = this.db
      .all<{ cognition_id: string }>(
        `SELECT DISTINCT cognition_id FROM cg_quality_current_finding_cognitions
       WHERE finding_key IN (
         SELECT value ->> '$.findingKey' FROM json_each(?)
       )`,
        findingPayload,
      )
      .map((row) => row.cognition_id);

    if (
      this.db.run(
        `INSERT INTO cg_quality_finding_heads (finding_key, finding_version)
       SELECT value ->> '$.findingKey', CAST(value ->> '$.version' AS INTEGER)
       FROM json_each(?) WHERE 1
       ON CONFLICT(finding_key) DO UPDATE SET finding_version=excluded.finding_version`,
        findingPayload,
      ).changes !== findings.length
    )
      throw new CognitionQualityStateCorrupt();
    this.db.run(
      `DELETE FROM cg_quality_current_finding_cognitions
       WHERE finding_key IN (
         SELECT value ->> '$.findingKey' FROM json_each(?)
       )`,
      findingPayload,
    );

    const memberships = findingRows.flatMap((finding) => finding.cognitionIds.map((cognitionId) => ({ ...finding, cognitionId, cognitionIds: undefined })));
    if (
      memberships.length > 0 &&
      this.db.run(
        `INSERT INTO cg_quality_current_finding_cognitions (
         cognition_id, finding_key, finding_version, finding_kind, status, active_from_ms
       )
       SELECT value ->> '$.cognitionId', value ->> '$.findingKey',
              CAST(value ->> '$.version' AS INTEGER), value ->> '$.kind',
              value ->> '$.status', CAST(value ->> '$.activeFromMs' AS INTEGER)
       FROM json_each(?)`,
        JSON.stringify(memberships),
      ).changes !== memberships.length
    )
      throw new CognitionQualityStateCorrupt();

    const cognitionIds = [...new Set([...priorCognitionIds, ...memberships.map((row) => row.cognitionId)])];
    if (cognitionIds.length === 0) return;
    const cognitionPayload = JSON.stringify(cognitionIds);
    this.db.run(
      `DELETE FROM cg_quality_cognition_summary
       WHERE cognition_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      cognitionPayload,
    );
    this.db.run(
      `INSERT INTO cg_quality_cognition_summary (
         cognition_id, open_finding_count, first_active_from_ms, first_temporal_review_at_ms
       )
       SELECT membership.cognition_id, COUNT(*), MIN(membership.active_from_ms),
              MIN(CASE WHEN membership.finding_kind='TEMPORAL_REVIEW'
                       THEN membership.active_from_ms END)
       FROM json_each(?) AS selected
       JOIN cg_quality_current_finding_cognitions AS membership
         ON membership.cognition_id=CAST(selected.value AS TEXT)
        AND membership.status='OPEN'
       GROUP BY membership.cognition_id`,
      cognitionPayload,
    );
  }
}
