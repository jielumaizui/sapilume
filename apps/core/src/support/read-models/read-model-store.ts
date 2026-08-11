import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import {
  READ_MODEL_SCHEMA_VERSION,
  type ReadModelReceiptClaim,
  type ReadModelSpace,
  type ReadModelStatus,
} from './read-model-contract.js';

export interface ReadModelProjectionChange {
  readonly entityId: string;
  readonly kind: 'upsert' | 'delete';
}

export interface ReadModelReceiptChanges {
  readonly watermark: number;
  readonly changes: readonly ReadModelProjectionChange[];
}

export interface ReadModelWorkReceiptInput {
  readonly receiptId: string;
  readonly space: ReadModelSpace;
  readonly ownerKind: string;
  readonly ownerObjectId: string;
  readonly ownerWatermark: number;
  readonly dueAtMs: number;
  readonly createdAtMs: number;
}

export type ReadModelOwnerChangeInput = Omit<
  ReadModelWorkReceiptInput,
  'receiptId' | 'ownerWatermark'
>;

export class ReadModelStoreCorrupt extends Error {
  readonly code = 'READ_MODEL_STORE_CORRUPT';
  constructor() {
    super('the global projection store is missing or invalid');
    this.name = 'ReadModelStoreCorrupt';
  }
}

const DB_KIND = {
  sources: 'SOURCES',
  workshop: 'WORKSHOP',
  hive: 'HIVE',
} as const satisfies Record<ReadModelSpace, string>;

interface ReceiptRow {
  projection_kind: string;
  receipt_id: string;
  owner_kind: string;
  owner_object_id: string;
  owner_watermark: number;
  attempt_count: number;
  claim_token: string | null;
  status: string;
}

const OWNER_CHANGE_INSERT_BATCH_SIZE = 1_000;

export class ReadModelStore {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  /**
   * Canonical owner handoff: allocate the next global watermark and persist
   * the content-free Support receipt inside the caller's SQLite transaction.
   */
  recordOwnerChange(input: ReadModelOwnerChangeInput): string {
    return this.recordOwnerChanges([input])[0]!;
  }

  /** Reserve one watermark range and persist a bounded owner batch without N+1 scans. */
  recordOwnerChanges(inputs: readonly ReadModelOwnerChangeInput[]): readonly string[] {
    if (inputs.length === 0) return [];
    const space = inputs[0]!.space;
    let latestCreatedAtMs = Number.MIN_SAFE_INTEGER;
    for (const input of inputs) {
      if (
        input.space !== space || input.ownerKind.length === 0 || input.ownerObjectId.length === 0 ||
        !Number.isSafeInteger(input.dueAtMs) || !Number.isSafeInteger(input.createdAtMs)
      ) throw new ReadModelStoreCorrupt();
      latestCreatedAtMs = Math.max(latestCreatedAtMs, input.createdAtMs);
    }
    return this.db.transaction(() => {
      const firstWatermark = (
        this.db.get<{ watermark: number }>(
          `SELECT COALESCE(MAX(owner_watermark), 0) AS watermark
           FROM app_projection_work_receipts WHERE projection_kind = ?`,
          DB_KIND[space],
        )?.watermark ?? 0
      ) + 1;
      const receiptIds: string[] = [];
      for (let offset = 0; offset < inputs.length; offset += OWNER_CHANGE_INSERT_BATCH_SIZE) {
        const rows = inputs
          .slice(offset, offset + OWNER_CHANGE_INSERT_BATCH_SIZE)
          .map((input, index) => {
            const receiptId = randomUUID();
            receiptIds.push(receiptId);
            return {
              ...input,
              receiptId,
              ownerWatermark: firstWatermark + offset + index,
            };
          });
        const changed = this.db.run(
          `INSERT INTO app_projection_work_receipts (
             projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
             status, due_at_ms, created_at_ms
           )
           SELECT ?, json_extract(value, '$.receiptId'), json_extract(value, '$.ownerKind'),
                  json_extract(value, '$.ownerObjectId'), json_extract(value, '$.ownerWatermark'),
                  'pending', json_extract(value, '$.dueAtMs'), json_extract(value, '$.createdAtMs')
           FROM json_each(?)`,
          DB_KIND[space],
          JSON.stringify(rows),
        ).changes;
        if (changed !== rows.length) throw new ReadModelStoreCorrupt();
      }
      this.addBacklog(space, inputs.length, latestCreatedAtMs);
      return receiptIds;
    });
  }

  recordProjectionWork(input: ReadModelWorkReceiptInput): string {
    if (
      input.receiptId.length === 0 || input.ownerKind.length === 0 ||
      input.ownerObjectId.length === 0 || !Number.isSafeInteger(input.ownerWatermark) ||
      input.ownerWatermark < 1
    ) {
      throw new ReadModelStoreCorrupt();
    }
    return this.db.transaction(() => {
      const inserted = this.db.run(
        `INSERT INTO app_projection_work_receipts (
           projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
           status, due_at_ms, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(projection_kind, owner_kind, owner_object_id, owner_watermark) DO NOTHING`,
        DB_KIND[input.space],
        input.receiptId,
        input.ownerKind,
        input.ownerObjectId,
        input.ownerWatermark,
        input.dueAtMs,
        input.createdAtMs,
      ).changes;
      const recorded = this.db.get<{ receipt_id: string }>(
        `SELECT receipt_id FROM app_projection_work_receipts
         WHERE projection_kind = ? AND owner_kind = ?
           AND owner_object_id = ? AND owner_watermark = ?`,
        DB_KIND[input.space],
        input.ownerKind,
        input.ownerObjectId,
        input.ownerWatermark,
      );
      if (recorded === undefined) throw new ReadModelStoreCorrupt();
      if (inserted === 1) this.addBacklog(input.space, 1, input.createdAtMs);
      return recorded.receipt_id;
    });
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): ReadModelReceiptClaim[] {
    const due = this.db.all<{ projection_kind: string; receipt_id: string }>(
      `SELECT projection_kind, receipt_id FROM app_projection_work_receipts
       WHERE status = 'pending' AND due_at_ms <= ?
       ORDER BY due_at_ms, owner_watermark, receipt_id LIMIT ?`,
      nowMs,
      limit,
    );
    const claims: ReadModelReceiptClaim[] = [];
    for (const item of due) {
      const claimToken = randomUUID();
      if (this.db.run(
        `UPDATE app_projection_work_receipts
         SET status = 'processing', claim_token = ?, lease_until_ms = ?
         WHERE projection_kind = ? AND receipt_id = ? AND status = 'pending'`,
        claimToken,
        nowMs + leaseMs,
        item.projection_kind,
        item.receipt_id,
      ).changes !== 1) continue;
      const row = this.db.get<ReceiptRow>(
        `SELECT projection_kind, receipt_id, owner_kind, owner_object_id,
                owner_watermark, attempt_count, claim_token, status
         FROM app_projection_work_receipts
         WHERE projection_kind = ? AND receipt_id = ?`,
        item.projection_kind,
        item.receipt_id,
      );
      claims.push(this.claimOf(row, claimToken));
    }
    return claims;
  }

  claimedReceipt(space: ReadModelSpace, receiptId: string): ReadModelReceiptClaim | null {
    const row = this.db.get<ReceiptRow>(
      `SELECT projection_kind, receipt_id, owner_kind, owner_object_id,
              owner_watermark, attempt_count, claim_token, status
       FROM app_projection_work_receipts WHERE projection_kind = ? AND receipt_id = ?`,
      DB_KIND[space],
      receiptId,
    );
    return row === undefined || row.status !== 'processing' || row.claim_token === null
      ? null
      : this.claimOf(row, row.claim_token);
  }

  renewClaim(
    space: ReadModelSpace,
    receiptId: string,
    claimToken: string,
    leaseUntilMs: number,
  ): boolean {
    return this.db.run(
      `UPDATE app_projection_work_receipts SET lease_until_ms = ?
       WHERE projection_kind = ? AND receipt_id = ?
         AND claim_token = ? AND status = 'processing'`,
      leaseUntilMs,
      DB_KIND[space],
      receiptId,
      claimToken,
    ).changes === 1;
  }

  completeClaimWithProjection(
    claim: ReadModelReceiptClaim,
    appliedAtMs: number,
    apply: () => readonly ReadModelProjectionChange[],
  ): void {
    this.db.transaction(() => {
      const changes = apply();
      if (changes.length > 1) throw new ReadModelStoreCorrupt();
      if (this.db.run(
        `UPDATE app_projection_work_receipts
         SET status = 'done', applied_at_ms = ?, claim_token = NULL,
             lease_until_ms = NULL, last_error_code = NULL
         WHERE projection_kind = ? AND receipt_id = ?
           AND claim_token = ? AND status = 'processing'`,
        appliedAtMs,
        DB_KIND[claim.space],
        claim.receiptId,
        claim.claimToken,
      ).changes !== 1) throw new ReadModelStoreCorrupt();
      for (const change of changes) {
        this.db.run(
          `INSERT INTO app_projection_changes
             (projection_kind, change_seq, entity_id, change_kind)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(projection_kind, change_seq) DO UPDATE SET
             entity_id = excluded.entity_id, change_kind = excluded.change_kind`,
          DB_KIND[claim.space],
          claim.ownerWatermark,
          change.entityId,
          change.kind,
        );
      }
      this.db.run(
        `UPDATE app_projection_watermarks
         SET backlog_count = MAX(0, backlog_count - 1),
             readiness = CASE
               WHEN last_error_code IS NOT NULL THEN 'FAILED'
               WHEN backlog_count <= 1 THEN 'CURRENT' ELSE 'UPDATING' END,
             updated_at_ms = ? WHERE projection_kind = ?`,
        appliedAtMs,
        DB_KIND[claim.space],
      );
      this.advanceAppliedWatermark(claim.space);
    });
  }

  failClaimRetry(
    claim: ReadModelReceiptClaim,
    input: { errorCode: string; nextRunAtMs: number; attemptCount: number },
  ): void {
    if (this.db.run(
      `UPDATE app_projection_work_receipts
       SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
           attempt_count = ?, due_at_ms = ?, last_error_code = ?
       WHERE projection_kind = ? AND receipt_id = ?
         AND claim_token = ? AND status = 'processing'`,
      input.attemptCount,
      input.nextRunAtMs,
      input.errorCode,
      DB_KIND[claim.space],
      claim.receiptId,
      claim.claimToken,
    ).changes !== 1) throw new ReadModelStoreCorrupt();
    this.touchStatus(claim.space, Date.now());
  }

  failClaimTerminal(claim: ReadModelReceiptClaim, errorCode: string): void {
    if (this.db.run(
      `UPDATE app_projection_work_receipts
       SET status = 'failed', claim_token = NULL, lease_until_ms = NULL,
           attempt_count = attempt_count + 1, last_error_code = ?
       WHERE projection_kind = ? AND receipt_id = ?
         AND claim_token = ? AND status = 'processing'`,
      errorCode,
      DB_KIND[claim.space],
      claim.receiptId,
      claim.claimToken,
    ).changes !== 1) throw new ReadModelStoreCorrupt();
    this.db.run(
      `UPDATE app_projection_watermarks
       SET backlog_count = MAX(0, backlog_count - 1), readiness = 'FAILED',
           last_error_code = ?, updated_at_ms = ? WHERE projection_kind = ?`,
      errorCode,
      Date.now(),
      DB_KIND[claim.space],
    );
  }

  recoverExpiredClaims(nowMs: number): number {
    const changed = this.db.run(
      `UPDATE app_projection_work_receipts
       SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
           attempt_count = attempt_count + 1, due_at_ms = ?, last_error_code = 'PROJECTION_LEASE_EXPIRED'
       WHERE status = 'processing' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
    for (const space of Object.keys(DB_KIND) as ReadModelSpace[]) this.touchStatus(space, nowMs);
    return changed;
  }

  status(space: ReadModelSpace): ReadModelStatus {
    const row = this.db.get<{
      schema_version: number;
      owner_watermark: number;
      readiness: ReadModelStatus['readiness'];
      backlog_count: number;
      last_error_code: string | null;
    }>(
      `SELECT schema_version, owner_watermark, readiness, backlog_count, last_error_code
       FROM app_projection_watermarks WHERE projection_kind = ?`,
      DB_KIND[space],
    );
    if (row === undefined || row.schema_version !== READ_MODEL_SCHEMA_VERSION) {
      throw new ReadModelStoreCorrupt();
    }
    return {
      schemaVersion: row.schema_version,
      ownerWatermark: row.owner_watermark,
      readiness: row.readiness,
      backlogCount: row.backlog_count,
      lastErrorCode: row.last_error_code,
    };
  }

  receiptChanges(space: ReadModelSpace, afterWatermark: number, limit = 200): ReadModelReceiptChanges {
    if (!Number.isSafeInteger(afterWatermark) || afterWatermark < 0 || limit < 1) {
      throw new ReadModelStoreCorrupt();
    }
    const appliedWatermark = this.status(space).ownerWatermark;
    const rows = this.db.all<{
      change_seq: number;
      entity_id: string;
      change_kind: 'upsert' | 'delete';
    }>(
      `SELECT change_seq, entity_id, change_kind FROM app_projection_changes
       WHERE projection_kind = ? AND change_seq > ? AND change_seq <= ?
       ORDER BY change_seq, entity_id LIMIT ?`,
      DB_KIND[space],
      afterWatermark,
      appliedWatermark,
      limit + 1,
    );
    const selected = rows.slice(0, limit);
    const latest = new Map<string, ReadModelProjectionChange>();
    for (const row of selected) {
      latest.set(row.entity_id, { entityId: row.entity_id, kind: row.change_kind });
    }
    return {
      watermark: rows.length > limit
        ? selected.at(-1)?.change_seq ?? afterWatermark
        : appliedWatermark,
      changes: [...latest.values()],
    };
  }

  private advanceAppliedWatermark(space: ReadModelSpace): void {
    const projectionKind = DB_KIND[space];
    const current = this.db.get<{ owner_watermark: number }>(
      `SELECT owner_watermark FROM app_projection_watermarks WHERE projection_kind = ?`,
      projectionKind,
    )?.owner_watermark;
    if (current === undefined) throw new ReadModelStoreCorrupt();
    const unfinished = this.db.get<{ owner_watermark: number }>(
      `SELECT owner_watermark FROM app_projection_work_receipts
       WHERE projection_kind = ? AND owner_watermark > ? AND status <> 'done'
       ORDER BY owner_watermark LIMIT 1`,
      projectionKind,
      current,
    )?.owner_watermark;
    const next = unfinished === undefined
      ? this.db.get<{ owner_watermark: number }>(
        `SELECT COALESCE(MAX(owner_watermark), ?) AS owner_watermark
         FROM app_projection_work_receipts WHERE projection_kind = ?`,
        current,
        projectionKind,
      )?.owner_watermark
      : unfinished - 1;
    if (next === undefined || next < current) throw new ReadModelStoreCorrupt();
    this.db.run(
      `UPDATE app_projection_watermarks SET owner_watermark = ? WHERE projection_kind = ?`,
      next,
      projectionKind,
    );
  }

  private claimOf(row: ReceiptRow | undefined, claimToken: string): ReadModelReceiptClaim {
    if (row === undefined || row.claim_token !== claimToken || row.status !== 'processing') {
      throw new ReadModelStoreCorrupt();
    }
    const space = (Object.keys(DB_KIND) as ReadModelSpace[])
      .find((candidate) => DB_KIND[candidate] === row.projection_kind);
    if (space === undefined) throw new ReadModelStoreCorrupt();
    return {
      receiptId: row.receipt_id,
      space,
      ownerKind: row.owner_kind,
      ownerObjectId: row.owner_object_id,
      ownerWatermark: row.owner_watermark,
      claimToken,
      attemptCount: row.attempt_count,
    };
  }

  private addBacklog(space: ReadModelSpace, count: number, nowMs: number): void {
    this.db.run(
      `UPDATE app_projection_watermarks
       SET backlog_count = backlog_count + ?,
           readiness = CASE WHEN last_error_code IS NOT NULL THEN 'FAILED' ELSE 'UPDATING' END,
           updated_at_ms = ? WHERE projection_kind = ?`,
      count,
      nowMs,
      DB_KIND[space],
    );
  }

  private touchStatus(space: ReadModelSpace, nowMs: number): void {
    this.db.run(
      'UPDATE app_projection_watermarks SET updated_at_ms = ? WHERE projection_kind = ?',
      nowMs,
      DB_KIND[space],
    );
  }
}
