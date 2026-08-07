import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import {
  READ_MODEL_SCHEMA_VERSION,
  READ_MODEL_SPACES,
  type ReadModelEntityKind,
  type ReadModelReceiptClaim,
  type ReadModelSpace,
  type ReadModelStatus,
} from './read-model-contract.js';

export class ReadModelStoreCorrupt extends Error {
  readonly code = 'READ_MODEL_STORE_CORRUPT';

  constructor() {
    super('the read-model projection store is missing or invalid');
    this.name = 'ReadModelStoreCorrupt';
  }
}

const SPACE_SET = new Set<string>(READ_MODEL_SPACES);
const ENTITY_KINDS = new Set<ReadModelEntityKind>(['SOURCE', 'OPERATION', 'COGNITION', 'RELATION']);

/** SQLite adapter for app_read_model_* only; it never owns canonical facts. */
export class ReadModelStore {
  constructor(private readonly db: SqliteDatabase) {}

  claimDue(nowMs: number, limit: number, leaseMs: number): ReadModelReceiptClaim[] {
    const due = this.db.all<{ receipt_seq: number }>(
      `SELECT receipt_seq FROM app_read_model_work_receipts
       WHERE status = 'pending' AND COALESCE(next_run_at_ms, created_at_ms) <= ?
       ORDER BY receipt_seq LIMIT ?`,
      nowMs,
      limit,
    );
    const claims: ReadModelReceiptClaim[] = [];
    for (const { receipt_seq: receiptSeq } of due) {
      const claimedAtMs = Date.now();
      const claimToken = randomUUID();
      const leaseUntilMs = claimedAtMs + leaseMs;
      if (
        this.db.run(
          `UPDATE app_read_model_work_receipts
           SET status = 'processing', claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?
           WHERE receipt_seq = ? AND status = 'pending'`,
          claimToken,
          claimedAtMs,
          leaseUntilMs,
          receiptSeq,
        ).changes !== 1
      ) {
        continue;
      }
      const row = this.db.get<{
        space: string;
        entity_kind: string;
        entity_id: string;
        claim_token: string | null;
        attempt_count: number;
      }>(
        `SELECT space, entity_kind, entity_id, claim_token, attempt_count
         FROM app_read_model_work_receipts WHERE receipt_seq = ?`,
        receiptSeq,
      );
      if (
        row === undefined ||
        !SPACE_SET.has(row.space) ||
        !ENTITY_KINDS.has(row.entity_kind as ReadModelEntityKind) ||
        row.claim_token !== claimToken
      ) {
        throw new ReadModelStoreCorrupt();
      }
      claims.push({
        receiptSeq,
        space: row.space as ReadModelSpace,
        entityKind: row.entity_kind as ReadModelEntityKind,
        entityId: row.entity_id,
        claimToken,
        attemptCount: row.attempt_count,
      });
    }
    return claims;
  }

  claimedReceipt(receiptSeq: number): ReadModelReceiptClaim | null {
    const row = this.db.get<{
      space: string;
      entity_kind: string;
      entity_id: string;
      claim_token: string | null;
      attempt_count: number;
      status: string;
    }>(
      `SELECT space, entity_kind, entity_id, claim_token, attempt_count, status
       FROM app_read_model_work_receipts WHERE receipt_seq = ?`,
      receiptSeq,
    );
    if (row === undefined || row.status !== 'processing') return null;
    if (
      row.claim_token === null ||
      !SPACE_SET.has(row.space) ||
      !ENTITY_KINDS.has(row.entity_kind as ReadModelEntityKind)
    ) {
      throw new ReadModelStoreCorrupt();
    }
    return {
      receiptSeq,
      space: row.space as ReadModelSpace,
      entityKind: row.entity_kind as ReadModelEntityKind,
      entityId: row.entity_id,
      claimToken: row.claim_token,
      attemptCount: row.attempt_count,
    };
  }

  renewClaim(receiptSeq: number, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE app_read_model_work_receipts SET lease_until_ms = ?
         WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
        leaseUntilMs,
        receiptSeq,
        claimToken,
      ).changes === 1
    );
  }

  completeClaim(claim: ReadModelReceiptClaim, appliedAtMs: number): void {
    this.db.transaction(() => {
      if (
        this.db.run(
          `UPDATE app_read_model_work_receipts
           SET status = 'done', applied_at_ms = ?, claim_token = NULL, claimed_at_ms = NULL,
               lease_until_ms = NULL, next_run_at_ms = NULL
           WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
          appliedAtMs,
          claim.receiptSeq,
          claim.claimToken,
        ).changes !== 1
      ) {
        throw new ReadModelStoreCorrupt();
      }
      if (
        this.db.run(
          `UPDATE app_read_model_watermarks
           SET watermark = MAX(watermark, ?), updated_at_ms = ?
           WHERE space = ? AND schema_version = ?`,
          claim.receiptSeq,
          appliedAtMs,
          claim.space,
          READ_MODEL_SCHEMA_VERSION,
        ).changes !== 1
      ) {
        throw new ReadModelStoreCorrupt();
      }
    });
  }

  failClaimRetry(
    claim: ReadModelReceiptClaim,
    input: { errorCode: string; nextRunAtMs: number; attemptCount: number },
  ): void {
    if (
      this.db.run(
        `UPDATE app_read_model_work_receipts
         SET status = 'pending', claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
             attempt_count = ?, next_run_at_ms = ?, last_error_code = ?
         WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
        input.attemptCount,
        input.nextRunAtMs,
        input.errorCode,
        claim.receiptSeq,
        claim.claimToken,
      ).changes !== 1
    ) {
      throw new ReadModelStoreCorrupt();
    }
  }

  failClaimTerminal(claim: ReadModelReceiptClaim, errorCode: string): void {
    if (
      this.db.run(
        `UPDATE app_read_model_work_receipts
         SET status = 'failed', claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
             last_error_code = ?, next_run_at_ms = NULL
         WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
        errorCode,
        claim.receiptSeq,
        claim.claimToken,
      ).changes !== 1
    ) {
      throw new ReadModelStoreCorrupt();
    }
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE app_read_model_work_receipts
       SET status = 'pending', claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
           next_run_at_ms = ?, last_error_code = 'READ_MODEL_LEASE_EXPIRED'
       WHERE status = 'processing' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }

  status(space: ReadModelSpace): ReadModelStatus {
    const watermark = this.db.get<{ schema_version: number; watermark: number }>(
      'SELECT schema_version, watermark FROM app_read_model_watermarks WHERE space = ?',
      space,
    );
    const counts = this.db.get<{ pending: number; failed: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
       FROM app_read_model_work_receipts WHERE space = ?`,
      space,
    );
    if (watermark === undefined || watermark.schema_version !== READ_MODEL_SCHEMA_VERSION) {
      throw new ReadModelStoreCorrupt();
    }
    return {
      schemaVersion: watermark.schema_version,
      watermark: watermark.watermark,
      pendingReceipts: counts?.pending ?? 0,
      failedReceipts: counts?.failed ?? 0,
    };
  }

  hiveReceiptChanges(afterWatermark: number): Array<{ receiptSeq: number; cognitionId: string }> {
    return this.db.all<{ receipt_seq: number; entity_id: string }>(
      `SELECT receipt_seq, entity_id FROM app_read_model_work_receipts
       WHERE space = 'hive' AND status = 'done' AND receipt_seq > ?
       ORDER BY receipt_seq`,
      afterWatermark,
    ).map((row) => ({ receiptSeq: row.receipt_seq, cognitionId: row.entity_id }));
  }
}
