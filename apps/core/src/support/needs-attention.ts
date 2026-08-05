import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { NeedsAttentionCode } from '../gateway/local-agent-gateway/agent-connection-contract.js';

export interface NeedsAttentionIssue {
  readonly issueId: string;
  readonly code: string;
  readonly objectKey: string;
  readonly detail: string;
  readonly updatedAtMs: number;
}

/**
 * Needs Attention (support layer): persistent user-actionable issues derived
 * from authoritative state changes (e.g. projected GapMarkers). It is a
 * navigation view, never a second truth: issues are reopened when the
 * underlying state changes again.
 */
export class NeedsAttention {
  constructor(private readonly db: SqliteDatabase) {}

  /** Opens (or reopens with new detail) an issue for (code, objectKey). */
  open(code: NeedsAttentionCode, objectKey: string, detail: string): void {
    this.db.run(
      `INSERT INTO app_needs_attention (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'open', ?, ?, ?)
       ON CONFLICT (code, object_key)
       DO UPDATE SET state = 'open', detail = excluded.detail, updated_at_ms = excluded.updated_at_ms`,
      randomUUID(),
      code,
      objectKey,
      detail,
      Date.now(),
      Date.now(),
    );
  }

  dismiss(issueId: string): boolean {
    const result = this.db.run(
      `UPDATE app_needs_attention SET state = 'dismissed', updated_at_ms = ?
       WHERE issue_id = ? AND state = 'open'`,
      Date.now(),
      issueId,
    );
    return result.changes === 1;
  }

  resolveFor(code: NeedsAttentionCode, objectKey: string): void {
    this.db.run(
      `UPDATE app_needs_attention SET state = 'resolved', updated_at_ms = ?
       WHERE code = ? AND object_key = ? AND state != 'resolved'`,
      Date.now(),
      code,
      objectKey,
    );
  }

  /** Reconciles a derived issue family before its current authoritative rows are reopened. */
  resolveAllForCode(code: NeedsAttentionCode): void {
    this.db.run(
      `UPDATE app_needs_attention SET state = 'resolved', updated_at_ms = ?
       WHERE code = ? AND state != 'resolved'`,
      Date.now(),
      code,
    );
  }

  /**
   * Reconciles one aggregate issue with its current owner-state summary.
   * Dismissal remains respected while the detail is unchanged; a changed or
   * newly recurring failure reopens the issue.
   */
  synchronize(
    code: NeedsAttentionCode,
    objectKey: string,
    detail: string | null,
  ): void {
    if (detail === null) {
      this.resolveFor(code, objectKey);
      return;
    }
    const now = Date.now();
    this.db.run(
      `INSERT INTO app_needs_attention
         (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'open', ?, ?, ?)
       ON CONFLICT (code, object_key) DO UPDATE SET
         state = CASE
           WHEN app_needs_attention.state = 'resolved'
             OR app_needs_attention.detail != excluded.detail THEN 'open'
           ELSE app_needs_attention.state
         END,
         detail = excluded.detail,
         updated_at_ms = CASE
           WHEN app_needs_attention.state = 'resolved'
             OR app_needs_attention.detail != excluded.detail THEN excluded.updated_at_ms
           ELSE app_needs_attention.updated_at_ms
         END`,
      randomUUID(),
      code,
      objectKey,
      detail,
      now,
      now,
    );
  }

  listOpen(): NeedsAttentionIssue[] {
    return this.db
      .all<{
        issue_id: string;
        code: string;
        object_key: string;
        detail: string;
        updated_at_ms: number;
      }>(
        `SELECT issue_id, code, object_key, detail, updated_at_ms
         FROM app_needs_attention WHERE state = 'open' ORDER BY updated_at_ms DESC`,
      )
      .map((row) => ({
        issueId: row.issue_id,
        code: row.code,
        objectKey: row.object_key,
        detail: row.detail,
        updatedAtMs: row.updated_at_ms,
      }));
  }

  countOpen(): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM app_needs_attention WHERE state = 'open'",
      )?.n ?? 0
    );
  }
}
