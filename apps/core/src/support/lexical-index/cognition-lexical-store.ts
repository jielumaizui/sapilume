import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type {
  CognitionLexicalReceiptSink,
  CognitionRelationCandidate,
  CognitionRelationCandidateQuery,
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
  readonly revisionId: string;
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

const CandidateRowSchema = z
  .object({ revision_id: z.string().min(1), cognition_id: z.string().min(1) })
  .strict();

function phraseQuery(text: string): string {
  return `"${text.replaceAll('"', '""')}"`;
}

export class SqliteCognitionLexicalStore implements CognitionLexicalReceiptSink {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  recordProjectionWork(input: {
    readonly revisionId: string;
    readonly cognitionId: string;
    readonly supersedesRevisionId: string | null;
    readonly createdAtMs: number;
  }): void {
    const ownerWatermark = this.writtenWatermark() + 1;
    this.db.run(
      `INSERT OR IGNORE INTO app_cognition_fts_work_receipts (
         receipt_id, owner_kind, owner_object_id, owner_watermark,
         supersedes_revision_id, status, due_at_ms, created_at_ms
       ) VALUES (?, 'COGNITION_REVISION', ?, ?, ?, 'pending', ?, ?)`,
      `cognition-revision:${input.revisionId}`,
      input.revisionId,
      ownerWatermark,
      input.supersedesRevisionId,
      input.createdAtMs,
      input.createdAtMs,
    );
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): LexicalReceiptClaim[] {
    const due = this.db.all<{ receipt_id: string }>(
      `SELECT receipt_id FROM app_cognition_fts_work_receipts
       WHERE status = 'pending' AND due_at_ms <= ?
       ORDER BY owner_watermark, receipt_id LIMIT ?`,
      nowMs,
      limit,
    );
    const claims: LexicalReceiptClaim[] = [];
    for (const { receipt_id: receiptId } of due) {
      const claimToken = randomUUID();
      const leaseUntilMs = nowMs + leaseMs;
      if (
        this.db.run(
          `UPDATE app_cognition_fts_work_receipts
           SET status = 'processing', claim_token = ?, lease_until_ms = ?
           WHERE receipt_id = ? AND status = 'pending'`,
          claimToken,
          leaseUntilMs,
          receiptId,
        ).changes !== 1
      ) {
        continue;
      }
      const claim = this.claimedReceipt(receiptId);
      if (claim === null) throw new CognitionLexicalStoreCorrupt();
      claims.push(claim);
    }
    return claims;
  }

  claimedReceipt(receiptId: string): LexicalReceiptClaim | null {
    const row = this.db.get<{
      receipt_id: string;
      owner_object_id: string;
      owner_watermark: number;
      supersedes_revision_id: string | null;
      claim_token: string | null;
      lease_until_ms: number | null;
      attempt_count: number;
      status: string;
    }>(
      `SELECT receipt_id, owner_object_id, owner_watermark, supersedes_revision_id,
              claim_token, lease_until_ms, attempt_count, status
       FROM app_cognition_fts_work_receipts WHERE receipt_id = ?`,
      receiptId,
    );
    if (row === undefined || row.status !== 'processing') return null;
    if (row.claim_token === null || row.lease_until_ms === null) {
      throw new CognitionLexicalStoreCorrupt();
    }
    return {
      receiptId: row.receipt_id,
      ownerWatermark: row.owner_watermark,
      revisionId: row.owner_object_id,
      supersedesRevisionId: row.supersedes_revision_id,
      claimToken: row.claim_token,
      leaseUntilMs: row.lease_until_ms,
      attemptCount: row.attempt_count,
    };
  }

  renewClaim(receiptId: string, claimToken: string, leaseUntilMs: number): boolean {
    return this.db.run(
      `UPDATE app_cognition_fts_work_receipts SET lease_until_ms = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
      leaseUntilMs,
      receiptId,
      claimToken,
    ).changes === 1;
  }

  completeClaim(
    claim: LexicalReceiptClaim,
    entry: { readonly statement: string; readonly type: string; readonly cognitionId: string } | null,
    appliedAtMs: number,
  ): void {
    this.db.transaction(() => {
      if (claim.supersedesRevisionId !== null) this.deleteEntry(claim.supersedesRevisionId);
      this.deleteEntry(claim.revisionId);
      if (entry !== null) {
        this.db.run(
          `INSERT INTO app_cognition_fts
             (statement, revision_id, cognition_id, cognition_type)
           VALUES (?, ?, ?, ?)`,
          entry.statement,
          claim.revisionId,
          entry.cognitionId,
          entry.type,
        );
      }
      if (
        this.db.run(
          `UPDATE app_cognition_fts_work_receipts
           SET status = 'done', applied_at_ms = ?, claim_token = NULL,
               lease_until_ms = NULL, last_error_code = NULL
           WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
          appliedAtMs,
          claim.receiptId,
          claim.claimToken,
        ).changes !== 1
      ) {
        throw new CognitionLexicalStoreCorrupt();
      }
      this.refreshWatermark(appliedAtMs);
    });
  }

  failClaimRetry(
    receiptId: string,
    claimToken: string,
    input: { readonly errorCode: string; readonly nextRunAtMs: number; readonly attemptCount: number },
  ): void {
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
    ) {
      throw new CognitionLexicalStoreCorrupt();
    }
    this.refreshWatermark(Date.now());
  }

  failClaimTerminal(receiptId: string, claimToken: string, errorCode: string): void {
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
    ) {
      throw new CognitionLexicalStoreCorrupt();
    }
    this.refreshWatermark(Date.now());
  }

  recoverExpiredClaims(nowMs: number, errorCode: string): number {
    const recovered = this.db.run(
      `UPDATE app_cognition_fts_work_receipts
       SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
           due_at_ms = ?, last_error_code = ?
       WHERE status = 'processing' AND lease_until_ms <= ?`,
      nowMs,
      errorCode,
      nowMs,
    ).changes;
    if (recovered > 0) this.refreshWatermark(nowMs);
    return recovered;
  }

  projectionStatus(): LexicalProjectionStatus {
    const counts = this.db.get<{
      pending: number;
      processing: number;
      failed: number;
      latest_written: number;
    }>(
      `SELECT
         COALESCE(SUM(status = 'pending'), 0) AS pending,
         COALESCE(SUM(status = 'processing'), 0) AS processing,
         COALESCE(SUM(status = 'failed'), 0) AS failed,
         COALESCE(MAX(owner_watermark), 0) AS latest_written
       FROM app_cognition_fts_work_receipts`,
    );
    const watermark = this.db.get<{ owner_watermark: number; readiness: LexicalProjectionStatus['readiness'] }>(
      `SELECT owner_watermark, readiness
       FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
    );
    if (watermark === undefined) throw new CognitionLexicalStoreCorrupt();
    const pendingReceipts = counts?.pending ?? 0;
    const processingReceipts = counts?.processing ?? 0;
    const failedReceipts = counts?.failed ?? 0;
    const latestWrittenOwnerWatermark = counts?.latest_written ?? 0;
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

  searchCandidates(query: CognitionRelationCandidateQuery): readonly CognitionRelationCandidate[] {
    const statement = query.statement.trim();
    if (statement.length === 0 || query.limit < 1) return [];
    const conditions = ['app_cognition_fts MATCH ?'];
    const parameters: Array<string | number> = [phraseQuery(statement)];
    if (query.type !== null) {
      conditions.push('cognition_type = ?');
      parameters.push(query.type);
    }
    return this.readCandidates(conditions, parameters, query.limit, true);
  }

  searchContextCandidates(input: {
    readonly terms: readonly string[];
    readonly agentRegistrationId: string;
    readonly limit: number;
  }): readonly CognitionRelationCandidate[] {
    if (input.limit < 1) return [];
    const conditions: string[] = [];
    const parameters: Array<string | number> = [];
    if (input.terms.length > 0) {
      conditions.push('app_cognition_fts MATCH ?');
      parameters.push(input.terms.map(phraseQuery).join(' OR '));
    } else {
      conditions.push("cognition_type IN ('UserDirective', 'UserPreference', 'UserDecision')");
    }
    return this.readCandidates(conditions, parameters, input.limit, input.terms.length > 0);
  }

  writtenWatermark(): number {
    return this.db.get<{ watermark: number }>(
      'SELECT COALESCE(MAX(owner_watermark), 0) AS watermark FROM app_cognition_fts_work_receipts',
    )?.watermark ?? 0;
  }

  deleteEntriesForRevisions(revisionIds: readonly string[]): void {
    for (const revisionId of revisionIds) this.deleteEntry(revisionId);
  }

  rebuild(
    revisions: readonly { readonly revisionId: string; readonly cognitionId: string }[],
    startedAtMs: number,
  ): number {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM app_cognition_fts');
      this.db.run('DELETE FROM app_cognition_fts_work_receipts');
      this.db.run(
        `UPDATE app_cognition_fts_watermark
         SET owner_watermark = 0, readiness = 'CURRENT', updated_at_ms = ?
         WHERE metadata_id = 1`,
        startedAtMs,
      );
      for (const revision of revisions) {
        this.recordProjectionWork({
          revisionId: revision.revisionId,
          cognitionId: revision.cognitionId,
          supersedesRevisionId: null,
          createdAtMs: startedAtMs,
        });
      }
      this.refreshWatermark(startedAtMs);
      return revisions.length;
    });
  }

  private readCandidates(
    conditions: readonly string[],
    parameters: readonly (string | number)[],
    limit: number,
    ranked: boolean,
  ): readonly CognitionRelationCandidate[] {
    const rows = this.db.all<unknown>(
      `SELECT revision_id, cognition_id FROM app_cognition_fts
       WHERE ${conditions.join(' AND ')}
       ORDER BY ${ranked ? 'rank' : 'revision_id'} LIMIT ?`,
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
    this.db.run('DELETE FROM app_cognition_fts WHERE revision_id = ?', revisionId);
  }

  private refreshWatermark(nowMs: number): void {
    const counts = this.db.get<{ pending: number; processing: number; failed: number; latest: number }>(
      `SELECT COALESCE(SUM(status = 'pending'), 0) AS pending,
              COALESCE(SUM(status = 'processing'), 0) AS processing,
              COALESCE(SUM(status = 'failed'), 0) AS failed,
              COALESCE(MAX(owner_watermark), 0) AS latest
       FROM app_cognition_fts_work_receipts`,
    );
    const firstIncomplete = this.db.get<{ watermark: number | null }>(
      `SELECT MIN(owner_watermark) AS watermark
       FROM app_cognition_fts_work_receipts WHERE status != 'done'`,
    )?.watermark ?? null;
    const applied = firstIncomplete === null ? (counts?.latest ?? 0) : Math.max(0, firstIncomplete - 1);
    const readiness = (counts?.failed ?? 0) > 0
      ? 'FAILED'
      : (counts?.pending ?? 0) > 0 || (counts?.processing ?? 0) > 0
        ? 'UPDATING'
        : 'CURRENT';
    this.db.run(
      `UPDATE app_cognition_fts_watermark
       SET owner_watermark = ?, readiness = ?, updated_at_ms = ? WHERE metadata_id = 1`,
      applied,
      readiness,
      nowMs,
    );
  }
}
