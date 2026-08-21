import { DataLifecycleStateCorrupt, type ExportPreview } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { SqliteDatabase } from './database.js';

interface ExportPreviewRow {
  preview_id: string;
  request_id: string;
  user_id: string;
  include_evidence: number;
  cut_digest: string;
  cognition_count: number;
  evidence_span_count: number;
  estimated_bytes: number;
  status: string;
  created_at_ms: number;
  expires_at_ms: number;
  confirmed_at_ms: number | null;
  export_operation_id: string | null;
}

const EXPORT_PREVIEW_SELECT = `SELECT preview_id, request_id, user_id, include_evidence,
       cut_digest, cognition_count, evidence_span_count, estimated_bytes,
       status, created_at_ms, expires_at_ms, confirmed_at_ms, export_operation_id
  FROM dl_export_previews`;

/** SQLite leaf for the DataLifecycle-owned dl_export_previews table (P2-01E). */
export class SqliteDataLifecycleExportRepository {
  constructor(private readonly db: SqliteDatabase) {}

  insertExportPreview(preview: ExportPreview): void {
    if (
      this.db.run(
        `INSERT INTO dl_export_previews (
         preview_id, request_id, user_id, include_evidence, cut_digest,
         cognition_count, evidence_span_count, estimated_bytes,
         status, created_at_ms, expires_at_ms, confirmed_at_ms, export_operation_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        preview.previewId,
        preview.requestId,
        preview.userId,
        preview.includeEvidence ? 1 : 0,
        preview.cutDigest,
        preview.cognitionCount,
        preview.evidenceSpanCount,
        preview.estimatedBytes,
        preview.status,
        preview.createdAtMs,
        preview.expiresAtMs,
        preview.confirmedAtMs,
        preview.exportOperationId,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
  }

  findExportPreview(previewId: string): ExportPreview | null {
    const row = this.db.get<ExportPreviewRow>(`${EXPORT_PREVIEW_SELECT} WHERE preview_id = ?`, previewId);
    return row === undefined ? null : toExportPreview(row);
  }

  findExportPreviewByRequest(userId: string, requestId: string): ExportPreview | null {
    const row = this.db.get<ExportPreviewRow>(`${EXPORT_PREVIEW_SELECT} WHERE user_id = ? AND request_id = ?`, userId, requestId);
    return row === undefined ? null : toExportPreview(row);
  }

  confirmExportPreview(previewId: string, operationId: string, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE dl_export_previews
       SET status = 'CONFIRMED', confirmed_at_ms = ?, export_operation_id = ?
       WHERE preview_id = ? AND status = 'ACTIVE' AND expires_at_ms > ?`,
        nowMs,
        operationId,
        previewId,
        nowMs,
      ).changes === 1
    );
  }

  maintainExportPreviews(nowMs: number, deleteBeforeMs: number, limit: number): number {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new DataLifecycleStateCorrupt();
    return this.db.transaction(() => {
      this.db.run(
        `UPDATE dl_export_previews SET status = 'EXPIRED'
         WHERE preview_id IN (
           SELECT preview_id FROM dl_export_previews
           WHERE status = 'ACTIVE' AND expires_at_ms <= ?
           ORDER BY expires_at_ms, preview_id LIMIT ?
         )`,
        nowMs,
        limit,
      );
      // CONFIRMED previews are consumed receipts; they age out on the same
      // retention clock as expired ones instead of accumulating forever.
      return this.db.run(
        `DELETE FROM dl_export_previews WHERE preview_id IN (
           SELECT preview_id FROM dl_export_previews
           WHERE (status = 'EXPIRED' AND expires_at_ms <= ?)
              OR (status = 'CONFIRMED' AND confirmed_at_ms <= ?)
           ORDER BY expires_at_ms, preview_id LIMIT ?
         )`,
        deleteBeforeMs,
        deleteBeforeMs,
        limit,
      ).changes;
    });
  }
}

function toExportPreview(row: ExportPreviewRow): ExportPreview {
  if (
    !['ACTIVE', 'CONFIRMED', 'EXPIRED'].includes(row.status) ||
    (row.include_evidence !== 0 && row.include_evidence !== 1) ||
    !/^[a-f0-9]{64}$/.test(row.cut_digest) ||
    (row.status === 'CONFIRMED') !== (row.confirmed_at_ms !== null && row.export_operation_id !== null)
  )
    throw new DataLifecycleStateCorrupt();
  return {
    previewId: row.preview_id,
    requestId: row.request_id,
    userId: row.user_id,
    includeEvidence: row.include_evidence === 1,
    cutDigest: row.cut_digest,
    cognitionCount: row.cognition_count,
    evidenceSpanCount: row.evidence_span_count,
    estimatedBytes: row.estimated_bytes,
    status: row.status as ExportPreview['status'],
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    confirmedAtMs: row.confirmed_at_ms,
    exportOperationId: row.export_operation_id,
  };
}
