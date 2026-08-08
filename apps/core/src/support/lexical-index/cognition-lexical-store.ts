import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type {
  CognitionLexicalReceiptSink,
  CognitionRelationCandidate,
  CognitionRelationCandidateQuery,
} from '../../modules/cognition/cognition-contract.js';

/**
 * The SQLite store of the Support-owned lexical projection (F1-06). It only
 * touches app_cognition_fts* state: the rebuildable FTS5 index, its watermark
 * and the owner-local work receipts. The index is never a second Cognition
 * truth — it stores only what the canonical Cognition commit handed over
 * through content-free receipts, and every candidate consumer re-judges
 * eligibility against the cg_* owner truth.
 */

export class CognitionLexicalStoreCorrupt extends Error {
  readonly code = 'COGNITION_LEXICAL_STORE_CORRUPT';

  constructor() {
    super('The lexical projection store is missing or invalid');
    this.name = 'CognitionLexicalStoreCorrupt';
  }
}

export interface LexicalReceiptClaim {
  readonly receiptSeq: number;
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly supersedesRevisionId: string | null;
  readonly claimToken: string;
  readonly claimedAtMs: number;
  readonly leaseUntilMs: number;
  readonly attemptCount: number;
}

export interface LexicalProjectionStatus {
  readonly pendingReceipts: number;
  readonly processingReceipts: number;
  readonly failedReceipts: number;
  readonly appliedReceiptSeq: number;
  readonly latestWrittenReceiptSeq: number;
  /**
   * The one projection-current invariant shared by every FTS consumer. A
   * claimed batch is not current until every row is durably complete, even if
   * a later receipt temporarily advances the numeric watermark.
   */
  readonly isCurrent: boolean;
}

const CandidateRowSchema = z
  .object({
    revision_id: z.string().min(1),
    cognition_id: z.string().min(1),
  })
  .strict();

/** One FTS5 phrase query: the whole statement, quotes escaped, never raw MATCH syntax. */
function phraseQuery(text: string): string {
  return `"${text.replaceAll('"', '""')}"`;
}

export class SqliteCognitionLexicalStore implements CognitionLexicalReceiptSink {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  /** Written inside the canonical Cognition commit transaction (content-free). */
  recordProjectionWork(input: {
    readonly revisionId: string;
    readonly cognitionId: string;
    readonly supersedesRevisionId: string | null;
    readonly createdAtMs: number;
  }): void {
    // One receipt per revision, ever; a repeated canonical commit for the
    // same revision is idempotent here.
    this.db.run(
      `INSERT OR IGNORE INTO app_cognition_fts_work_receipts
         (revision_id, cognition_id, supersedes_revision_id, status, created_at_ms)
       VALUES (?, ?, ?, 'pending', ?)`,
      input.revisionId,
      input.cognitionId,
      input.supersedesRevisionId,
      input.createdAtMs,
    );
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): LexicalReceiptClaim[] {
    const due = this.db.all<{ receipt_seq: number }>(
      `SELECT receipt_seq FROM app_cognition_fts_work_receipts
       WHERE status = 'pending' AND COALESCE(next_run_at_ms, created_at_ms) <= ?
       ORDER BY receipt_seq
       LIMIT ?`,
      nowMs,
      limit,
    );
    const claims: LexicalReceiptClaim[] = [];
    for (const { receipt_seq: receiptSeq } of due) {
      const claimToken = randomUUID();
      const claimedAtMs = Date.now();
      const leaseUntilMs = claimedAtMs + leaseMs;
      const claimed = this.db.run(
        `UPDATE app_cognition_fts_work_receipts
         SET status = 'processing', claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?
         WHERE receipt_seq = ? AND status = 'pending'`,
        claimToken,
        claimedAtMs,
        leaseUntilMs,
        receiptSeq,
      );
      if (claimed.changes !== 1) {
        continue;
      }
      const row = this.db.get<{
        revision_id: string;
        cognition_id: string;
        supersedes_revision_id: string | null;
        attempt_count: number;
      }>(
        `SELECT revision_id, cognition_id, supersedes_revision_id, attempt_count
         FROM app_cognition_fts_work_receipts WHERE receipt_seq = ?`,
        receiptSeq,
      );
      if (row === undefined) {
        throw new CognitionLexicalStoreCorrupt();
      }
      claims.push({
        receiptSeq,
        revisionId: row.revision_id,
        cognitionId: row.cognition_id,
        supersedesRevisionId: row.supersedes_revision_id,
        claimToken,
        claimedAtMs,
        leaseUntilMs,
        attemptCount: row.attempt_count,
      });
    }
    return claims;
  }

  /** The claimed row, re-read by the worker (the claim carries no business state). */
  claimedReceipt(receiptSeq: number): LexicalReceiptClaim | null {
    const row = this.db.get<{
      receipt_seq: number;
      revision_id: string;
      cognition_id: string;
      supersedes_revision_id: string | null;
      claim_token: string | null;
      claimed_at_ms: number | null;
      lease_until_ms: number | null;
      attempt_count: number;
      status: string;
    }>(
      `SELECT receipt_seq, revision_id, cognition_id, supersedes_revision_id, claim_token,
              claimed_at_ms, lease_until_ms, attempt_count, status
       FROM app_cognition_fts_work_receipts WHERE receipt_seq = ?`,
      receiptSeq,
    );
    if (row === undefined || row.status !== 'processing') {
      return null;
    }
    if (row.claim_token === null || row.claimed_at_ms === null || row.lease_until_ms === null) {
      throw new CognitionLexicalStoreCorrupt();
    }
    return {
      receiptSeq: row.receipt_seq,
      revisionId: row.revision_id,
      cognitionId: row.cognition_id,
      supersedesRevisionId: row.supersedes_revision_id,
      claimToken: row.claim_token,
      claimedAtMs: row.claimed_at_ms,
      leaseUntilMs: row.lease_until_ms,
      attemptCount: row.attempt_count,
    };
  }

  renewClaim(receiptSeq: number, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE app_cognition_fts_work_receipts SET lease_until_ms = ?
         WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
        leaseUntilMs,
        receiptSeq,
        claimToken,
      ).changes === 1
    );
  }

  /** Applies the index mutation and completes the claim in one transaction. */
  completeClaim(
    claim: LexicalReceiptClaim,
    entry: {
      readonly statement: string;
      readonly type: string;
      readonly effectiveScope: 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';
      readonly scopeProjectId: string;
      readonly scopeAgentRegistrationId: string | null;
    } | null,
    appliedAtMs: number,
  ): void {
    this.db.transaction(() => {
      if (claim.supersedesRevisionId !== null) {
        this.deleteEntry(claim.supersedesRevisionId);
      }
      if (entry === null) {
        // The owner excluded this revision (withdrawn, deleted or barriered):
        // the projection drops any stale row instead of resurrecting it.
        this.deleteEntry(claim.revisionId);
      } else {
        this.deleteEntry(claim.revisionId);
        this.db.run(
          `INSERT INTO app_cognition_fts
             (statement, revision_id, cognition_id, type, effective_scope, scope_project_id, scope_agent_registration_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          entry.statement,
          claim.revisionId,
          claim.cognitionId,
          entry.type,
          entry.effectiveScope,
          entry.scopeProjectId,
          entry.scopeAgentRegistrationId,
        );
      }
      const completed = this.db.run(
        `UPDATE app_cognition_fts_work_receipts
         SET status = 'done', applied_at_ms = ?, claim_token = NULL,
             claimed_at_ms = NULL, lease_until_ms = NULL, next_run_at_ms = NULL
         WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
        appliedAtMs,
        claim.receiptSeq,
        claim.claimToken,
      );
      if (completed.changes !== 1) {
        throw new CognitionLexicalStoreCorrupt();
      }
      this.advanceWatermark(appliedAtMs);
    });
  }

  failClaimRetry(
    receiptSeq: number,
    claimToken: string,
    input: { errorCode: string; nextRunAtMs: number; attemptCount: number },
  ): void {
    const failed = this.db.run(
      `UPDATE app_cognition_fts_work_receipts
       SET status = 'pending', claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
           attempt_count = ?, next_run_at_ms = ?, last_error_code = ?
       WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
      input.attemptCount,
      input.nextRunAtMs,
      input.errorCode,
      receiptSeq,
      claimToken,
    );
    if (failed.changes !== 1) {
      throw new CognitionLexicalStoreCorrupt();
    }
  }

  failClaimTerminal(receiptSeq: number, claimToken: string, errorCode: string): void {
    const failed = this.db.run(
      `UPDATE app_cognition_fts_work_receipts
       SET status = 'failed', claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
           last_error_code = ?, next_run_at_ms = NULL
       WHERE receipt_seq = ? AND claim_token = ? AND status = 'processing'`,
      errorCode,
      receiptSeq,
      claimToken,
    );
    if (failed.changes !== 1) {
      throw new CognitionLexicalStoreCorrupt();
    }
  }

  /** Restart-only recovery: expired processing leases become pending again. */
  recoverExpiredClaims(nowMs: number, errorCode: string): number {
    return this.db.run(
      `UPDATE app_cognition_fts_work_receipts
       SET status = 'pending', claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
           next_run_at_ms = ?, last_error_code = ?
       WHERE status = 'processing' AND lease_until_ms <= ?`,
      nowMs,
      errorCode,
      nowMs,
    ).changes;
  }

  /** The projection lag facts the candidate port and Diagnostics read. */
  projectionStatus(): LexicalProjectionStatus {
    const counts = this.db.get<{
      pending: number;
      processing: number;
      failed: number;
      latest_written_receipt_seq: number;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
         COALESCE(MAX(receipt_seq), 0) AS latest_written_receipt_seq
       FROM app_cognition_fts_work_receipts`,
    );
    const watermark = this.db.get<{ applied_receipt_seq: number }>(
      'SELECT applied_receipt_seq FROM app_cognition_fts_watermark WHERE watermark_id = 1',
    );
    if (watermark === undefined) {
      throw new CognitionLexicalStoreCorrupt();
    }
    const pendingReceipts = counts?.pending ?? 0;
    const processingReceipts = counts?.processing ?? 0;
    const failedReceipts = counts?.failed ?? 0;
    const latestWrittenReceiptSeq = counts?.latest_written_receipt_seq ?? 0;
    const appliedReceiptSeq = watermark.applied_receipt_seq;
    return {
      pendingReceipts,
      processingReceipts,
      failedReceipts,
      appliedReceiptSeq,
      latestWrittenReceiptSeq,
      isCurrent:
        pendingReceipts === 0 &&
        processingReceipts === 0 &&
        failedReceipts === 0 &&
        appliedReceiptSeq === latestWrittenReceiptSeq,
    };
  }

  /** The bounded candidate query (≤ limit rows) over the live index. */
  searchCandidates(
    query: CognitionRelationCandidateQuery,
  ): readonly CognitionRelationCandidate[] {
    const statement = query.statement.trim();
    if (statement.length === 0 || query.limit < 1) {
      return [];
    }
    // Project scope is exact while USER_GLOBAL is deliberately visible across
    // Projects. The Agent clause is exact for the
    // dedupe close and the project-wide ∪ own-Agent union for the request
    // recall; a null query Agent only ever matches project-wide rows. The
    // type clause drops only for the request-time recall (type not judged).
    const conditions = [
      'app_cognition_fts MATCH ?',
      "(scope_project_id = ? OR effective_scope = 'USER_GLOBAL')",
    ];
    const parameters: Array<string | number> = [phraseQuery(statement), query.scopeProjectId];
    if (query.type !== null) {
      conditions.push('type = ?');
      parameters.push(query.type);
    }
    if (query.scopeAgentRegistrationId === null) {
      conditions.push('scope_agent_registration_id IS NULL');
    } else if (query.scopeMatch === 'EXACT') {
      conditions.push('scope_agent_registration_id = ?');
      parameters.push(query.scopeAgentRegistrationId);
    } else {
      conditions.push('(scope_agent_registration_id IS NULL OR scope_agent_registration_id = ?)');
      parameters.push(query.scopeAgentRegistrationId);
    }
    const rows = this.db.all<unknown>(
      `SELECT revision_id, cognition_id FROM app_cognition_fts
       WHERE ${conditions.join(' AND ')}
       ORDER BY rank LIMIT ?`,
      ...parameters,
      query.limit,
    );
    return rows.map((row) => {
      const parsed = CandidateRowSchema.safeParse(row);
      if (!parsed.success) {
        throw new CognitionLexicalStoreCorrupt();
      }
      return { revisionId: parsed.data.revision_id, cognitionId: parsed.data.cognition_id };
    });
  }

  searchContextCandidates(input: {
    readonly terms: readonly string[];
    readonly projectId: string;
    readonly agentRegistrationId: string;
    readonly limit: number;
  }): readonly CognitionRelationCandidate[] {
    if (input.limit < 1) {
      return [];
    }
    const conditions = [
      "(scope_project_id = ? OR effective_scope = 'USER_GLOBAL')",
      '(scope_agent_registration_id IS NULL OR scope_agent_registration_id = ?)',
    ];
    const parameters: Array<string | number> = [input.projectId, input.agentRegistrationId];
    if (input.terms.length > 0) {
      conditions.unshift('app_cognition_fts MATCH ?');
      parameters.unshift(input.terms.map(phraseQuery).join(' OR '));
    } else {
      conditions.push("type IN ('UserDirective', 'UserPreference', 'ProjectDecision')");
    }
    const rows = this.db.all<unknown>(
      `SELECT revision_id, cognition_id FROM app_cognition_fts
       WHERE ${conditions.join(' AND ')}
       ORDER BY ${input.terms.length > 0 ? 'rank' : 'revision_id'} LIMIT ?`,
      ...parameters,
      input.limit,
    );
    return rows.map((row) => {
      const parsed = CandidateRowSchema.safeParse(row);
      if (!parsed.success) {
        throw new CognitionLexicalStoreCorrupt();
      }
      return { revisionId: parsed.data.revision_id, cognitionId: parsed.data.cognition_id };
    });
  }

  /** The highest receipt sequence canonical commits have written (0 when none). */
  writtenWatermark(): number {
    return (
      this.db.get<{ watermark: number }>(
        'SELECT COALESCE(MAX(receipt_seq), 0) AS watermark FROM app_cognition_fts_work_receipts',
      )?.watermark ?? 0
    );
  }

  /** Immediate exclusion of revisions whose basis belonged to a deleted Source. */
  deleteEntriesForRevisions(revisionIds: readonly string[]): void {
    for (const revisionId of revisionIds) {
      this.deleteEntry(revisionId);
    }
  }

  /**
   * A full rebuild: the index and every receipt are projection state, so they
   * are dropped and re-enqueued from the owner truth. The worker re-indexes
   * through the normal claim path (which re-checks exclusion, so a rebuild
   * never resurrects).
   */
  rebuild(
    revisions: readonly { readonly revisionId: string; readonly cognitionId: string }[],
    startedAtMs: number,
  ): number {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM app_cognition_fts');
      this.db.run('DELETE FROM app_cognition_fts_work_receipts');
      this.db.run(
        'UPDATE app_cognition_fts_watermark SET applied_receipt_seq = 0, updated_at_ms = ? WHERE watermark_id = 1',
        startedAtMs,
      );
      for (const revision of revisions) {
        this.db.run(
          `INSERT INTO app_cognition_fts_work_receipts
             (revision_id, cognition_id, supersedes_revision_id, status, created_at_ms)
           VALUES (?, ?, NULL, 'pending', ?)`,
          revision.revisionId,
          revision.cognitionId,
          startedAtMs,
        );
      }
      return revisions.length;
    });
  }

  private deleteEntry(revisionId: string): void {
    this.db.run('DELETE FROM app_cognition_fts WHERE revision_id = ?', revisionId);
  }

  private advanceWatermark(nowMs: number): void {
    this.db.run(
      `UPDATE app_cognition_fts_watermark
       SET applied_receipt_seq = COALESCE((
             SELECT MAX(receipt_seq) FROM app_cognition_fts_work_receipts WHERE status = 'done'
           ), 0),
           updated_at_ms = ?
       WHERE watermark_id = 1`,
      nowMs,
    );
  }
}
