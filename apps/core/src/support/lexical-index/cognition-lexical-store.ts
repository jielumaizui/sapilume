import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type {
  CognitionLexicalCandidateQuery,
  CognitionLexicalCandidateRef,
  CognitionLexicalProjectionWork,
  CognitionLexicalReceiptSink,
} from '../../modules/cognition/cognition-contract.js';

/** Rebuildable global FTS projection. It never decides cognition eligibility. */
export class CognitionLexicalStoreCorrupt extends Error {
  readonly code = 'COGNITION_LEXICAL_STORE_CORRUPT';

  constructor() {
    super('The lexical projection store is missing or invalid');
    this.name = 'CognitionLexicalStoreCorrupt';
  }
}

export interface LexicalReceiptClaim {
  readonly receiptId: string;
  readonly ownerWatermark: number;
  readonly ownerKind: 'COGNITION_REVISION' | 'COGNITION_OPERATION';
  readonly ownerObjectId: string;
  readonly supersedesRevisionId: string | null;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
  readonly attemptCount: number;
}

export interface LexicalProjectionStatus {
  readonly pendingReceipts: number;
  readonly processingReceipts: number;
  readonly failedReceipts: number;
  readonly appliedOwnerWatermark: number;
  readonly latestWrittenOwnerWatermark: number;
  readonly readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED';
  readonly isCurrent: boolean;
}

const CandidateRowSchema = z.object({ revision_id: z.string().min(1), cognition_id: z.string().min(1) }).strict();

function phraseQuery(text: string): string {
  return `"${text.replaceAll('"', '""')}"`;
}

export class SqliteCognitionLexicalStore implements CognitionLexicalReceiptSink {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  recordProjectionWork(input: CognitionLexicalProjectionWork): void {
    this.db.transaction(() => {
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO app_cognition_fts_work_receipts (
           receipt_id, owner_kind, owner_object_id, owner_watermark,
           supersedes_revision_id, status, due_at_ms, created_at_ms
         )
         SELECT ?, 'COGNITION_REVISION', ?, latest_written_owner_watermark + 1,
                ?, 'pending', ?, ?
         FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
        `cognition-revision:${input.revisionId}`,
        input.revisionId,
        input.supersedesRevisionId,
        input.createdAtMs,
        input.createdAtMs,
      ).changes;
      if (inserted === 1) {
        this.updateWatermark(input.createdAtMs, { pending: 1, latestWritten: 1 });
      }
    });
  }

  recordRetractionBatch(input: { readonly operationId: string; readonly previousRevisionIds: readonly string[]; readonly createdAtMs: number }): void {
    const operation = () => {
      this.db.run(
        `DELETE FROM app_cognition_fts
         WHERE rowid IN (
           SELECT owner_watermark FROM app_cognition_fts_work_receipts
           WHERE receipt_id IN (
             SELECT 'cognition-revision:' || CAST(value AS TEXT) FROM json_each(?)
           )
         )`,
        JSON.stringify(input.previousRevisionIds),
      );
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO app_cognition_fts_work_receipts (
           receipt_id, owner_kind, owner_object_id, owner_watermark,
           supersedes_revision_id, status, due_at_ms, created_at_ms
         )
         SELECT ?, 'COGNITION_OPERATION', ?, latest_written_owner_watermark + 1,
                NULL, 'pending', ?, ?
         FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
        `cognition-operation:${input.operationId}`,
        input.operationId,
        input.createdAtMs,
        input.createdAtMs,
      ).changes;
      if (inserted !== 1) throw new CognitionLexicalStoreCorrupt();
      this.updateWatermark(input.createdAtMs, { pending: 1, latestWritten: 1 });
    };
    if (this.db.inTransaction) operation();
    else this.db.transaction(operation);
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): LexicalReceiptClaim[] {
    return this.db.transaction(() => {
      const due = this.db.all<{
        receipt_id: string;
        owner_kind: string;
        owner_object_id: string;
        owner_watermark: number;
        supersedes_revision_id: string | null;
        attempt_count: number;
      }>(
        `SELECT receipt_id, owner_kind, owner_object_id, owner_watermark,
                supersedes_revision_id, attempt_count
         FROM app_cognition_fts_work_receipts
         WHERE status = 'pending' AND due_at_ms <= ?
         ORDER BY owner_watermark, receipt_id LIMIT ?`,
        nowMs,
        limit,
      );
      const leaseUntilMs = nowMs + leaseMs;
      const claims = due.map<LexicalReceiptClaim>((row) => {
        const ownerKind = row.owner_kind;
        if (ownerKind !== 'COGNITION_REVISION' && ownerKind !== 'COGNITION_OPERATION') throw new CognitionLexicalStoreCorrupt();
        return {
          receiptId: row.receipt_id,
          ownerWatermark: row.owner_watermark,
          ownerKind,
          ownerObjectId: row.owner_object_id,
          supersedesRevisionId: row.supersedes_revision_id,
          claimToken: randomUUID(),
          leaseUntilMs,
          attemptCount: row.attempt_count,
        };
      });
      const changed = this.db.runMany(
        `UPDATE app_cognition_fts_work_receipts
         SET status = 'processing', claim_token = ?, lease_until_ms = ?
         WHERE receipt_id = ? AND status = 'pending'`,
        claims.map((claim) => [claim.claimToken, claim.leaseUntilMs, claim.receiptId]),
      );
      if (changed !== claims.length) throw new CognitionLexicalStoreCorrupt();
      if (changed > 0) this.updateWatermark(nowMs, { pending: -changed, processing: changed });
      return claims;
    });
  }

  claimedReceipt(receiptId: string): LexicalReceiptClaim | null {
    const row = this.db.get<{
      receipt_id: string;
      owner_kind: string;
      owner_object_id: string;
      owner_watermark: number;
      supersedes_revision_id: string | null;
      claim_token: string | null;
      lease_until_ms: number | null;
      attempt_count: number;
      status: string;
    }>(
      `SELECT receipt_id, owner_kind, owner_object_id, owner_watermark, supersedes_revision_id,
              claim_token, lease_until_ms, attempt_count, status
       FROM app_cognition_fts_work_receipts WHERE receipt_id = ?`,
      receiptId,
    );
    if (row === undefined || row.status !== 'processing') return null;
    if (row.claim_token === null || row.lease_until_ms === null) {
      throw new CognitionLexicalStoreCorrupt();
    }
    if (row.owner_kind !== 'COGNITION_REVISION' && row.owner_kind !== 'COGNITION_OPERATION') throw new CognitionLexicalStoreCorrupt();
    return {
      receiptId: row.receipt_id,
      ownerWatermark: row.owner_watermark,
      ownerKind: row.owner_kind,
      ownerObjectId: row.owner_object_id,
      supersedesRevisionId: row.supersedes_revision_id,
      claimToken: row.claim_token,
      leaseUntilMs: row.lease_until_ms,
      attemptCount: row.attempt_count,
    };
  }

  renewClaim(receiptId: string, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE app_cognition_fts_work_receipts SET lease_until_ms = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
        leaseUntilMs,
        receiptId,
        claimToken,
      ).changes === 1
    );
  }

  completeClaim(
    claim: LexicalReceiptClaim,
    entry: { readonly statement: string; readonly type: string; readonly cognitionId: string } | null,
    appliedAtMs: number,
  ): void {
    this.completeClaims([{ claim, entry }], appliedAtMs);
  }

  completeClaims(
    completions: readonly {
      readonly claim: LexicalReceiptClaim;
      readonly entry: { readonly statement: string; readonly type: string; readonly cognitionId: string } | null;
    }[],
    appliedAtMs: number,
  ): void {
    if (completions.length === 0) return;
    this.db.transaction(() => {
      for (const { claim, entry } of completions) {
        if (claim.ownerKind === 'COGNITION_OPERATION') {
          if (claim.supersedesRevisionId !== null || entry !== null) throw new CognitionLexicalStoreCorrupt();
          continue;
        }
        if (claim.supersedesRevisionId !== null) this.deleteEntry(claim.supersedesRevisionId);
        this.deleteEntry(claim.ownerObjectId);
        if (entry !== null) {
          this.db.run(
            `INSERT INTO app_cognition_fts
               (rowid, statement, revision_id, cognition_id, cognition_type)
             VALUES (?, ?, ?, ?, ?)`,
            claim.ownerWatermark,
            entry.statement,
            claim.ownerObjectId,
            entry.cognitionId,
            entry.type,
          );
        }
      }
      const completed = this.db.runMany(
        `UPDATE app_cognition_fts_work_receipts
           SET status = 'done', applied_at_ms = ?, claim_token = NULL,
               lease_until_ms = NULL, last_error_code = NULL
           WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
        completions.map(({ claim }) => [appliedAtMs, claim.receiptId, claim.claimToken]),
      );
      if (completed !== completions.length) throw new CognitionLexicalStoreCorrupt();
      this.updateWatermark(appliedAtMs, { processing: -completed });
    });
  }

  failClaimRetry(
    receiptId: string,
    claimToken: string,
    input: { readonly errorCode: string; readonly nextRunAtMs: number; readonly attemptCount: number },
  ): void {
    this.db.transaction(() => {
      if (
        this.db.run(
          `UPDATE app_cognition_fts_work_receipts
         SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
             attempt_count = ?, due_at_ms = ?, last_error_code = ?
         WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
          input.attemptCount,
          input.nextRunAtMs,
          input.errorCode,
          receiptId,
          claimToken,
        ).changes !== 1
      )
        throw new CognitionLexicalStoreCorrupt();
      this.updateWatermark(Date.now(), { pending: 1, processing: -1 });
    });
  }

  failClaimTerminal(receiptId: string, claimToken: string, errorCode: string): void {
    this.db.transaction(() => {
      if (
        this.db.run(
          `UPDATE app_cognition_fts_work_receipts
         SET status = 'failed', claim_token = NULL, lease_until_ms = NULL,
             last_error_code = ?
         WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
          errorCode,
          receiptId,
          claimToken,
        ).changes !== 1
      )
        throw new CognitionLexicalStoreCorrupt();
      this.updateWatermark(Date.now(), { processing: -1, failed: 1 }, true);
    });
  }

  recoverExpiredClaims(nowMs: number, errorCode: string): number {
    return this.db.transaction(() => {
      const recovered = this.db.run(
        `UPDATE app_cognition_fts_work_receipts
         SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
             due_at_ms = ?, last_error_code = ?
         WHERE status = 'processing' AND lease_until_ms <= ?`,
        nowMs,
        errorCode,
        nowMs,
      ).changes;
      if (recovered > 0) {
        this.updateWatermark(nowMs, { pending: recovered, processing: -recovered });
      }
      return recovered;
    });
  }

  projectionStatus(): LexicalProjectionStatus {
    const watermark = this.db.get<{
      owner_watermark: number;
      readiness: LexicalProjectionStatus['readiness'];
      pending_count: number;
      processing_count: number;
      failed_count: number;
      latest_written_owner_watermark: number;
    }>(
      `SELECT owner_watermark, readiness, pending_count, processing_count,
              failed_count, latest_written_owner_watermark
       FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
    );
    if (watermark === undefined) throw new CognitionLexicalStoreCorrupt();
    const pendingReceipts = watermark.pending_count;
    const processingReceipts = watermark.processing_count;
    const failedReceipts = watermark.failed_count;
    const latestWrittenOwnerWatermark = watermark.latest_written_owner_watermark;
    return {
      pendingReceipts,
      processingReceipts,
      failedReceipts,
      appliedOwnerWatermark: watermark.owner_watermark,
      latestWrittenOwnerWatermark,
      readiness: watermark.readiness,
      isCurrent:
        watermark.readiness === 'CURRENT' &&
        failedReceipts === 0 &&
        pendingReceipts === 0 &&
        processingReceipts === 0 &&
        watermark.owner_watermark === latestWrittenOwnerWatermark,
    };
  }

  searchCandidates(query: CognitionLexicalCandidateQuery): readonly CognitionLexicalCandidateRef[] {
    const statement = query.statement.trim();
    if (statement.length === 0 || query.limit < 1) return [];
    const conditions = ['app_cognition_fts MATCH ?'];
    const parameters: Array<string | number> = [phraseQuery(statement)];
    if (query.type !== null) {
      conditions.push('cognition_type = ?');
      parameters.push(query.type);
    }
    return this.readCandidates(conditions, parameters, query.limit);
  }

  writtenWatermark(): number {
    const metadata = this.db.get<{ watermark: number }>(
      `SELECT latest_written_owner_watermark AS watermark
       FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
    );
    if (metadata === undefined) throw new CognitionLexicalStoreCorrupt();
    return metadata.watermark;
  }

  rebuild(revisions: Iterable<{ readonly revisionId: string; readonly cognitionId: string }>, startedAtMs: number): number {
    return this.db.transaction(() => {
      let count = 0;
      for (const rebuilt of this.rebuildPages(() => [revisions], startedAtMs)) count = rebuilt;
      return count;
    });
  }

  /** The caller owns the transaction, including rollback if it stops consuming pages. */
  *rebuildPages(pages: () => Iterable<Iterable<{ readonly revisionId: string; readonly cognitionId: string }>>, startedAtMs: number): IterableIterator<number> {
    if (!this.db.inTransaction) throw new Error('LEXICAL_REBUILD_TRANSACTION_REQUIRED');
    const owner = this.db.get<{ watermark: number; active_head_count: number }>('SELECT watermark, active_head_count FROM cg_owner_state WHERE owner_id = 1');
    if (owner === undefined || owner.watermark < owner.active_head_count) throw new CognitionLexicalStoreCorrupt();
    const baseWatermark = owner.watermark - owner.active_head_count;
    this.db.run('DELETE FROM app_cognition_fts');
    this.db.run('DELETE FROM app_cognition_fts_work_receipts');
    this.db.run(
      `UPDATE app_cognition_fts_watermark
         SET owner_watermark = ?, readiness = 'CURRENT', backlog_count = 0,
             pending_count = 0, processing_count = 0, failed_count = 0,
             latest_written_owner_watermark = ?, updated_at_ms = ?
         WHERE metadata_id = 1`,
      baseWatermark,
      baseWatermark,
      startedAtMs,
    );
    let count = 0;
    for (const page of pages()) {
      const rows = Array.from(
        page,
        (revision, index) =>
          [`cognition-revision:${revision.revisionId}`, revision.revisionId, baseWatermark + count + index + 1, startedAtMs, startedAtMs] as const,
      );
      this.db.runMany(
        `INSERT INTO app_cognition_fts_work_receipts (
             receipt_id, owner_kind, owner_object_id, owner_watermark,
             supersedes_revision_id, status, due_at_ms, created_at_ms
           ) VALUES (?, 'COGNITION_REVISION', ?, ?, NULL, 'pending', ?, ?)`,
        rows,
      );
      count += rows.length;
      yield count;
    }
    if (count !== owner.active_head_count) throw new CognitionLexicalStoreCorrupt();
    this.db.run(
      `UPDATE app_cognition_fts_watermark
         SET owner_watermark = ?, readiness = ?, backlog_count = ?, pending_count = ?,
             latest_written_owner_watermark = ?, updated_at_ms = ?
         WHERE metadata_id = 1`,
      count === 0 ? owner.watermark : baseWatermark,
      count === 0 ? 'CURRENT' : 'UPDATING',
      count,
      count,
      owner.watermark,
      startedAtMs,
    );
  }

  private readCandidates(conditions: readonly string[], parameters: readonly (string | number)[], limit: number): readonly CognitionLexicalCandidateRef[] {
    const rows = this.db.all<unknown>(
      `SELECT revision_id, cognition_id FROM app_cognition_fts
       WHERE ${conditions.join(' AND ')}
       ORDER BY rank LIMIT ?`,
      ...parameters,
      limit,
    );
    return rows.map((row) => {
      const parsed = CandidateRowSchema.safeParse(row);
      if (!parsed.success) throw new CognitionLexicalStoreCorrupt();
      return { revisionId: parsed.data.revision_id, cognitionId: parsed.data.cognition_id };
    });
  }

  private deleteEntry(revisionId: string): void {
    this.db.run(
      `DELETE FROM app_cognition_fts
       WHERE rowid = (
         SELECT owner_watermark FROM app_cognition_fts_work_receipts
         WHERE receipt_id = ?
       )`,
      `cognition-revision:${revisionId}`,
    );
  }

  private updateWatermark(
    nowMs: number,
    deltas: {
      readonly pending?: number;
      readonly processing?: number;
      readonly failed?: number;
      readonly latestWritten?: number;
    },
    forceFailed = false,
  ): void {
    const pending = deltas.pending ?? 0;
    const processing = deltas.processing ?? 0;
    const failed = deltas.failed ?? 0;
    const latestWritten = deltas.latestWritten ?? 0;
    const backlog = pending + processing + failed;
    if (
      this.db.run(
        `UPDATE app_cognition_fts_watermark
       SET pending_count = pending_count + ?,
           processing_count = processing_count + ?,
           failed_count = failed_count + ?,
           backlog_count = backlog_count + ?,
           latest_written_owner_watermark = latest_written_owner_watermark + ?,
           owner_watermark = COALESCE(
             (SELECT MAX(0, first_incomplete - 1) FROM (
                SELECT MIN(owner_watermark) AS first_incomplete
                FROM app_cognition_fts_work_receipts WHERE status != 'done'
              ) WHERE first_incomplete IS NOT NULL),
             latest_written_owner_watermark + ?
           ),
           readiness = CASE
             WHEN ? = 1 OR failed_count + ? > 0 THEN 'FAILED'
             WHEN backlog_count + ? = 0 THEN 'CURRENT'
             ELSE 'UPDATING'
           END,
           updated_at_ms = ?
       WHERE metadata_id = 1`,
        pending,
        processing,
        failed,
        backlog,
        latestWritten,
        latestWritten,
        forceFailed ? 1 : 0,
        failed,
        backlog,
        nowMs,
      ).changes !== 1
    )
      throw new CognitionLexicalStoreCorrupt();
  }
}
