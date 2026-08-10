import { randomUUID } from 'node:crypto';
import {
  DataUseGrantSchema,
  type DataUseGrant,
  type DataUseKind,
  type ParsedGrantDataUseCommand,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  DataLifecycleStateCorrupt,
  type DataLifecycleRepository,
  type DeleteSourceKeepCognitionOperation,
  type DeletionBarrier,
  type DeletionTerminalFailure,
  type MaintenanceClaim,
  type SourceDeletionOperationView,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import type { SqliteDatabase } from './database.js';

interface GrantRow {
  permission_id: string;
  use_kind: string;
  user_id: string;
  agent_registration_id: string | null;
  source_id: string | null;
  operation_id: string | null;
  processing_location: string | null;
  provider_id: string | null;
  profile_generation: number | null;
  state: string;
  generation: number;
  retention_policy: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface WorkRow {
  operation_id: string;
  participant_name: string;
  attempts: number;
  operation_kind: string;
  source_id: string | null;
  deletion_generation: number | null;
  source_generation: number | null;
}

interface OperationViewRow {
  operation_id: string;
  source_id: string | null;
  deletion_generation: number | null;
  source_generation: number | null;
  status: string;
  participant_name: string | null;
  last_error_code: string | null;
  attempts: number | null;
}

const GRANT_SELECT = `SELECT permission_id, use_kind, user_id, agent_registration_id,
       source_id, operation_id, processing_location, provider_id, profile_generation,
       state, generation, retention_policy, created_at_ms, updated_at_ms
  FROM dl_data_use_grants`;

const WORK_SELECT = `SELECT operation.operation_id, participant.participant_name,
       participant.attempts, operation.operation_kind, operation.source_id,
       operation.deletion_generation, operation.source_generation
  FROM dl_lifecycle_participant_results AS participant
  JOIN dl_lifecycle_operations AS operation ON operation.operation_id = participant.operation_id`;

const VIEW_SELECT = `SELECT operation.operation_id, operation.source_id,
       operation.deletion_generation, operation.source_generation, operation.status,
       failed.participant_name, failed.last_error_code, failed.attempts
  FROM dl_lifecycle_operations AS operation
  LEFT JOIN dl_lifecycle_participant_results AS failed
    ON failed.operation_id = operation.operation_id AND failed.status = 'failed'`;

/** SQLite adapter for the global DataLifecycle owner; it only accesses dl_* tables. */
export class SqliteDataLifecycleRepository implements DataLifecycleRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  getUseGeneration(useKind: DataUseKind): number | null {
    return this.db.get<{ current_generation: number }>(
      'SELECT current_generation FROM dl_data_use_generations WHERE use_kind = ?',
      useKind,
    )?.current_generation ?? null;
  }

  bumpUseGeneration(useKind: DataUseKind, nowMs: number): number {
    if (this.db.run(
      `UPDATE dl_data_use_generations
       SET current_generation = current_generation + 1, updated_at_ms = ?
       WHERE use_kind = ?`,
      nowMs,
      useKind,
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
    const generation = this.getUseGeneration(useKind);
    if (generation === null || generation < 1) throw new DataLifecycleStateCorrupt();
    return generation;
  }

  listGrants(): DataUseGrant[] {
    return this.db.all<GrantRow>(`${GRANT_SELECT} ORDER BY created_at_ms, permission_id`).map(toGrant);
  }

  findGrantById(permissionId: string): DataUseGrant | null {
    const row = this.db.get<GrantRow>(`${GRANT_SELECT} WHERE permission_id = ?`, permissionId);
    return row === undefined ? null : toGrant(row);
  }

  findIdenticalGrantedGrant(command: ParsedGrantDataUseCommand): DataUseGrant | null {
    const row = this.db.get<GrantRow>(
      `${GRANT_SELECT}
       WHERE use_kind = ? AND user_id = ? AND state = 'granted'
         AND agent_registration_id IS ? AND source_id IS ? AND operation_id IS ?
         AND processing_location IS ? AND provider_id IS ? AND profile_generation IS ?`,
      command.useKind,
      command.userId,
      command.agentRegistrationId,
      command.sourceId,
      command.operationId,
      command.processingLocation,
      command.providerId,
      command.profileGeneration,
    );
    return row === undefined ? null : toGrant(row);
  }

  listGrantedGrants(useKind: DataUseKind, userId: string): DataUseGrant[] {
    return this.db.all<GrantRow>(
      `${GRANT_SELECT}
       WHERE use_kind = ? AND user_id = ? AND state = 'granted'
       ORDER BY created_at_ms, permission_id`,
      useKind,
      userId,
    ).map(toGrant);
  }

  insertGrant(grant: DataUseGrant): void {
    const result = this.db.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, agent_registration_id, source_id,
         operation_id, processing_location, provider_id, profile_generation,
         state, generation, retention_policy, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      grant.permissionId,
      grant.useKind,
      grant.userId,
      grant.agentRegistrationId,
      grant.sourceId,
      grant.operationId,
      grant.processingLocation,
      grant.providerId,
      grant.profileGeneration,
      grant.state,
      grant.generation,
      grant.retentionPolicy,
      grant.createdAtMs,
      grant.updatedAtMs,
    );
    if (result.changes !== 1) throw new DataLifecycleStateCorrupt();
  }

  revokeGrant(permissionId: string, generation: number, nowMs: number): boolean {
    return this.db.run(
      `UPDATE dl_data_use_grants
       SET state = 'revoked', generation = ?, updated_at_ms = ?
       WHERE permission_id = ? AND state = 'granted'`,
      generation,
      nowMs,
      permissionId,
    ).changes === 1;
  }

  createCompletedRevocation(input: {
    operationId: string;
    targetKey: string;
    useKind: DataUseKind;
    permissionGeneration: number;
    nowMs: number;
  }): void {
    if (this.db.run(
      `INSERT INTO dl_lifecycle_operations (
         operation_id, operation_kind, target_type, target_key, data_use_kind,
         permission_generation, status, created_at_ms, completed_at_ms
       ) VALUES (?, 'REVOKE_DATA_USE', 'data_use_scope', ?, ?, ?, 'COMPLETED', ?, ?)`,
      input.operationId,
      input.targetKey,
      input.useKind,
      input.permissionGeneration,
      input.nowMs,
      input.nowMs,
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
  }

  getDeletionGeneration(sourceId: string): number {
    return this.db.get<{ generation: number }>(
      `SELECT generation FROM dl_deletion_generations
       WHERE target_type = 'source' AND target_key = ?`,
      sourceId,
    )?.generation ?? 0;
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

  insertSourceTombstone(input: {
    sourceId: string;
    generation: number;
    sourceGeneration: number;
    nowMs: number;
  }): void {
    if (this.db.run(
      `INSERT INTO dl_deletion_tombstones (
         tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms
       ) VALUES (?, 'source', ?, ?, ?, ?, ?)`,
      randomUUID(),
      input.sourceId,
      input.generation,
      input.sourceGeneration,
      input.sourceId,
      input.nowMs,
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
  }

  createSourceDeletion(input: DeleteSourceKeepCognitionOperation & {
    participantNames: readonly string[];
    nowMs: number;
  }): void {
    if (input.participantNames.length === 0) throw new DataLifecycleStateCorrupt();
    if (this.db.run(
      `INSERT INTO dl_lifecycle_operations (
         operation_id, operation_kind, target_type, target_key, source_id,
         deletion_generation, source_generation, status, created_at_ms
       ) VALUES (?, 'DELETE_SOURCE_KEEP_COGNITION', 'source', ?, ?, ?, ?, 'WAITING', ?)`,
      input.operationId,
      input.sourceId,
      input.sourceId,
      input.deletionGeneration,
      input.sourceGeneration,
      input.nowMs,
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
    input.participantNames.forEach((participantName, participantOrder) => {
      if (this.db.run(
        `INSERT INTO dl_lifecycle_participant_results (
           operation_id, participant_name, participant_order, status, attempts, due_at_ms
         ) VALUES (?, ?, ?, 'pending', 0, ?)`,
        input.operationId,
        participantName,
        participantOrder,
        input.nowMs,
      ).changes !== 1) throw new DataLifecycleStateCorrupt();
    });
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): MaintenanceClaim[] {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new DataLifecycleStateCorrupt();
    return this.db.transaction(() => {
      const rows = this.db.all<{ operation_id: string; participant_name: string }>(
        `SELECT candidate.operation_id, candidate.participant_name
         FROM dl_lifecycle_participant_results AS candidate
         JOIN dl_lifecycle_operations AS operation ON operation.operation_id = candidate.operation_id
         WHERE candidate.status = 'pending' AND candidate.due_at_ms <= ?
           AND operation.operation_kind = 'DELETE_SOURCE_KEEP_COGNITION'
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
        return changed === 1 ? [{
          operationId: row.operation_id,
          participantName: row.participant_name,
          claimToken,
          leaseUntilMs,
        }] : [];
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
      if (this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET status = 'processing', claim_token = ?, lease_until_ms = ?
         WHERE operation_id = ? AND participant_name = ? AND status = 'pending'`,
        claimToken,
        leaseUntilMs,
        operationId,
        row.participant_name,
      ).changes !== 1) return null;
      return { operationId, participantName: row.participant_name, claimToken, leaseUntilMs };
    });
  }

  claimedWork(claimToken: string): {
    operation: DeleteSourceKeepCognitionOperation;
    participantName: string;
    attempts: number;
  } | null {
    const row = this.db.get<WorkRow>(
      `${WORK_SELECT} WHERE participant.claim_token = ? AND participant.status = 'processing'`,
      claimToken,
    );
    if (row === undefined) return null;
    return { operation: toDeleteOperation(row), participantName: row.participant_name, attempts: row.attempts };
  }

  completeClaim(claimToken: string, nowMs: number): void {
    const row = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_participant_results
       WHERE claim_token = ? AND status = 'processing'`,
      claimToken,
    );
    if (row === undefined || this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET status = 'completed', claim_token = NULL, lease_until_ms = NULL, completed_at_ms = ?
       WHERE claim_token = ? AND status = 'processing'`,
      nowMs,
      claimToken,
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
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

  failClaim(claimToken: string, input: {
    errorCode: string;
    nextRetryAtMs: number | null;
    terminal: boolean;
    failedAtMs: number;
  }): void {
    const row = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_participant_results
       WHERE claim_token = ? AND status = 'processing'`,
      claimToken,
    );
    if (row === undefined) return;
    if (this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET status = ?, attempts = attempts + 1, due_at_ms = ?, last_error_code = ?,
           claim_token = NULL, lease_until_ms = NULL, failed_at_ms = ?
       WHERE claim_token = ? AND status = 'processing'`,
      input.terminal ? 'failed' : 'pending',
      input.nextRetryAtMs ?? input.failedAtMs,
      input.errorCode,
      input.terminal ? input.failedAtMs : null,
      claimToken,
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
    this.db.run(
      `UPDATE dl_lifecycle_operations
       SET status = ?, failed_at_ms = ?, completed_at_ms = NULL
       WHERE operation_id = ?`,
      input.terminal ? 'FAILED' : 'PARTIAL',
      input.terminal ? input.failedAtMs : null,
      row.operation_id,
    );
  }

  renewClaim(claimToken: string, leaseUntilMs: number): boolean {
    return this.db.run(
      `UPDATE dl_lifecycle_participant_results SET lease_until_ms = ?
       WHERE claim_token = ? AND status = 'processing'`,
      leaseUntilMs,
      claimToken,
    ).changes === 1;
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
         AND operation.operation_kind = 'DELETE_SOURCE_KEEP_COGNITION'
       ORDER BY failed.participant_order LIMIT 1`,
      operationId,
    );
    return row === undefined ? null : toView(row);
  }

  latestSourceDeletionView(sourceId: string): SourceDeletionOperationView | null {
    const row = this.db.get<OperationViewRow>(
      `${VIEW_SELECT}
       WHERE operation.source_id = ?
         AND operation.operation_kind = 'DELETE_SOURCE_KEEP_COGNITION'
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
         WHERE operation_id = ? AND operation_kind = 'DELETE_SOURCE_KEEP_COGNITION'`,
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
      const completed = this.db.get<{ count: number }>(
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
    return this.db.all<{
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
       WHERE operation.operation_kind = 'DELETE_SOURCE_KEEP_COGNITION' AND participant.status = 'failed'
       ORDER BY operation.created_at_ms, operation.operation_id, participant.participant_order`,
    ).map((row) => ({
      operationId: row.operation_id,
      sourceId: row.source_id,
      participantName: row.participant_name,
      errorCode: row.last_error_code,
      attempts: row.attempts,
    }));
  }

  purgeCompletedOperations(limit: number, completedBeforeMs: number): number {
    return this.db.run(
      `DELETE FROM dl_lifecycle_operations WHERE operation_id IN (
         SELECT operation_id FROM dl_lifecycle_operations
         WHERE status = 'COMPLETED' AND completed_at_ms <= ?
         ORDER BY completed_at_ms, operation_id LIMIT ?
       )`,
      completedBeforeMs,
      limit,
    ).changes;
  }
}

function toGrant(row: GrantRow): DataUseGrant {
  return DataUseGrantSchema.parse({
    permissionId: row.permission_id,
    useKind: row.use_kind,
    userId: row.user_id,
    agentRegistrationId: row.agent_registration_id,
    sourceId: row.source_id,
    operationId: row.operation_id,
    processingLocation: row.processing_location,
    providerId: row.provider_id,
    profileGeneration: row.profile_generation,
    state: row.state,
    generation: row.generation,
    retentionPolicy: row.retention_policy,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  });
}

function toDeleteOperation(row: WorkRow): DeleteSourceKeepCognitionOperation {
  if (
    row.operation_kind !== 'DELETE_SOURCE_KEEP_COGNITION' || row.source_id === null ||
    row.deletion_generation === null || row.source_generation === null
  ) throw new DataLifecycleStateCorrupt();
  return {
    operationId: row.operation_id,
    operationKind: 'DELETE_SOURCE_KEEP_COGNITION',
    sourceId: row.source_id,
    deletionGeneration: row.deletion_generation,
    sourceGeneration: row.source_generation,
  };
}

function toView(row: OperationViewRow): SourceDeletionOperationView {
  if (row.source_id === null || row.deletion_generation === null || row.source_generation === null) {
    throw new DataLifecycleStateCorrupt();
  }
  const status = row.status === 'COMPLETED' ? 'completed' : row.status === 'FAILED' ? 'failed' : 'pending';
  return {
    operationId: row.operation_id,
    sourceId: row.source_id,
    deletionGeneration: row.deletion_generation,
    sourceGeneration: row.source_generation,
    status,
    completed: status === 'completed',
    failure: row.participant_name === null || row.last_error_code === null || row.attempts === null
      ? null
      : { participantName: row.participant_name, errorCode: row.last_error_code, attempts: row.attempts },
  };
}
