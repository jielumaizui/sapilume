import { randomUUID } from 'node:crypto';
import {
  type DataLifecycleOwnerGenerations,
  type AgentRunDeletionOperation,
  type DataLifecycleRepository,
  DataLifecycleStateCorrupt,
  type DeletionBarrier,
  type DeletionTerminalFailure,
  type ExportPreview,
  type MaintenanceClaim,
  type DeletionWork,
  type SourceDeletionOperation,
  type SourceDeletionOperationView,
  type SourceDeletionPreview,
  type SourceDeletionPreviewItem,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SqliteAgentRunDeletionStore } from './agent-run-deletion-store.js';
import { SqliteDataLifecycleExportRepository } from './data-lifecycle-export-repository.js';
import { type DataLifecycleWorkRow, deletionWorkFromRow } from './data-lifecycle-work-mapper.js';
import { SqliteDataUseGrantRepository } from './data-use-grant-repository.js';
import type { SqliteDatabase } from './database.js';

interface OperationViewRow {
  operation_id: string;
  operation_kind: string;
  source_id: string | null;
  deletion_generation: number | null;
  source_generation: number | null;
  status: string;
  participant_name: string | null;
  last_error_code: string | null;
  attempts: number | null;
}

interface PreviewRow {
  preview_id: string;
  request_id: string;
  user_id: string;
  source_id: string;
  source_display_name: string | null;
  source_generation: number;
  deletion_generation: number;
  cognition_watermark: number;
  current_head_digest: string;
  candidate_digest: string;
  candidate_count: number;
  candidate_bytes: number;
  delete_count: number;
  degrade_count: number;
  keep_count: number;
  status: string;
  created_at_ms: number;
  expires_at_ms: number;
  confirmed_at_ms: number | null;
  lifecycle_operation_id: string | null;
}

const WORK_SELECT = `SELECT operation.operation_id, participant.participant_name,
       participant.attempts, operation.operation_kind, operation.source_id,
       operation.deletion_generation, operation.source_generation, operation.target_key,
       operation.agent_run_id, operation.request_fingerprint, operation.status
  FROM dl_lifecycle_participant_results AS participant
  JOIN dl_lifecycle_operations AS operation ON operation.operation_id = participant.operation_id`;

const VIEW_SELECT = `SELECT operation.operation_id, operation.operation_kind, operation.source_id,
       operation.deletion_generation, operation.source_generation, operation.status,
       failed.participant_name, failed.last_error_code, failed.attempts
  FROM dl_lifecycle_operations AS operation
  LEFT JOIN dl_lifecycle_participant_results AS failed
    ON failed.operation_id = operation.operation_id AND failed.status = 'failed'`;

const PREVIEW_SELECT = `SELECT preview_id, request_id, user_id, source_id, source_display_name,
       source_generation, deletion_generation, cognition_watermark,
       current_head_digest, candidate_digest, candidate_count, candidate_bytes,
       delete_count, degrade_count, keep_count,
       status, created_at_ms, expires_at_ms, confirmed_at_ms, lifecycle_operation_id
  FROM dl_source_deletion_previews`;

const PREVIEW_ITEM_INSERT_BATCH_SIZE = 1_000;

/** SQLite adapter for the global DataLifecycle owner; it only accesses dl_* tables. */
export class SqliteDataLifecycleRepository extends SqliteDataUseGrantRepository implements DataLifecycleRepository {
  private readonly agentRunDeletions: SqliteAgentRunDeletionStore;
  private readonly exportPreviews: SqliteDataLifecycleExportRepository;

  constructor(db: SqliteDatabase, readModels: ReadModelStore) {
    super(db, readModels);
    this.agentRunDeletions = new SqliteAgentRunDeletionStore(db);
    this.exportPreviews = new SqliteDataLifecycleExportRepository(db);
  }

  insertExportPreview(preview: ExportPreview): void {
    this.exportPreviews.insertExportPreview(preview);
  }

  findExportPreview(previewId: string): ExportPreview | null {
    return this.exportPreviews.findExportPreview(previewId);
  }

  findExportPreviewByRequest(userId: string, requestId: string): ExportPreview | null {
    return this.exportPreviews.findExportPreviewByRequest(userId, requestId);
  }

  confirmExportPreview(previewId: string, operationId: string, nowMs: number): boolean {
    return this.exportPreviews.confirmExportPreview(previewId, operationId, nowMs);
  }

  maintainExportPreviews(nowMs: number, deleteBeforeMs: number, limit: number): number {
    return this.exportPreviews.maintainExportPreviews(nowMs, deleteBeforeMs, limit);
  }

  getDeletionGeneration(sourceId: string): number {
    return (
      this.db.get<{ generation: number }>(
        `SELECT generation FROM dl_deletion_generations
       WHERE target_type = 'source' AND target_key = ?`,
        sourceId,
      )?.generation ?? 0
    );
  }

  getAgentRunDeletionGeneration(runKey: string): number {
    return this.agentRunDeletions.generation(runKey);
  }

  bumpAgentRunDeletionGeneration(runKey: string, nowMs: number): number {
    return this.agentRunDeletions.bumpGeneration(runKey, nowMs);
  }

  latestAgentRunTombstone(runKey: string): { readonly generation: number } | null {
    return this.agentRunDeletions.latestTombstone(runKey);
  }

  findAgentRunDeletion(operationId: string): AgentRunDeletionOperation | null {
    return this.agentRunDeletions.find(operationId);
  }

  findAgentRunDeletionByRunId(runId: string): AgentRunDeletionOperation | null {
    return this.agentRunDeletions.findByRunId(runId);
  }

  createAgentRunDeletion(input: AgentRunDeletionOperation & { readonly participantNames: readonly string[]; readonly nowMs: number }): void {
    this.agentRunDeletions.create(input);
  }

  ownerGenerations(): DataLifecycleOwnerGenerations {
    const row = this.db.get<{
      permission_generation: number;
      deletion_generation: number;
    }>(
      `SELECT permission_generation, deletion_generation
       FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
    );
    if (
      row === undefined ||
      !Number.isSafeInteger(row.permission_generation) ||
      row.permission_generation < 0 ||
      !Number.isSafeInteger(row.deletion_generation) ||
      row.deletion_generation < 0
    )
      throw new DataLifecycleStateCorrupt();
    return {
      permissionGeneration: row.permission_generation,
      deletionGeneration: row.deletion_generation,
    };
  }

  bumpDeletionGeneration(sourceId: string, nowMs: number): number {
    this.db.run(
      `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 1, ?)
       ON CONFLICT(target_type, target_key) DO UPDATE SET
         generation = generation + 1,
         updated_at_ms = excluded.updated_at_ms`,
      sourceId,
      nowMs,
    );
    if (
      this.db.run(
        `UPDATE dl_owner_generation_watermarks
       SET deletion_generation = deletion_generation + 1, updated_at_ms = ?
       WHERE metadata_id = 1`,
        nowMs,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
    const generation = this.getDeletionGeneration(sourceId);
    if (generation < 1) throw new DataLifecycleStateCorrupt();
    return generation;
  }

  latestSourceTombstone(sourceId: string): DeletionBarrier | null {
    const row = this.db.get<{ generation: number; source_generation: number | null }>(
      `SELECT generation, source_generation FROM dl_deletion_tombstones
       WHERE target_type = 'source' AND target_key = ?`,
      sourceId,
    );
    if (row === undefined) return null;
    if (row.source_generation === null) throw new DataLifecycleStateCorrupt();
    return { generation: row.generation, sourceGeneration: row.source_generation };
  }

  insertSourceTombstone(input: { sourceId: string; generation: number; sourceGeneration: number; nowMs: number }): void {
    if (
      this.db.run(
        `INSERT INTO dl_deletion_tombstones (
         tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms
       ) VALUES (?, 'source', ?, ?, ?, ?, ?)`,
        randomUUID(),
        input.sourceId,
        input.generation,
        input.sourceGeneration,
        input.sourceId,
        input.nowMs,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
  }

  createSourceDeletion(
    input: SourceDeletionOperation & {
      participantNames: readonly string[];
      nowMs: number;
    },
  ): void {
    if (input.participantNames.length === 0) throw new DataLifecycleStateCorrupt();
    if (
      this.db.run(
        `INSERT INTO dl_lifecycle_operations (
         operation_id, operation_kind, target_type, target_key, source_id,
         deletion_generation, source_generation, status, created_at_ms
       ) VALUES (?, ?, 'source', ?, ?, ?, ?, 'WAITING', ?)`,
        input.operationId,
        input.operationKind,
        input.sourceId,
        input.sourceId,
        input.deletionGeneration,
        input.sourceGeneration,
        input.nowMs,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
    input.participantNames.forEach((participantName, participantOrder) => {
      if (
        this.db.run(
          `INSERT INTO dl_lifecycle_participant_results (
           operation_id, participant_name, participant_order, status, attempts, due_at_ms
         ) VALUES (?, ?, ?, 'pending', 0, ?)`,
          input.operationId,
          participantName,
          participantOrder,
          input.nowMs,
        ).changes !== 1
      )
        throw new DataLifecycleStateCorrupt();
    });
  }

  insertSourceDeletionPreview(preview: SourceDeletionPreview, items: readonly SourceDeletionPreviewItem[]): void {
    if (items.length !== preview.candidateCount) throw new DataLifecycleStateCorrupt();
    this.db.transaction(() => {
      if (
        this.db.run(
          `INSERT INTO dl_source_deletion_previews (
           preview_id, request_id, user_id, source_id, source_display_name, mode, source_generation,
           deletion_generation, cognition_watermark, current_head_digest, candidate_digest,
           candidate_count, candidate_bytes, delete_count, degrade_count, keep_count,
           status, created_at_ms, expires_at_ms,
           confirmed_at_ms, lifecycle_operation_id
         ) VALUES (?, ?, ?, ?, ?, 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          preview.previewId,
          preview.requestId,
          preview.userId,
          preview.sourceId,
          preview.sourceDisplayName,
          preview.sourceGeneration,
          preview.deletionGeneration,
          preview.cognitionWatermark,
          preview.currentHeadDigest,
          preview.candidateDigest,
          preview.candidateCount,
          preview.candidateBytes,
          preview.deleteCount,
          preview.degradeCount,
          preview.keepCount,
          preview.status,
          preview.createdAtMs,
          preview.expiresAtMs,
          preview.confirmedAtMs,
          preview.lifecycleOperationId,
        ).changes !== 1
      )
        throw new DataLifecycleStateCorrupt();
      for (let offset = 0; offset < items.length; offset += PREVIEW_ITEM_INSERT_BATCH_SIZE) {
        const batch = items.slice(offset, offset + PREVIEW_ITEM_INSERT_BATCH_SIZE);
        const changed = this.db.run(
          `INSERT INTO dl_source_deletion_preview_items (
             preview_id, ordinal, cognition_id, current_revision_id, cognition_type,
             statement_excerpt, action, provenance_health, basis_count
           )
           SELECT ?, json_extract(value, '$.ordinal'), json_extract(value, '$.cognitionId'),
                  json_extract(value, '$.currentRevisionId'), json_extract(value, '$.cognitionType'),
                  json_extract(value, '$.statementExcerpt'), 'RETRACT',
                  json_extract(value, '$.provenanceHealth'), json_extract(value, '$.basisCount')
           FROM json_each(?)`,
          preview.previewId,
          JSON.stringify(batch),
        ).changes;
        if (changed !== batch.length) throw new DataLifecycleStateCorrupt();
      }
    });
  }

  findSourceDeletionPreview(previewId: string): SourceDeletionPreview | null {
    const row = this.db.get<PreviewRow>(`${PREVIEW_SELECT} WHERE preview_id = ?`, previewId);
    return row === undefined ? null : toPreview(row);
  }

  findSourceDeletionPreviewByRequest(userId: string, requestId: string): SourceDeletionPreview | null {
    const row = this.db.get<PreviewRow>(`${PREVIEW_SELECT} WHERE user_id = ? AND request_id = ?`, userId, requestId);
    return row === undefined ? null : toPreview(row);
  }

  listSourceDeletionPreviewItems(previewId: string, afterOrdinal: number, limit: number): readonly SourceDeletionPreviewItem[] {
    if (!Number.isSafeInteger(afterOrdinal) || afterOrdinal < -1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 101) {
      throw new DataLifecycleStateCorrupt();
    }
    return this.db
      .all<{
        ordinal: number;
        cognition_id: string;
        current_revision_id: string;
        cognition_type: string;
        statement_excerpt: string;
        action: 'RETRACT';
        provenance_health: 'HEALTHY' | 'DEGRADED' | 'MISSING';
        basis_count: number;
      }>(
        `SELECT ordinal, cognition_id, current_revision_id, cognition_type, statement_excerpt,
              action, provenance_health, basis_count
       FROM dl_source_deletion_preview_items
       WHERE preview_id = ? AND ordinal > ? ORDER BY ordinal LIMIT ?`,
        previewId,
        afterOrdinal,
        limit,
      )
      .map((row) => ({
        ordinal: row.ordinal,
        cognitionId: row.cognition_id,
        currentRevisionId: row.current_revision_id,
        cognitionType: row.cognition_type,
        statementExcerpt: row.statement_excerpt,
        action: row.action,
        provenanceHealth: row.provenance_health,
        basisCount: row.basis_count,
      }));
  }

  confirmSourceDeletionPreview(previewId: string, operationId: string, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE dl_source_deletion_previews
       SET status = 'CONFIRMED', confirmed_at_ms = ?, lifecycle_operation_id = ?
       WHERE preview_id = ? AND status = 'ACTIVE' AND expires_at_ms > ?`,
        nowMs,
        operationId,
        previewId,
        nowMs,
      ).changes === 1
    );
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): MaintenanceClaim[] {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new DataLifecycleStateCorrupt();
    return this.db.transaction(() => {
      const rows = this.db.all<{ operation_id: string; participant_name: string }>(
        `SELECT candidate.operation_id, candidate.participant_name
         FROM dl_lifecycle_participant_results AS candidate
         JOIN dl_lifecycle_operations AS operation ON operation.operation_id = candidate.operation_id
         WHERE candidate.status = 'pending' AND candidate.due_at_ms <= ?
           AND operation.operation_kind IN ('DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS', 'DELETE_AGENT_RUN')
           AND operation.status IN ('WAITING', 'PARTIAL')
           AND NOT EXISTS (
             SELECT 1 FROM dl_lifecycle_participant_results AS earlier
             WHERE earlier.operation_id = candidate.operation_id
               AND earlier.participant_order < candidate.participant_order
               AND earlier.status <> 'completed'
           )
         ORDER BY candidate.due_at_ms, candidate.participant_order, candidate.operation_id
         LIMIT ?`,
        nowMs,
        limit,
      );
      return rows.flatMap((row) => {
        const claimToken = randomUUID();
        const leaseUntilMs = nowMs + leaseMs;
        const changed = this.db.run(
          `UPDATE dl_lifecycle_participant_results
           SET status = 'processing', claim_token = ?, lease_until_ms = ?
           WHERE operation_id = ? AND participant_name = ? AND status = 'pending' AND due_at_ms <= ?`,
          claimToken,
          leaseUntilMs,
          row.operation_id,
          row.participant_name,
          nowMs,
        ).changes;
        return changed === 1
          ? [
              {
                operationId: row.operation_id,
                participantName: row.participant_name,
                claimToken,
                leaseUntilMs,
              },
            ]
          : [];
      });
    });
  }

  claimOneForOperation(operationId: string, nowMs: number, leaseMs: number): MaintenanceClaim | null {
    return this.db.transaction(() => {
      const row = this.db.get<{ participant_name: string }>(
        `SELECT participant_name FROM dl_lifecycle_participant_results
         WHERE operation_id = ? AND status = 'pending' AND due_at_ms <= ?
           AND NOT EXISTS (
             SELECT 1 FROM dl_lifecycle_participant_results AS earlier
             WHERE earlier.operation_id = dl_lifecycle_participant_results.operation_id
               AND earlier.participant_order < dl_lifecycle_participant_results.participant_order
               AND earlier.status <> 'completed'
           )
         ORDER BY participant_order LIMIT 1`,
        operationId,
        nowMs,
      );
      if (row === undefined) return null;
      const claimToken = randomUUID();
      const leaseUntilMs = nowMs + leaseMs;
      if (
        this.db.run(
          `UPDATE dl_lifecycle_participant_results
         SET status = 'processing', claim_token = ?, lease_until_ms = ?
         WHERE operation_id = ? AND participant_name = ? AND status = 'pending'`,
          claimToken,
          leaseUntilMs,
          operationId,
          row.participant_name,
        ).changes !== 1
      )
        return null;
      return { operationId, participantName: row.participant_name, claimToken, leaseUntilMs };
    });
  }

  claimedWork(claimToken: string): DeletionWork | null {
    const row = this.db.get<DataLifecycleWorkRow>(`${WORK_SELECT} WHERE participant.claim_token = ? AND participant.status = 'processing'`, claimToken);
    if (row === undefined) return null;
    return deletionWorkFromRow(row);
  }

  completeClaim(claimToken: string, nowMs: number): void {
    const row = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_participant_results
       WHERE claim_token = ? AND status = 'processing'`,
      claimToken,
    );
    if (
      row === undefined ||
      this.db.run(
        `UPDATE dl_lifecycle_participant_results
       SET status = 'completed', claim_token = NULL, lease_until_ms = NULL, completed_at_ms = ?
       WHERE claim_token = ? AND status = 'processing'`,
        nowMs,
        claimToken,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
    const remaining = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM dl_lifecycle_participant_results
       WHERE operation_id = ? AND status <> 'completed'`,
      row.operation_id,
    )?.count;
    if (remaining === undefined) throw new DataLifecycleStateCorrupt();
    this.db.run(
      `UPDATE dl_lifecycle_operations
       SET status = ?, completed_at_ms = ?, failed_at_ms = NULL
       WHERE operation_id = ?`,
      remaining === 0 ? 'COMPLETED' : 'PARTIAL',
      remaining === 0 ? nowMs : null,
      row.operation_id,
    );
  }

  continueClaim(claimToken: string, nowMs: number): void {
    const row = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_participant_results WHERE claim_token = ? AND status = 'processing'`,
      claimToken,
    );
    if (
      row === undefined ||
      this.db.run(
        `UPDATE dl_lifecycle_participant_results
       SET status = 'pending', due_at_ms = ?, claim_token = NULL, lease_until_ms = NULL
       WHERE claim_token = ? AND status = 'processing'`,
        nowMs,
        claimToken,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
    this.db.run(`UPDATE dl_lifecycle_operations SET status = 'PARTIAL', completed_at_ms = NULL, failed_at_ms = NULL WHERE operation_id = ?`, row.operation_id);
  }

  failClaim(
    claimToken: string,
    input: {
      errorCode: string;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void {
    this.db.transaction(() => {
      const row = this.db.get<{ operation_id: string }>(
        `SELECT operation_id FROM dl_lifecycle_participant_results
         WHERE claim_token = ? AND status = 'processing'`,
        claimToken,
      );
      if (row === undefined) return;
      if (
        this.db.run(
          `UPDATE dl_lifecycle_participant_results
         SET status = ?, attempts = attempts + 1, due_at_ms = ?, last_error_code = ?,
             claim_token = NULL, lease_until_ms = NULL, failed_at_ms = ?
         WHERE claim_token = ? AND status = 'processing'`,
          input.terminal ? 'failed' : 'pending',
          input.nextRetryAtMs ?? input.failedAtMs,
          input.errorCode,
          input.terminal ? input.failedAtMs : null,
          claimToken,
        ).changes !== 1
      )
        throw new DataLifecycleStateCorrupt();
      this.db.run(
        `UPDATE dl_lifecycle_operations
         SET status = ?, failed_at_ms = ?, completed_at_ms = NULL
         WHERE operation_id = ?`,
        input.terminal ? 'FAILED' : 'PARTIAL',
        input.terminal ? input.failedAtMs : null,
        row.operation_id,
      );
    });
  }

  renewClaim(claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE dl_lifecycle_participant_results SET lease_until_ms = ?
       WHERE claim_token = ? AND status = 'processing'`,
        leaseUntilMs,
        claimToken,
      ).changes === 1
    );
  }

  recoverExpiredClaims(nowMs: number): number {
    const operationIds = this.db.all<{ operation_id: string }>(
      `SELECT DISTINCT operation_id FROM dl_lifecycle_participant_results
       WHERE status = 'processing' AND lease_until_ms <= ?`,
      nowMs,
    );
    const recovered = this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET status = 'pending', claim_token = NULL, lease_until_ms = NULL, due_at_ms = ?
       WHERE status = 'processing' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
    for (const { operation_id } of operationIds) {
      this.db.run(
        `UPDATE dl_lifecycle_operations SET status = 'PARTIAL', failed_at_ms = NULL
         WHERE operation_id = ? AND status <> 'COMPLETED'`,
        operation_id,
      );
    }
    return recovered;
  }

  sourceDeletionView(operationId: string): SourceDeletionOperationView | null {
    const row = this.db.get<OperationViewRow>(
      `${VIEW_SELECT}
       WHERE operation.operation_id = ?
         AND operation.operation_kind IN ('DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS')
       ORDER BY failed.participant_order LIMIT 1`,
      operationId,
    );
    return row === undefined ? null : toView(row);
  }

  latestSourceDeletionView(sourceId: string): SourceDeletionOperationView | null {
    const row = this.db.get<OperationViewRow>(
      `${VIEW_SELECT}
       WHERE operation.source_id = ?
         AND operation.operation_kind IN ('DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS')
       ORDER BY operation.created_at_ms DESC, operation.operation_id DESC, failed.participant_order
       LIMIT 1`,
      sourceId,
    );
    return row === undefined ? null : toView(row);
  }

  retrySourceDeletion(operationId: string, expectedGeneration: number, nowMs: number): boolean {
    return this.db.transaction(() => {
      const operation = this.db.get<{ status: string; deletion_generation: number | null }>(
        `SELECT status, deletion_generation FROM dl_lifecycle_operations
         WHERE operation_id = ? AND operation_kind IN ('DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS')`,
        operationId,
      );
      if (operation?.status !== 'FAILED' || operation.deletion_generation !== expectedGeneration) return false;
      const reopened = this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET status = 'pending', due_at_ms = ?, failed_at_ms = NULL
         WHERE operation_id = ? AND status = 'failed'`,
        nowMs,
        operationId,
      ).changes;
      if (reopened === 0) return false;
      const completed =
        this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM dl_lifecycle_participant_results
         WHERE operation_id = ? AND status = 'completed'`,
          operationId,
        )?.count ?? 0;
      this.db.run(
        `UPDATE dl_lifecycle_operations
         SET status = ?, failed_at_ms = NULL, completed_at_ms = NULL
         WHERE operation_id = ?`,
        completed === 0 ? 'WAITING' : 'PARTIAL',
        operationId,
      );
      return true;
    });
  }

  failedDeletionOperations(): DeletionTerminalFailure[] {
    return this.db
      .all<{
        operation_id: string;
        source_id: string;
        participant_name: string;
        last_error_code: string;
        attempts: number;
      }>(
        `SELECT operation.operation_id, operation.source_id, participant.participant_name,
              participant.last_error_code, participant.attempts
       FROM dl_lifecycle_operations AS operation
       JOIN dl_lifecycle_participant_results AS participant ON participant.operation_id = operation.operation_id
       WHERE operation.operation_kind IN ('DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS') AND participant.status = 'failed'
       ORDER BY operation.created_at_ms, operation.operation_id, participant.participant_order`,
      )
      .map((row) => ({
        operationId: row.operation_id,
        sourceId: row.source_id,
        participantName: row.participant_name,
        errorCode: row.last_error_code,
        attempts: row.attempts,
      }));
  }

  maintainSourceDeletionPreviews(nowMs: number, deleteBeforeMs: number, limit: number): number {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new DataLifecycleStateCorrupt();
    return this.db.transaction(() => {
      this.db.run(
        `UPDATE dl_source_deletion_previews SET status = 'EXPIRED'
         WHERE preview_id IN (
           SELECT preview_id FROM dl_source_deletion_previews
           WHERE status = 'ACTIVE' AND expires_at_ms <= ?
           ORDER BY expires_at_ms, preview_id LIMIT ?
         )`,
        nowMs,
        limit,
      );
      return this.db.run(
        `DELETE FROM dl_source_deletion_previews WHERE preview_id IN (
           SELECT preview_id FROM dl_source_deletion_previews
           WHERE status = 'EXPIRED' AND expires_at_ms <= ?
           ORDER BY expires_at_ms, preview_id LIMIT ?
         )`,
        deleteBeforeMs,
        limit,
      ).changes;
    });
  }

  purgeCompletedOperations(limit: number, completedBeforeMs: number): number {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new DataLifecycleStateCorrupt();
    return this.db.transaction(() => {
      const operationIds = this.db
        .all<{ operation_id: string }>(
          `SELECT operation_id FROM dl_lifecycle_operations
         WHERE status = 'COMPLETED' AND completed_at_ms <= ?
         ORDER BY completed_at_ms, operation_id LIMIT ?`,
          completedBeforeMs,
          limit,
        )
        .map((row) => row.operation_id);
      if (operationIds.length === 0) return 0;
      const placeholders = operationIds.map(() => '?').join(', ');
      this.db.run(
        `DELETE FROM dl_source_deletion_previews
         WHERE lifecycle_operation_id IN (${placeholders})`,
        ...operationIds,
      );
      const deleted = this.db.run(
        `DELETE FROM dl_lifecycle_operations
         WHERE operation_id IN (${placeholders})`,
        ...operationIds,
      ).changes;
      if (deleted !== operationIds.length) throw new DataLifecycleStateCorrupt();
      return deleted;
    });
  }
}

function toView(row: OperationViewRow): SourceDeletionOperationView {
  if (
    !['DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'].includes(row.operation_kind) ||
    row.source_id === null ||
    row.deletion_generation === null ||
    row.source_generation === null
  ) {
    throw new DataLifecycleStateCorrupt();
  }
  const status = row.status === 'COMPLETED' ? 'completed' : row.status === 'FAILED' ? 'failed' : 'pending';
  return {
    operationId: row.operation_id,
    operationKind: row.operation_kind as SourceDeletionOperation['operationKind'],
    sourceId: row.source_id,
    deletionGeneration: row.deletion_generation,
    sourceGeneration: row.source_generation,
    status,
    completed: status === 'completed',
    failure:
      row.participant_name === null || row.last_error_code === null || row.attempts === null
        ? null
        : { participantName: row.participant_name, errorCode: row.last_error_code, attempts: row.attempts },
  };
}

function toPreview(row: PreviewRow): SourceDeletionPreview {
  if (!['ACTIVE', 'CONFIRMED', 'EXPIRED'].includes(row.status)) throw new DataLifecycleStateCorrupt();
  return {
    previewId: row.preview_id,
    requestId: row.request_id,
    userId: row.user_id,
    sourceId: row.source_id,
    sourceDisplayName: row.source_display_name,
    sourceGeneration: row.source_generation,
    deletionGeneration: row.deletion_generation,
    cognitionWatermark: row.cognition_watermark,
    currentHeadDigest: row.current_head_digest,
    candidateDigest: row.candidate_digest,
    candidateCount: row.candidate_count,
    candidateBytes: row.candidate_bytes,
    deleteCount: row.delete_count,
    degradeCount: row.degrade_count,
    keepCount: row.keep_count,
    status: row.status as SourceDeletionPreview['status'],
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    confirmedAtMs: row.confirmed_at_ms,
    lifecycleOperationId: row.lifecycle_operation_id,
  };
}
