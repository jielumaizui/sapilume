import { randomUUID } from 'node:crypto';
import {
  DataUseGrantSchema,
  type DataUseGrant,
  type DataUseKind,
  type ParsedGrantDataUseCommand,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  DataLifecycleStateCorrupt,
  type DurableSourceDeletion,
  type DeletionOperationStatus,
  type DeletionTerminalFailure,
  type DataLifecycleRepository,
  type SourceDeletion,
} from '../../modules/data-lifecycle/data-lifecycle.js';

import type { SqliteDatabase } from './database.js';

interface GrantRow {
  permission_id: string;
  use_kind: string;
  user_id: string;
  agent_registration_id: string | null;
  project_id: string | null;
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

interface DeletionWorkRow {
  participant_name: string;
  attempts: number;
  next_retry_at_ms: number;
  target_key: string;
  identity_scope: string;
  turn_id: string | null;
  agent_registration_id: string;
  connector_installation_id: string;
  native_session_id: string;
  native_turn_id: string | null;
  project_id: string;
  deletion_generation: number;
  source_generation: number;
}

interface FailedDeletionRow {
  operation_id: string;
  target_key: string;
  participant_name: string;
  last_error_code: string;
  attempts: number;
}

const GRANT_SELECT = `SELECT grant.permission_id, grant.use_kind, grant.user_id,
       grant.agent_registration_id, grant.project_id, grant.source_id,
       grant.operation_id, grant.processing_location, grant.provider_id,
       grant.profile_generation, grant.state, grant.generation,
       grant.retention_policy, grant.created_at_ms, grant.updated_at_ms
  FROM dl_data_use_grants AS grant`;

/** SQLite adapter for DataLifecycle; it only touches dl_* tables. */
export class SqliteDataLifecycleRepository implements DataLifecycleRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  getUseGeneration(useKind: DataUseKind): number | null {
    const row = this.db.get<{ current_generation: number }>(
      'SELECT current_generation FROM dl_data_use_generations WHERE use_kind = ?',
      useKind,
    );
    return row?.current_generation ?? null;
  }

  bumpUseGeneration(useKind: DataUseKind): number {
    // Every use-kind row is seeded by the migration; a missing row is
    // corruption, never a reason to silently start a new epoch.
    const result = this.db.run(
      `UPDATE dl_data_use_generations
       SET current_generation = current_generation + 1, updated_at_ms = ?
       WHERE use_kind = ?`,
      Date.now(),
      useKind,
    );
    if (result.changes !== 1) {
      throw new DataLifecycleStateCorrupt();
    }
    const generation = this.getUseGeneration(useKind);
    if (generation === null || generation < 1) {
      throw new DataLifecycleStateCorrupt();
    }
    return generation;
  }

  listGrants(): DataUseGrant[] {
    return this.db
      .all<GrantRow>(`${GRANT_SELECT} ORDER BY grant.created_at_ms, grant.permission_id`)
      .map((row) => this.toGrant(row));
  }

  findGrantById(permissionId: string): DataUseGrant | null {
    const row = this.db.get<GrantRow>(`${GRANT_SELECT} WHERE grant.permission_id = ?`, permissionId);
    return row === undefined ? null : this.toGrant(row);
  }

  findIdenticalActiveGrant(command: ParsedGrantDataUseCommand): DataUseGrant | null {
    const row = this.db.get<GrantRow>(
      `${GRANT_SELECT}
       WHERE grant.use_kind = ? AND grant.user_id = ? AND grant.state = 'active'
         AND grant.agent_registration_id IS ? AND grant.project_id IS ?
         AND grant.source_id IS ? AND grant.operation_id IS ?
         AND grant.processing_location IS ? AND grant.provider_id IS ?
         AND grant.profile_generation IS ?`,
      command.useKind,
      command.userId,
      command.agentRegistrationId,
      command.projectId,
      command.sourceId,
      command.operationId,
      command.processingLocation,
      command.providerId,
      command.profileGeneration,
    );
    return row === undefined ? null : this.toGrant(row);
  }

  listActiveGrants(useKind: DataUseKind, userId: string): DataUseGrant[] {
    return this.db
      .all<GrantRow>(
        `${GRANT_SELECT}
         WHERE grant.use_kind = ? AND grant.user_id = ? AND grant.state = 'active'
         ORDER BY grant.created_at_ms, grant.permission_id`,
        useKind,
        userId,
      )
      .map((row) => this.toGrant(row));
  }

  insertGrant(grant: DataUseGrant): void {
    const result = this.db.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, agent_registration_id, project_id,
         source_id, operation_id, processing_location, provider_id,
         profile_generation, state, generation, retention_policy,
         created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      grant.permissionId,
      grant.useKind,
      grant.userId,
      grant.agentRegistrationId,
      grant.projectId,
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
    if (result.changes !== 1) {
      throw new DataLifecycleStateCorrupt();
    }
  }

  transitionGrantState(
    permissionId: string,
    from: 'active' | 'revoked',
    to: 'active' | 'revoked',
    generation: number,
  ): boolean {
    const result = this.db.run(
      `UPDATE dl_data_use_grants
       SET state = ?, generation = ?, updated_at_ms = ?
       WHERE permission_id = ? AND state = ?`,
      to,
      generation,
      Date.now(),
      permissionId,
      from,
    );
    return result.changes === 1;
  }

  getDeletionGeneration(targetType: string, targetKey: string): number {
    const row = this.db.get<{ generation: number }>(
      'SELECT generation FROM dl_deletion_generations WHERE target_type = ? AND target_key = ?',
      targetType,
      targetKey,
    );
    return row?.generation ?? 0;
  }

  bumpDeletionGeneration(targetType: string, targetKey: string): number {
    this.db.run(
      `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
       VALUES (?, ?, 1, ?)
       ON CONFLICT (target_type, target_key)
       DO UPDATE SET generation = generation + 1, updated_at_ms = excluded.updated_at_ms`,
      targetType,
      targetKey,
      Date.now(),
    );
    const generation = this.getDeletionGeneration(targetType, targetKey);
    if (generation < 1) {
      throw new DataLifecycleStateCorrupt();
    }
    return generation;
  }

  insertTombstone(input: {
    targetType: string;
    targetKey: string;
    generation: number;
    sourceGeneration: number;
  }): void {
    this.db.run(
      'DELETE FROM dl_deletion_tombstones WHERE target_type = ? AND target_key = ?',
      input.targetType,
      input.targetKey,
    );
    this.db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      input.targetType,
      input.targetKey,
      input.generation,
      input.sourceGeneration,
      Date.now(),
    );
  }

  latestTombstone(
    targetType: string,
    targetKey: string,
  ): { generation: number; sourceGeneration: number } | null {
    const row = this.db.get<{ generation: number; source_generation: number }>(
      `SELECT generation, source_generation FROM dl_deletion_tombstones
       WHERE target_type = ? AND target_key = ?
       ORDER BY generation DESC LIMIT 1`,
      targetType,
      targetKey,
    );
    if (row === undefined) {
      return null;
    }
    return { generation: row.generation, sourceGeneration: row.source_generation };
  }

  createDeletionOperation(input: SourceDeletion & {
    operationId: string;
    targetKey: string;
    participantNames: readonly string[];
  }): void {
    const now = Date.now();
    this.db.run(
      `DELETE FROM dl_lifecycle_operations
       WHERE target_type = 'source' AND target_key = ?
         AND deletion_generation < ?`,
      input.targetKey,
      input.deletionGeneration,
    );
    this.db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, target_type, target_key, identity_scope, turn_id, agent_registration_id,
          connector_installation_id, native_session_id, native_turn_id, project_id,
          deletion_generation, source_generation, status, created_at_ms)
       VALUES (?, 'source', ?, 'TURN_SCOPED', ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      input.operationId,
      input.targetKey,
      input.turnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.projectId,
      input.deletionGeneration,
      input.sourceGeneration,
      now,
    );
    input.participantNames.forEach((participantName, participantOrder) => {
      this.db.run(
        `INSERT INTO dl_lifecycle_participant_results
           (operation_id, participant_name, participant_order, status,
            attempts, next_retry_at_ms)
         VALUES (?, ?, ?, 'pending', 0, ?)`,
        input.operationId,
        participantName,
        participantOrder,
        now,
      );
    });
  }

  dueDeletionOperationIds(nowMs: number, limit: number): string[] {
    return this.db
      .all<{ operation_id: string }>(
        `SELECT operation.operation_id
         FROM dl_lifecycle_operations AS operation
         JOIN dl_lifecycle_participant_results AS participant
           ON participant.operation_id = operation.operation_id
         WHERE operation.status = 'pending'
           AND participant.status = 'pending'
           AND participant.next_retry_at_ms <= ?
           AND NOT EXISTS (
             SELECT 1
             FROM dl_lifecycle_participant_results AS earlier
             WHERE earlier.operation_id = operation.operation_id
               AND earlier.status = 'pending'
               AND earlier.participant_order < participant.participant_order
           )
         ORDER BY operation.created_at_ms, operation.operation_id
         LIMIT ?`,
        nowMs,
        limit,
      )
      .map((row) => row.operation_id);
  }

  nextDeletionParticipant(
    operationId: string,
    nowMs: number,
  ): { deletion: DurableSourceDeletion; participantName: string; attempts: number } | null {
    const row = this.db.get<DeletionWorkRow>(
      `SELECT participant.participant_name, participant.attempts,
              participant.next_retry_at_ms,
              operation.target_key, operation.identity_scope, operation.turn_id,
              operation.agent_registration_id,
              operation.connector_installation_id, operation.native_session_id,
              operation.native_turn_id, operation.project_id,
              operation.deletion_generation, operation.source_generation
       FROM dl_lifecycle_operations AS operation
       JOIN dl_lifecycle_participant_results AS participant
         ON participant.operation_id = operation.operation_id
       WHERE operation.operation_id = ? AND operation.status = 'pending'
         AND participant.status = 'pending'
       ORDER BY participant.participant_order
       LIMIT 1`,
      operationId,
    );
    if (row === undefined || row.next_retry_at_ms > nowMs) {
      return null;
    }
    let deletion: DurableSourceDeletion;
    if (
      row.identity_scope === 'TURN_SCOPED' &&
      row.turn_id !== null &&
      row.native_turn_id !== null
    ) {
      deletion = {
        identityScope: 'TURN_SCOPED',
        targetKey: row.target_key,
        deletion: {
          turnId: row.turn_id,
          agentRegistrationId: row.agent_registration_id,
          connectorInstallationId: row.connector_installation_id,
          nativeSessionId: row.native_session_id,
          nativeTurnId: row.native_turn_id,
          projectId: row.project_id,
          deletionGeneration: row.deletion_generation,
          sourceGeneration: row.source_generation,
        },
      };
    } else if (
      row.identity_scope === 'LEGACY_UNSCOPED' &&
      row.turn_id === null &&
      row.native_turn_id === null &&
      row.target_key === `${row.agent_registration_id}\u0000${row.native_session_id}`
    ) {
      deletion = {
        identityScope: 'LEGACY_UNSCOPED',
        targetKey: row.target_key,
        deletion: {
          agentRegistrationId: row.agent_registration_id,
          nativeSessionId: row.native_session_id,
          deletionGeneration: row.deletion_generation,
          sourceGeneration: row.source_generation,
        },
      };
    } else {
      throw new DataLifecycleStateCorrupt();
    }
    return {
      participantName: row.participant_name,
      attempts: row.attempts,
      deletion,
    };
  }

  completeDeletionParticipant(operationId: string, participantName: string): void {
    const completedAtMs = Date.now();
    const result = this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET status = 'completed', next_retry_at_ms = NULL,
           completed_at_ms = ?, failed_at_ms = NULL, last_error_code = NULL
       WHERE operation_id = ? AND participant_name = ? AND status = 'pending'`,
      completedAtMs,
      operationId,
      participantName,
    );
    if (result.changes !== 1) {
      throw new DataLifecycleStateCorrupt();
    }
    const pending = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM dl_lifecycle_participant_results
       WHERE operation_id = ? AND status = 'pending'`,
      operationId,
    );
    if ((pending?.n ?? 0) === 0) {
      const completed = this.db.run(
        `UPDATE dl_lifecycle_operations
         SET status = 'completed', completed_at_ms = ?, failed_at_ms = NULL
         WHERE operation_id = ? AND status = 'pending'`,
        completedAtMs,
        operationId,
      );
      if (completed.changes !== 1) {
        throw new DataLifecycleStateCorrupt();
      }
    }
  }

  recordDeletionParticipantFailure(input: {
    operationId: string;
    participantName: string;
    nextRetryAtMs: number | null;
    errorCode: string;
    terminal: boolean;
    failedAtMs: number;
  }): void {
    this.db.transaction(() => {
      const result = this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET attempts = attempts + 1,
             status = CASE WHEN ? THEN 'failed' ELSE 'pending' END,
             next_retry_at_ms = ?, last_error_code = ?,
             failed_at_ms = CASE WHEN ? THEN ? ELSE NULL END
         WHERE operation_id = ? AND participant_name = ? AND status = 'pending'`,
        input.terminal ? 1 : 0,
        input.nextRetryAtMs,
        input.errorCode,
        input.terminal ? 1 : 0,
        input.failedAtMs,
        input.operationId,
        input.participantName,
      );
      if (result.changes !== 1) {
        throw new DataLifecycleStateCorrupt();
      }
      if (!input.terminal) {
        return;
      }
      this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET status = 'blocked', next_retry_at_ms = NULL,
             last_error_code = 'LIFECYCLE_BLOCKED_BY_PRIOR_FAILURE',
             failed_at_ms = ?
         WHERE operation_id = ? AND status = 'pending'`,
        input.failedAtMs,
        input.operationId,
      );
      const operation = this.db.run(
        `UPDATE dl_lifecycle_operations
         SET status = 'failed', completed_at_ms = NULL, failed_at_ms = ?
         WHERE operation_id = ? AND status = 'pending'`,
        input.failedAtMs,
        input.operationId,
      );
      if (operation.changes !== 1) {
        throw new DataLifecycleStateCorrupt();
      }
    });
  }

  deletionOperationStatus(operationId: string): DeletionOperationStatus {
    const status = this.db.get<{ status: string }>(
      'SELECT status FROM dl_lifecycle_operations WHERE operation_id = ?',
      operationId,
    )?.status;
    if (status !== 'pending' && status !== 'completed' && status !== 'failed') {
      throw new DataLifecycleStateCorrupt();
    }
    return status;
  }

  failedDeletionOperations(): DeletionTerminalFailure[] {
    const rows = this.db.all<FailedDeletionRow>(
      `SELECT operation.operation_id, operation.target_key,
              participant.participant_name, participant.last_error_code,
              participant.attempts
       FROM dl_lifecycle_operations AS operation
       JOIN dl_lifecycle_participant_results AS participant
         ON participant.operation_id = operation.operation_id
       WHERE operation.status = 'failed' AND participant.status = 'failed'
       ORDER BY operation.failed_at_ms, operation.operation_id`,
    );
    return rows.map((row) => ({
      operationId: row.operation_id,
      targetKey: row.target_key,
      participantName: row.participant_name,
      errorCode: row.last_error_code,
      attempts: row.attempts,
    }));
  }

  latestSourceTombstones(): Array<{
    targetKey: string;
    deletionGeneration: number;
    sourceGeneration: number;
  }> {
    return this.db
      .all<{
        target_key: string;
        deletion_generation: number;
        source_generation: number;
      }>(
        `SELECT target_key, generation AS deletion_generation,
                source_generation
         FROM dl_deletion_tombstones
         WHERE target_type = 'source'
         ORDER BY target_key`,
      )
      .map((row) => ({
        targetKey: row.target_key,
        deletionGeneration: row.deletion_generation,
        sourceGeneration: row.source_generation,
      }));
  }

  requeueDeletionOperation(input: SourceDeletion & {
    operationId: string;
    targetKey: string;
    participantNames: readonly string[];
  }): void {
    const existing = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_operations
       WHERE target_type = 'source' AND target_key = ? AND deletion_generation = ?`,
      input.targetKey,
      input.deletionGeneration,
    );
    if (existing === undefined) {
      this.createDeletionOperation(input);
      return;
    }
    const persistedNames = this.db
      .all<{ participant_name: string }>(
        `SELECT participant_name FROM dl_lifecycle_participant_results
         WHERE operation_id = ?`,
        existing.operation_id,
      )
      .map((row) => row.participant_name);
    if (persistedNames.some((name) => !input.participantNames.includes(name))) {
      throw new DataLifecycleStateCorrupt();
    }
    const now = Date.now();
    this.db.run(
      `UPDATE dl_lifecycle_operations
       SET identity_scope = 'TURN_SCOPED', turn_id = ?,
           agent_registration_id = ?, connector_installation_id = ?,
           native_session_id = ?, native_turn_id = ?, project_id = ?,
           source_generation = MAX(source_generation, ?),
           status = 'pending', completed_at_ms = NULL, failed_at_ms = NULL
       WHERE operation_id = ?`,
      input.turnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.projectId,
      input.sourceGeneration,
      existing.operation_id,
    );
    input.participantNames.forEach((participantName, participantOrder) => {
      this.db.run(
        `INSERT INTO dl_lifecycle_participant_results
           (operation_id, participant_name, participant_order, status,
            attempts, next_retry_at_ms, last_error_code, completed_at_ms)
         VALUES (?, ?, ?, 'pending', 0, ?, NULL, NULL)
         ON CONFLICT (operation_id, participant_name) DO UPDATE SET
           participant_order = excluded.participant_order,
           status = 'pending', attempts = 0,
           next_retry_at_ms = excluded.next_retry_at_ms,
           last_error_code = NULL, completed_at_ms = NULL, failed_at_ms = NULL`,
        existing.operation_id,
        participantName,
        participantOrder,
        now,
      );
    });
  }

  pendingDeletionOperationCount(): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM dl_lifecycle_operations WHERE status = 'pending'",
      )?.n ?? 0
    );
  }

  purgeCompletedDeletionOperations(limit: number): number {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new DataLifecycleStateCorrupt();
    }
    return this.db.run(
      `DELETE FROM dl_lifecycle_operations
       WHERE operation_id IN (
         SELECT operation_id FROM dl_lifecycle_operations
         WHERE status = 'completed'
         ORDER BY completed_at_ms, operation_id
         LIMIT ?
       )`,
      limit,
    ).changes;
  }

  private toGrant(row: GrantRow): DataUseGrant {
    const parsed = DataUseGrantSchema.safeParse({
      permissionId: row.permission_id,
      useKind: row.use_kind,
      userId: row.user_id,
      agentRegistrationId: row.agent_registration_id,
      projectId: row.project_id,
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
    if (!parsed.success) {
      throw new DataLifecycleStateCorrupt();
    }
    return parsed.data;
  }
}
