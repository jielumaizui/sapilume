import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';

export interface ActivityLogEntry {
  readonly entryId: string;
  readonly kind: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly summary: string;
  readonly createdAtMs: number;
}

/**
 * Activity Log (support layer): user-queryable minimal records of key
 * commands and state changes. IDs, states, time and short summaries only —
 * never conversation content or secrets. It is not a business truth source.
 */
export class ActivityLog {
  constructor(private readonly db: SqliteDatabase) {}

  record(kind: string, objectType: string, objectId: string, summary: string): void {
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO app_activity_log (entry_id, kind, object_type, object_id, summary, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        kind,
        objectType,
        objectId,
        summary,
        Date.now(),
      );
      // Bounded: insert and pruning are one commit. A pruning failure cannot
      // leave the table beyond its declared bound.
      this.db.run(
        `DELETE FROM app_activity_log WHERE entry_id NOT IN (
           SELECT entry_id FROM app_activity_log ORDER BY created_at_ms DESC, entry_id DESC LIMIT 1000
         )`,
      );
    });
  }

  recent(limit: number): ActivityLogEntry[] {
    return this.db
      .all<{
        entry_id: string;
        kind: string;
        object_type: string;
        object_id: string;
        summary: string;
        created_at_ms: number;
      }>(
        `SELECT entry_id, kind, object_type, object_id, summary, created_at_ms
         FROM app_activity_log ORDER BY created_at_ms DESC, entry_id DESC LIMIT ?`,
        Math.trunc(limit),
      )
      .map((row) => ({
        entryId: row.entry_id,
        kind: row.kind,
        objectType: row.object_type,
        objectId: row.object_id,
        summary: row.summary,
        createdAtMs: row.created_at_ms,
      }));
  }
}
