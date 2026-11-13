import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import {
  READ_MODEL_SCHEMA_VERSION,
  type ReadModelBatchClaim,
  type ReadModelClaimedReceipt,
  type ReadModelProjectionStatus,
  type ReadModelSpace,
} from './read-model-contract.js';

export interface ReadModelOwnerChangeInput {
  readonly space: ReadModelSpace;
  readonly ownerKind: string;
  readonly ownerObjectId: string;
  readonly dueAtMs: number;
  readonly createdAtMs: number;
  readonly summaryDelta: number;
}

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
  garden: 'GARDEN',
} as const satisfies Record<ReadModelSpace, string>;

interface ReceiptRow {
  projection_kind: string;
  receipt_id: string;
  owner_kind: string;
  owner_object_id: string;
  owner_watermark: number;
  attempt_count: number;
  summary_delta: number;
}

const OWNER_CHANGE_INSERT_BATCH_SIZE = 1_000;

export const READ_MODEL_CLAIM_DUE_SQL = `WITH
  source_head AS (
    SELECT projection_kind, due_at_ms, owner_watermark, receipt_id
    FROM app_projection_work_receipts INDEXED BY app_projection_work_space_due
    WHERE projection_kind = 'SOURCES' AND status = 'pending' AND due_at_ms <= ?
    ORDER BY due_at_ms, owner_watermark, receipt_id LIMIT 1
  ),
  workshop_head AS (
    SELECT projection_kind, due_at_ms, owner_watermark, receipt_id
    FROM app_projection_work_receipts INDEXED BY app_projection_work_space_due
    WHERE projection_kind = 'WORKSHOP' AND status = 'pending' AND due_at_ms <= ?
    ORDER BY due_at_ms, owner_watermark, receipt_id LIMIT 1
  ),
  hive_head AS (
    SELECT projection_kind, due_at_ms, owner_watermark, receipt_id
    FROM app_projection_work_receipts INDEXED BY app_projection_work_space_due
    WHERE projection_kind = 'HIVE' AND status = 'pending' AND due_at_ms <= ?
    ORDER BY due_at_ms, owner_watermark, receipt_id LIMIT 1
  ),
  garden_head AS (
    SELECT projection_kind, due_at_ms, owner_watermark, receipt_id
    FROM app_projection_work_receipts INDEXED BY app_projection_work_space_due
    WHERE projection_kind = 'GARDEN' AND status = 'pending' AND due_at_ms <= ?
    ORDER BY due_at_ms, owner_watermark, receipt_id LIMIT 1
  ),
  due_space AS MATERIALIZED (
    SELECT * FROM source_head
    UNION ALL SELECT * FROM workshop_head
    UNION ALL SELECT * FROM hive_head
    UNION ALL SELECT * FROM garden_head
    ORDER BY due_at_ms, owner_watermark, receipt_id, projection_kind LIMIT 1
  )
UPDATE app_projection_work_receipts
  SET status = 'processing', claim_token = ?, lease_until_ms = ?
  WHERE rowid IN (
    SELECT rowid FROM app_projection_work_receipts INDEXED BY app_projection_work_space_due
    WHERE projection_kind = (SELECT projection_kind FROM due_space)
      AND status = 'pending' AND due_at_ms <= ?
    ORDER BY due_at_ms, owner_watermark, receipt_id
    LIMIT COALESCE(CASE (SELECT projection_kind FROM due_space)
      WHEN 'SOURCES' THEN ? WHEN 'WORKSHOP' THEN ? WHEN 'HIVE' THEN ?
      WHEN 'GARDEN' THEN ? END, 0)
  )
  RETURNING projection_kind, receipt_id, owner_kind, owner_object_id,
            owner_watermark, attempt_count, summary_delta`;

export const READ_MODEL_FIRST_UNFINISHED_SQL = `SELECT owner_watermark
  FROM app_projection_work_receipts INDEXED BY app_projection_work_watermark
  WHERE projection_kind = ? AND owner_watermark > ? AND status <> 'done'
  ORDER BY owner_watermark LIMIT 1`;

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
        input.space !== space ||
        input.ownerKind.length === 0 ||
        input.ownerObjectId.length === 0 ||
        !Number.isSafeInteger(input.dueAtMs) ||
        !Number.isSafeInteger(input.createdAtMs) ||
        !Number.isSafeInteger(input.summaryDelta) ||
        Math.abs(input.summaryDelta) > 1 ||
        (input.summaryDelta !== 0 && (input.space !== 'sources' || input.ownerKind !== 'SOURCE')) ||
        (input.dueAtMs > input.createdAtMs && !['garden', 'hive'].includes(input.space))
      )
        throw new ReadModelStoreCorrupt();
      latestCreatedAtMs = Math.max(latestCreatedAtMs, input.createdAtMs);
    }
    return this.db.transaction(() => {
      const pendingCount = inputs.reduce((count, input) => count + Number(input.dueAtMs <= input.createdAtMs), 0);
      const reserved = this.db.get<{ latest: number }>(
        `UPDATE app_projection_watermarks
         SET latest_written_owner_watermark = latest_written_owner_watermark + ?,
             backlog_count = backlog_count + ?, pending_count = pending_count + ?,
             readiness = CASE
               WHEN failed_count > 0 THEN 'FAILED'
               WHEN ? > 0 THEN 'UPDATING'
               ELSE readiness END,
             last_error_code = CASE WHEN failed_count > 0 THEN last_error_code ELSE NULL END,
             updated_at_ms = ?
         WHERE projection_kind = ?
         RETURNING latest_written_owner_watermark AS latest`,
        inputs.length,
        pendingCount,
        pendingCount,
        pendingCount,
        latestCreatedAtMs,
        DB_KIND[space],
      );
      if (reserved === undefined) throw new ReadModelStoreCorrupt();
      if (
        this.db.run(
          `UPDATE app_display_cache_epochs SET epoch = epoch + ?, updated_at_ms = ?
         WHERE space_kind = ?`,
          Number(pendingCount > 0),
          latestCreatedAtMs,
          DB_KIND[space],
        ).changes !== 1
      )
        throw new ReadModelStoreCorrupt();
      const firstWatermark = reserved.latest - inputs.length + 1;
      const receiptIds: string[] = [];
      for (let offset = 0; offset < inputs.length; offset += OWNER_CHANGE_INSERT_BATCH_SIZE) {
        const rows = inputs.slice(offset, offset + OWNER_CHANGE_INSERT_BATCH_SIZE).map((input, index) => {
          const ownerWatermark = firstWatermark + offset + index;
          const receiptId = `${space}:${ownerWatermark}`;
          receiptIds.push(receiptId);
          return {
            ...input,
            receiptId,
            ownerWatermark,
            status: input.dueAtMs <= input.createdAtMs ? 'pending' : 'scheduled',
          };
        });
        const changed = this.db.run(
          `INSERT INTO app_projection_work_receipts (
             projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
             status, due_at_ms, created_at_ms, summary_delta
           )
           SELECT ?, json_extract(value, '$.receiptId'), json_extract(value, '$.ownerKind'),
                  json_extract(value, '$.ownerObjectId'), json_extract(value, '$.ownerWatermark'),
                  json_extract(value, '$.status'), json_extract(value, '$.dueAtMs'),
                  json_extract(value, '$.createdAtMs'), json_extract(value, '$.summaryDelta')
           FROM json_each(?)`,
          DB_KIND[space],
          JSON.stringify(rows),
        ).changes;
        if (changed !== rows.length) throw new ReadModelStoreCorrupt();
      }
      return receiptIds;
    });
  }

  claimDue(nowMs: number, receiptLimits: Readonly<Record<ReadModelSpace, number>>, leaseMs: number): ReadModelBatchClaim | null {
    if (Object.values(receiptLimits).some((limit) => !Number.isSafeInteger(limit) || limit < 1)) {
      throw new ReadModelStoreCorrupt();
    }
    const claimToken = randomUUID();
    return this.db.transaction(() => {
      this.promoteScheduled(nowMs, receiptLimits);
      const rows = this.db.all<ReceiptRow>(
        READ_MODEL_CLAIM_DUE_SQL,
        nowMs,
        nowMs,
        nowMs,
        nowMs,
        claimToken,
        nowMs + leaseMs,
        nowMs,
        receiptLimits.sources,
        receiptLimits.workshop,
        receiptLimits.hive,
        receiptLimits.garden,
      );
      if (rows.length === 0) return null;
      const projectionKind = rows[0]!.projection_kind;
      if (rows.some((row) => row.projection_kind !== projectionKind)) {
        throw new ReadModelStoreCorrupt();
      }
      const space = this.spaceOf(projectionKind);
      const receipts = rows.map((row) => this.receiptOf(row, space)).sort((left, right) => left.ownerWatermark - right.ownerWatermark);
      const count = receipts.length;
      if (
        this.db.run(
          `UPDATE app_projection_watermarks
         SET pending_count = pending_count - ?, processing_count = processing_count + ?,
             readiness = CASE WHEN failed_count > 0 THEN 'FAILED' ELSE 'UPDATING' END,
             updated_at_ms = ?
         WHERE projection_kind = ? AND pending_count >= ?`,
          count,
          count,
          nowMs,
          projectionKind,
          count,
        ).changes !== 1
      )
        throw new ReadModelStoreCorrupt();
      return {
        claimToken,
        receipts,
      };
    });
  }

  renewBatch(claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE app_projection_work_receipts SET lease_until_ms = ?
       WHERE claim_token = ? AND status = 'processing'`,
        leaseUntilMs,
        claimToken,
      ).changes > 0
    );
  }

  completeBatch(claim: ReadModelBatchClaim, appliedAtMs: number, apply: (receipts: readonly ReadModelClaimedReceipt[]) => void): void {
    this.db.transaction(() => {
      apply(claim.receipts);
      const completed = this.db.run(
        `UPDATE app_projection_work_receipts
         SET status = 'done', applied_at_ms = ?, claim_token = NULL,
             lease_until_ms = NULL, last_error_code = NULL
         WHERE claim_token = ? AND status = 'processing'`,
        appliedAtMs,
        claim.claimToken,
      ).changes;
      if (completed !== claim.receipts.length) throw new ReadModelStoreCorrupt();
      for (const [space, count] of this.countBySpace(claim.receipts)) {
        const summaryDelta = claim.receipts.reduce((total, receipt) => total + (receipt.space === space ? receipt.summaryDelta : 0), 0);
        if (
          this.db.run(
            `UPDATE app_projection_watermarks
           SET backlog_count = backlog_count - ?, processing_count = processing_count - ?,
               garden_source_count = garden_source_count + ?,
               readiness = CASE
                 WHEN failed_count > 0 THEN 'FAILED'
                 WHEN backlog_count = ? AND NOT EXISTS (
                   SELECT 1 FROM app_projection_work_receipts
                   WHERE projection_kind = ? AND status = 'scheduled' AND due_at_ms <= ?
                 ) THEN 'CURRENT' ELSE 'UPDATING' END,
               last_error_code = CASE WHEN failed_count > 0 THEN last_error_code ELSE NULL END,
               updated_at_ms = ?
           WHERE projection_kind = ? AND backlog_count >= ? AND processing_count >= ?`,
            count,
            count,
            summaryDelta,
            count,
            DB_KIND[space],
            appliedAtMs,
            appliedAtMs,
            DB_KIND[space],
            count,
            count,
          ).changes !== 1
        )
          throw new ReadModelStoreCorrupt();
        this.advanceAppliedWatermark(space);
        if (
          space === 'hive' &&
          this.db.run(
            `UPDATE app_display_cache_epochs SET epoch = epoch + 1, updated_at_ms = ?
             WHERE space_kind = 'HIVE'`,
            appliedAtMs,
          ).changes !== 1
        )
          throw new ReadModelStoreCorrupt();
      }
    });
  }

  failBatchRetry(claim: ReadModelBatchClaim, input: { errorCode: string; nextRunAtMs: number }): void {
    this.db.transaction(() => {
      if (
        this.db.run(
          `UPDATE app_projection_work_receipts
         SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
             attempt_count = attempt_count + 1, due_at_ms = ?, last_error_code = ?
         WHERE claim_token = ? AND status = 'processing'`,
          input.nextRunAtMs,
          input.errorCode,
          claim.claimToken,
        ).changes !== claim.receipts.length
      )
        throw new ReadModelStoreCorrupt();
      for (const [space, count] of this.countBySpace(claim.receipts)) {
        if (
          this.db.run(
            `UPDATE app_projection_watermarks
           SET pending_count = pending_count + ?, processing_count = processing_count - ?,
               readiness = CASE WHEN failed_count > 0 THEN 'FAILED' ELSE 'DEGRADED' END,
               last_error_code = ?, updated_at_ms = ?
           WHERE projection_kind = ? AND processing_count >= ?`,
            count,
            count,
            input.errorCode,
            Date.now(),
            DB_KIND[space],
            count,
          ).changes !== 1
        )
          throw new ReadModelStoreCorrupt();
      }
    });
  }

  failBatchTerminal(claim: ReadModelBatchClaim, errorCode: string): void {
    this.db.transaction(() => {
      if (
        this.db.run(
          `UPDATE app_projection_work_receipts
         SET status = 'failed', claim_token = NULL, lease_until_ms = NULL,
             attempt_count = attempt_count + 1, last_error_code = ?
         WHERE claim_token = ? AND status = 'processing'`,
          errorCode,
          claim.claimToken,
        ).changes !== claim.receipts.length
      )
        throw new ReadModelStoreCorrupt();
      for (const [space, count] of this.countBySpace(claim.receipts)) {
        if (
          this.db.run(
            `UPDATE app_projection_watermarks
           SET processing_count = processing_count - ?, failed_count = failed_count + ?,
               readiness = 'FAILED', last_error_code = ?, updated_at_ms = ?
           WHERE projection_kind = ? AND processing_count >= ?`,
            count,
            count,
            errorCode,
            Date.now(),
            DB_KIND[space],
            count,
          ).changes !== 1
        )
          throw new ReadModelStoreCorrupt();
      }
    });
  }

  recoverExpiredClaims(nowMs: number, maxAttempts: number): number {
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new ReadModelStoreCorrupt();
    return this.db.transaction(() => {
      const rows = this.db.all<{ projection_kind: string; status: 'pending' | 'failed' }>(
        `UPDATE app_projection_work_receipts
         SET status = CASE WHEN attempt_count + 1 >= ? THEN 'failed' ELSE 'pending' END,
             claim_token = NULL, lease_until_ms = NULL,
             attempt_count = attempt_count + 1, due_at_ms = ?,
             last_error_code = 'PROJECTION_LEASE_EXPIRED'
         WHERE status = 'processing' AND lease_until_ms <= ?
         RETURNING projection_kind, status`,
        maxAttempts,
        nowMs,
        nowMs,
      );
      const recovered = rows
        .filter((row) => row.status === 'pending')
        .map((row) => ({
          space: this.spaceOf(row.projection_kind),
        }));
      const terminal = rows
        .filter((row) => row.status === 'failed')
        .map((row) => ({
          space: this.spaceOf(row.projection_kind),
        }));
      const recoveredBySpace = this.countBySpace(recovered);
      const terminalBySpace = this.countBySpace(terminal);
      const spaces = new Set([...recoveredBySpace.keys(), ...terminalBySpace.keys()]);
      for (const space of spaces) {
        const pending = recoveredBySpace.get(space) ?? 0;
        const failed = terminalBySpace.get(space) ?? 0;
        const count = pending + failed;
        if (
          this.db.run(
            `UPDATE app_projection_watermarks
           SET pending_count = pending_count + ?, processing_count = processing_count - ?,
               failed_count = failed_count + ?,
               readiness = CASE WHEN failed_count + ? > 0 THEN 'FAILED' ELSE 'DEGRADED' END,
               last_error_code = 'PROJECTION_LEASE_EXPIRED', updated_at_ms = ?
           WHERE projection_kind = ? AND processing_count >= ?`,
            pending,
            count,
            failed,
            failed,
            nowMs,
            DB_KIND[space],
            count,
          ).changes !== 1
        )
          throw new ReadModelStoreCorrupt();
      }
      return rows.length;
    });
  }

  status(space: ReadModelSpace, nowMs = Date.now()): ReadModelProjectionStatus {
    const row = this.db.get<{
      schema_version: number;
      owner_watermark: number;
      latest_written_owner_watermark: number;
      display_cache_generation: number;
      readiness: ReadModelProjectionStatus['readiness'];
      backlog_count: number;
      due_scheduled_count: number;
      last_error_code: string | null;
    }>(
      `SELECT watermark.schema_version, watermark.owner_watermark,
              watermark.latest_written_owner_watermark,
              cache.epoch AS display_cache_generation,
              watermark.readiness, watermark.backlog_count, watermark.last_error_code,
              (SELECT count(*) FROM app_projection_work_receipts
               WHERE projection_kind = watermark.projection_kind
                 AND status = 'scheduled' AND due_at_ms <= ?) AS due_scheduled_count
       FROM app_projection_watermarks AS watermark
       JOIN app_display_cache_epochs AS cache
         ON cache.space_kind = watermark.projection_kind
       WHERE watermark.projection_kind = ?`,
      nowMs,
      DB_KIND[space],
    );
    if (row === undefined || row.schema_version !== READ_MODEL_SCHEMA_VERSION) {
      throw new ReadModelStoreCorrupt();
    }
    return {
      schemaVersion: row.schema_version,
      ownerWatermark: row.owner_watermark,
      latestWrittenOwnerWatermark: row.latest_written_owner_watermark,
      displayCacheGeneration: row.display_cache_generation,
      readiness: row.readiness === 'CURRENT' && row.due_scheduled_count > 0 ? 'UPDATING' : row.readiness,
      backlogCount: row.backlog_count + row.due_scheduled_count,
      lastErrorCode: row.last_error_code,
    };
  }

  private promoteScheduled(nowMs: number, receiptLimits: Readonly<Record<ReadModelSpace, number>>): void {
    for (const space of ['hive', 'garden'] as const) {
      const projectionKind = DB_KIND[space];
      if (
        this.db.get(
          `SELECT 1 FROM app_projection_work_receipts
           INDEXED BY app_projection_work_scheduled
         WHERE projection_kind = ? AND status = 'scheduled' AND due_at_ms <= ? LIMIT 1`,
          projectionKind,
          nowMs,
        ) === undefined
      )
        continue;
      const count = this.db.run(
        `UPDATE app_projection_work_receipts SET status = 'pending'
         WHERE rowid IN (
           SELECT rowid FROM app_projection_work_receipts
             INDEXED BY app_projection_work_scheduled
           WHERE projection_kind = ? AND status = 'scheduled' AND due_at_ms <= ?
           ORDER BY due_at_ms, owner_watermark, receipt_id LIMIT ?
         )`,
        projectionKind,
        nowMs,
        receiptLimits[space],
      ).changes;
      if (
        count < 1 ||
        this.db.run(
          `UPDATE app_projection_watermarks
         SET backlog_count = backlog_count + ?, pending_count = pending_count + ?,
             readiness = CASE WHEN failed_count > 0 THEN 'FAILED' ELSE 'UPDATING' END,
             updated_at_ms = ?
         WHERE projection_kind = ?`,
          count,
          count,
          nowMs,
          projectionKind,
        ).changes !== 1
      )
        throw new ReadModelStoreCorrupt();
      if (
        this.db.run(
          `UPDATE app_display_cache_epochs SET epoch = epoch + 1, updated_at_ms = ?
         WHERE space_kind = ?`,
          nowMs,
          projectionKind,
        ).changes !== 1
      )
        throw new ReadModelStoreCorrupt();
    }
  }

  private advanceAppliedWatermark(space: ReadModelSpace): void {
    const projectionKind = DB_KIND[space];
    const watermark = this.db.get<{ owner_watermark: number; latest_written_owner_watermark: number }>(
      `SELECT owner_watermark, latest_written_owner_watermark
       FROM app_projection_watermarks WHERE projection_kind = ?`,
      projectionKind,
    );
    if (watermark === undefined) throw new ReadModelStoreCorrupt();
    const unfinished = this.db.get<{ owner_watermark: number }>(READ_MODEL_FIRST_UNFINISHED_SQL, projectionKind, watermark.owner_watermark)?.owner_watermark;
    const next = unfinished === undefined ? watermark.latest_written_owner_watermark : unfinished - 1;
    if (next < watermark.owner_watermark) throw new ReadModelStoreCorrupt();
    this.db.run(`UPDATE app_projection_watermarks SET owner_watermark = ? WHERE projection_kind = ?`, next, projectionKind);
  }

  private receiptOf(row: ReceiptRow | undefined, space: ReadModelSpace): ReadModelClaimedReceipt {
    if (row === undefined) throw new ReadModelStoreCorrupt();
    return {
      receiptId: row.receipt_id,
      space,
      ownerKind: row.owner_kind,
      ownerObjectId: row.owner_object_id,
      ownerWatermark: row.owner_watermark,
      attemptCount: row.attempt_count,
      summaryDelta: row.summary_delta,
    };
  }

  private spaceOf(projectionKind: string): ReadModelSpace {
    const space = (Object.keys(DB_KIND) as ReadModelSpace[]).find((candidate) => DB_KIND[candidate] === projectionKind);
    if (space === undefined) throw new ReadModelStoreCorrupt();
    return space;
  }

  private countBySpace(receipts: readonly Pick<ReadModelClaimedReceipt, 'space'>[]): ReadonlyMap<ReadModelSpace, number> {
    const counts = new Map<ReadModelSpace, number>();
    for (const receipt of receipts) counts.set(receipt.space, (counts.get(receipt.space) ?? 0) + 1);
    return counts;
  }
}
