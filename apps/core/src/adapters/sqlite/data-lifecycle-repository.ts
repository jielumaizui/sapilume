import { randomUUID } from 'node:crypto';
import {
  DATA_USE_KINDS,
  DataUseGrantSchema,
  type DataUseGrant,
  type DataUseKind,
  type ParsedGrantDataUseCommand,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  DataLifecycleStateCorrupt,
  type DataLifecycleRepository,
  type DisplayCacheVersion,
  type DeletionTerminalFailure,
  type LifecycleOperation,
  type MaintenanceClaim,
  type SourceDeletionOperationView,
  type SourceDeletionTarget,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import type { ConversationIdentity } from '../../modules/connector-turn/connector-turn-contract.js';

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

interface OperationWorkRow {
  participant_name: string;
  attempts: number;
  operation_id: string;
  operation_kind: string;
  target_identity_kind: string;
  target_key: string;
  source_id: string | null;
  data_use_kind: string | null;
  turn_id: string | null;
  agent_registration_id: string | null;
  connector_installation_id: string | null;
  native_session_id: string | null;
  native_turn_id: string | null;
  project_id: string | null;
  deletion_generation: number | null;
  source_generation: number | null;
  permission_generation: number | null;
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

const OPERATION_WORK_SELECT = `SELECT participant.participant_name, participant.attempts,
       operation.operation_id, operation.operation_kind, operation.target_identity_kind,
       operation.target_key, operation.source_id, operation.data_use_kind,
       operation.turn_id, operation.agent_registration_id,
       operation.connector_installation_id, operation.native_session_id,
       operation.native_turn_id, operation.project_id,
       operation.deletion_generation, operation.source_generation,
       operation.permission_generation
  FROM dl_lifecycle_participant_results AS participant
  JOIN dl_lifecycle_operations AS operation
    ON operation.operation_id = participant.operation_id`;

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

  displayCacheVersion(): DisplayCacheVersion {
    const rows = this.db.all<{ version_kind: string; version: number }>(
      'SELECT version_kind, version FROM dl_display_cache_versions',
    );
    const versions = new Map(rows.map((row) => [row.version_kind, row.version] as const));
    const permissionGeneration = versions.get('permission');
    const deletionGeneration = versions.get('deletion');
    if (
      rows.length !== 2 ||
      typeof permissionGeneration !== 'number' ||
      typeof deletionGeneration !== 'number' ||
      !Number.isSafeInteger(permissionGeneration) ||
      !Number.isSafeInteger(deletionGeneration) ||
      permissionGeneration < 1 ||
      deletionGeneration < 1
    ) {
      throw new DataLifecycleStateCorrupt();
    }
    return { permissionGeneration, deletionGeneration };
  }

  bumpDisplayCacheVersion(kind: 'permission' | 'deletion'): number {
    if (
      this.db.run(
        `UPDATE dl_display_cache_versions
         SET version = version + 1, updated_at_ms = ?
         WHERE version_kind = ?`,
        Date.now(),
        kind,
      ).changes !== 1
    ) {
      throw new DataLifecycleStateCorrupt();
    }
    const version = this.db.get<{ version: number }>(
      'SELECT version FROM dl_display_cache_versions WHERE version_kind = ?',
      kind,
    )?.version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new DataLifecycleStateCorrupt();
    }
    return version;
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
    sourceId: string | null;
  }): void {
    this.db.run(
      'DELETE FROM dl_deletion_tombstones WHERE target_type = ? AND target_key = ?',
      input.targetType,
      input.targetKey,
    );
    this.db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      input.targetType,
      input.targetKey,
      input.generation,
      input.sourceGeneration,
      input.sourceId,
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

  createDeletionOperation(input: {
    operationId: string;
    targetIdentityKind: 'SOURCE_ID' | 'TURN_SCOPED' | 'LEGACY_UNSCOPED';
    targetKey: string;
    sourceId: string | null;
    conversation: ConversationIdentity | null;
    deletionGeneration: number;
    sourceGeneration: number;
    projectId?: string | null;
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
         (operation_id, operation_kind, target_identity_kind, target_type,
          target_key, source_id, turn_id, agent_registration_id,
          connector_installation_id, native_session_id, native_turn_id,
          project_id, deletion_generation, source_generation, status, created_at_ms)
       VALUES (?, 'DELETE_SOURCE', ?, 'source', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      input.operationId,
      input.targetIdentityKind,
      input.targetKey,
      input.sourceId,
      input.conversation?.turnId ?? null,
      input.conversation?.agentRegistrationId ?? null,
      input.conversation?.connectorInstallationId ?? null,
      input.conversation?.nativeSessionId ?? null,
      input.conversation?.nativeTurnId ?? null,
      input.projectId ?? input.conversation?.projectId ?? null,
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

  createRevokeUseOperation(input: {
    operationId: string;
    targetKey: string;
    useKind: DataUseKind;
    permissionGeneration: number;
    participantNames: readonly string[];
  }): void {
    const now = Date.now();
    // A later re-grant/revoke for the identical normalized scope supersedes
    // only the old operational receipt. Grant state and its generation remain
    // the authority, so there is no second permission state machine here.
    this.db.run(
      `DELETE FROM dl_lifecycle_operations
       WHERE target_type = 'data_use_scope' AND target_key = ?`,
      input.targetKey,
    );
    this.db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, operation_kind, target_identity_kind, target_type,
          target_key, data_use_kind, permission_generation, status, created_at_ms)
       VALUES (?, 'REVOKE_USE', 'DATA_USE_SCOPE', 'data_use_scope', ?, ?, ?, 'pending', ?)`,
      input.operationId,
      input.targetKey,
      input.useKind,
      input.permissionGeneration,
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

  claimDueMaintenance(nowMs: number, limit: number, leaseMs: number): MaintenanceClaim[] {
    return this.claimDueMaintenanceByOperationKind(nowMs, limit, leaseMs, null);
  }

  claimDueDeleteSourceMaintenance(
    nowMs: number,
    limit: number,
    leaseMs: number,
  ): MaintenanceClaim[] {
    return this.claimDueMaintenanceByOperationKind(nowMs, limit, leaseMs, 'DELETE_SOURCE');
  }

  private claimDueMaintenanceByOperationKind(
    nowMs: number,
    limit: number,
    leaseMs: number,
    operationKind: 'DELETE_SOURCE' | null,
  ): MaintenanceClaim[] {
    const operationKindPredicate = operationKind === null ? '' : ' AND operation.operation_kind = ?';
    const parameters = operationKind === null
      ? [nowMs, limit]
      : [operationKind, nowMs, limit];
    const due = this.db.all<{ operation_id: string; participant_name: string }>(
      `SELECT participant.operation_id, participant.participant_name
       FROM dl_lifecycle_operations AS operation
       JOIN dl_lifecycle_participant_results AS participant
         ON participant.operation_id = operation.operation_id
       WHERE operation.status = 'pending' AND participant.status = 'pending'
         ${operationKindPredicate}
         AND participant.next_retry_at_ms <= ?
         AND participant.claim_token IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM dl_lifecycle_participant_results AS earlier
           WHERE earlier.operation_id = operation.operation_id
             AND earlier.status = 'pending'
             AND earlier.participant_order < participant.participant_order
         )
       ORDER BY operation.created_at_ms, operation.operation_id, participant.participant_order
       LIMIT ?`,
      ...parameters,
    );
    const claims: MaintenanceClaim[] = [];
    for (const row of due) {
      const claim = this.claimParticipantRow(row.operation_id, row.participant_name, leaseMs);
      if (claim !== null) {
        claims.push(claim);
      }
    }
    return claims;
  }

  claimOneForOperation(
    operationId: string,
    nowMs: number,
    leaseMs: number,
  ): MaintenanceClaim | null {
    const due = this.db.get<{ participant_name: string }>(
      `SELECT participant.participant_name
       FROM dl_lifecycle_operations AS operation
       JOIN dl_lifecycle_participant_results AS participant
         ON participant.operation_id = operation.operation_id
       WHERE operation.operation_id = ? AND operation.status = 'pending'
         AND participant.status = 'pending'
         AND participant.next_retry_at_ms <= ?
         AND participant.claim_token IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM dl_lifecycle_participant_results AS earlier
           WHERE earlier.operation_id = operation.operation_id
             AND earlier.status = 'pending'
             AND earlier.participant_order < participant.participant_order
         )
       ORDER BY participant.participant_order
       LIMIT 1`,
      operationId,
      nowMs,
    );
    if (due === undefined) {
      return null;
    }
    return this.claimParticipantRow(operationId, due.participant_name, leaseMs);
  }

  /** One claim CAS; null when another claim won the row first. */
  private claimParticipantRow(
    operationId: string,
    participantName: string,
    leaseMs: number,
  ): MaintenanceClaim | null {
    const claimToken = randomUUID();
    const claimedAtMs = Date.now();
    const leaseUntilMs = claimedAtMs + leaseMs;
    const claimed = this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?
       WHERE operation_id = ? AND participant_name = ?
         AND status = 'pending' AND claim_token IS NULL`,
      claimToken,
      claimedAtMs,
      leaseUntilMs,
      operationId,
      participantName,
    );
    if (claimed.changes === 0) {
      return null;
    }
    return { operationId, participantName, claimToken, claimedAtMs, leaseUntilMs };
  }

  claimedWorkByToken(
    claimToken: string,
  ): { operation: LifecycleOperation; participantName: string; attempts: number } | null {
    const row = this.db.get<OperationWorkRow>(
      `${OPERATION_WORK_SELECT}
       WHERE participant.claim_token = ? AND participant.status = 'pending'
         AND operation.status = 'pending'`,
      claimToken,
    );
    if (row === undefined) {
      return null;
    }
    return {
      operation: this.toOperation(row),
      participantName: row.participant_name,
      attempts: row.attempts,
    };
  }

  completeClaimedParticipant(claimToken: string): void {
    this.db.transaction(() => {
      const claimed = this.db.get<{ operation_id: string; participant_name: string }>(
        `SELECT operation_id, participant_name FROM dl_lifecycle_participant_results
         WHERE claim_token = ? AND status = 'pending'`,
        claimToken,
      );
      if (claimed === undefined) {
        throw new DataLifecycleStateCorrupt();
      }
      const completedAtMs = Date.now();
      const result = this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET status = 'completed', next_retry_at_ms = NULL,
             completed_at_ms = ?, failed_at_ms = NULL, last_error_code = NULL,
             claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
         WHERE claim_token = ? AND status = 'pending'`,
        completedAtMs,
        claimToken,
      );
      if (result.changes !== 1) {
        throw new DataLifecycleStateCorrupt();
      }
      const pending = this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM dl_lifecycle_participant_results
         WHERE operation_id = ? AND status = 'pending'`,
        claimed.operation_id,
      );
      if ((pending?.n ?? 0) === 0) {
        const completed = this.db.run(
          `UPDATE dl_lifecycle_operations
           SET status = 'completed', completed_at_ms = ?, failed_at_ms = NULL
           WHERE operation_id = ? AND status = 'pending'`,
          completedAtMs,
          claimed.operation_id,
        );
        if (completed.changes !== 1) {
          throw new DataLifecycleStateCorrupt();
        }
      }
    });
  }

  failClaimedParticipant(
    claimToken: string,
    input: {
      errorCode: string;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void {
    this.db.transaction(() => {
      const claimed = this.db.get<{ operation_id: string }>(
        `SELECT operation_id FROM dl_lifecycle_participant_results
         WHERE claim_token = ? AND status = 'pending'`,
        claimToken,
      );
      if (claimed === undefined) {
        throw new DataLifecycleStateCorrupt();
      }
      const result = this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET attempts = attempts + 1,
             status = CASE WHEN ? THEN 'failed' ELSE 'pending' END,
             next_retry_at_ms = ?, last_error_code = ?,
             failed_at_ms = CASE WHEN ? THEN ? ELSE NULL END,
             claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
         WHERE claim_token = ? AND status = 'pending'`,
        input.terminal ? 1 : 0,
        input.nextRetryAtMs,
        input.errorCode,
        input.terminal ? 1 : 0,
        input.failedAtMs,
        claimToken,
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
        claimed.operation_id,
      );
      const operation = this.db.run(
        `UPDATE dl_lifecycle_operations
         SET status = 'failed', completed_at_ms = NULL, failed_at_ms = ?
         WHERE operation_id = ? AND status = 'pending'`,
        input.failedAtMs,
        claimed.operation_id,
      );
      if (operation.changes !== 1) {
        throw new DataLifecycleStateCorrupt();
      }
    });
  }

  renewClaimedParticipant(claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET lease_until_ms = ?
         WHERE claim_token = ? AND status = 'pending'`,
        leaseUntilMs,
        claimToken,
      ).changes === 1
    );
  }

  /**
   * Restart-only recovery: participant leases that expired while no runner
   * was alive become claimable again without consuming an attempt (attempt
   * counts record executed failures, not process death).
   */
  recoverExpiredClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE status = 'pending' AND claim_token IS NOT NULL AND lease_until_ms <= ?`,
      nowMs,
    ).changes;
  }

  deletionOperationStatus(operationId: string): 'pending' | 'completed' | 'failed' {
    const status = this.db.get<{ status: string }>(
      'SELECT status FROM dl_lifecycle_operations WHERE operation_id = ?',
      operationId,
    )?.status;
    if (status !== 'pending' && status !== 'completed' && status !== 'failed') {
      throw new DataLifecycleStateCorrupt();
    }
    return status;
  }

  sourceDeletionOperationView(operationId: string): SourceDeletionOperationView | null {
    const row = this.db.get<{
      operation_id: string;
      source_id: string | null;
      project_id: string | null;
      deletion_generation: number | null;
      source_generation: number | null;
      status: string;
      participant_name: string | null;
      last_error_code: string | null;
      attempts: number | null;
    }>(
      `SELECT operation.operation_id, operation.source_id, operation.project_id,
              operation.deletion_generation, operation.source_generation, operation.status,
              participant.participant_name, participant.last_error_code, participant.attempts
       FROM dl_lifecycle_operations AS operation
       LEFT JOIN dl_lifecycle_participant_results AS participant
         ON participant.operation_id = operation.operation_id AND participant.status = 'failed'
       WHERE operation.operation_id = ?
         AND operation.operation_kind = 'DELETE_SOURCE'
         AND operation.target_identity_kind = 'SOURCE_ID'
       ORDER BY participant.participant_order
       LIMIT 1`,
      operationId,
    );
    if (row === undefined) return null;
    if (
      row.source_id === null ||
      row.deletion_generation === null ||
      row.source_generation === null ||
      (row.status !== 'pending' && row.status !== 'completed' && row.status !== 'failed')
    ) {
      throw new DataLifecycleStateCorrupt();
    }
    const failure = row.participant_name === null
      ? null
      : row.last_error_code === null || row.attempts === null
        ? (() => { throw new DataLifecycleStateCorrupt(); })()
        : {
            participantName: row.participant_name,
            errorCode: row.last_error_code,
            attempts: row.attempts,
          };
    return {
      operationId: row.operation_id,
      sourceId: row.source_id,
      projectId: row.project_id,
      deletionGeneration: this.requireGeneration(row.deletion_generation),
      sourceGeneration: this.requireSourceGeneration(row.source_generation),
      status: row.status,
      completed: row.status === 'completed',
      failure,
    };
  }

  latestSourceDeletionOperationView(
    sourceId: string,
    projectId: string,
  ): SourceDeletionOperationView | null {
    const row = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_operations
       WHERE operation_kind = 'DELETE_SOURCE' AND target_identity_kind = 'SOURCE_ID'
         AND source_id = ? AND project_id = ?
       ORDER BY deletion_generation DESC, created_at_ms DESC, operation_id DESC LIMIT 1`,
      sourceId,
      projectId,
    );
    return row === undefined ? null : this.sourceDeletionOperationView(row.operation_id);
  }

  retryFailedSourceDeletionOperation(
    operationId: string,
    expectedDeletionGeneration: number,
    nowMs: number,
  ): boolean {
    return this.db.transaction(() => {
      const operation = this.db.get<{
        operation_id: string;
        target_key: string;
        turn_id: string | null;
        agent_registration_id: string | null;
        connector_installation_id: string | null;
        native_session_id: string | null;
        native_turn_id: string | null;
        project_id: string | null;
        deletion_generation: number | null;
      }>(
        `SELECT operation_id, target_key, turn_id, agent_registration_id,
                connector_installation_id, native_session_id, native_turn_id,
                project_id, deletion_generation
         FROM dl_lifecycle_operations
         WHERE operation_id = ? AND operation_kind = 'DELETE_SOURCE'
           AND target_identity_kind = 'SOURCE_ID' AND status = 'failed'
           AND deletion_generation = ?`,
        operationId,
        expectedDeletionGeneration,
      );
      if (operation === undefined || operation.deletion_generation === null) return false;
      const barrierKey = operation.turn_id === null
        ? operation.target_key
        : operation.agent_registration_id === null ||
            operation.connector_installation_id === null ||
            operation.native_session_id === null ||
            operation.native_turn_id === null ||
            operation.project_id === null
          ? (() => { throw new DataLifecycleStateCorrupt(); })()
          : [
              operation.turn_id,
              operation.agent_registration_id,
              operation.connector_installation_id,
              operation.native_session_id,
              operation.native_turn_id,
              operation.project_id,
            ].join('\u0000');
      const tombstone = this.db.get<{ generation: number }>(
        `SELECT generation FROM dl_deletion_tombstones
         WHERE target_type = 'source' AND target_key = ? AND generation = ?`,
        barrierKey,
        expectedDeletionGeneration,
      );
      if (tombstone === undefined) return false;
      const firstRetryable = this.db.get<{ participant_order: number }>(
        `SELECT participant_order FROM dl_lifecycle_participant_results
         WHERE operation_id = ? AND status IN ('failed', 'blocked')
         ORDER BY participant_order LIMIT 1`,
        operationId,
      );
      if (firstRetryable === undefined) {
        throw new DataLifecycleStateCorrupt();
      }
      if (
        this.db.run(
          `UPDATE dl_lifecycle_operations
           SET status = 'pending', completed_at_ms = NULL, failed_at_ms = NULL
           WHERE operation_id = ? AND status = 'failed'`,
          operationId,
        ).changes !== 1
      ) {
        throw new DataLifecycleStateCorrupt();
      }
      this.db.run(
        `UPDATE dl_lifecycle_participant_results
         SET status = 'pending', attempts = 0, next_retry_at_ms = ?,
             last_error_code = NULL, completed_at_ms = NULL, failed_at_ms = NULL,
             claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
         WHERE operation_id = ? AND participant_order >= ?
           AND status IN ('failed', 'blocked')`,
        nowMs,
        operationId,
        firstRetryable.participant_order,
      );
      return true;
    });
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
    sourceId: string | null;
  }> {
    return this.db
      .all<{
        target_key: string;
        deletion_generation: number;
        source_generation: number;
        source_id: string | null;
      }>(
        `SELECT target_key, generation AS deletion_generation,
                source_generation, source_id
         FROM dl_deletion_tombstones
         WHERE target_type = 'source'
         ORDER BY target_key`,
      )
      .map((row) => ({
        targetKey: row.target_key,
        deletionGeneration: row.deletion_generation,
        sourceGeneration: row.source_generation,
        sourceId: row.source_id,
      }));
  }

  /**
   * Restore projection requeues one barrier. An existing operation for the
   * same barrier — a preserved TURN_SCOPED row (composite key) or a pending
   * SOURCE_ID row whose denormalized conversation identity matches — is
   * reset in place; nothing duplicates a second operation for one barrier.
   */
  requeueDeletionOperation(input: {
    operationId: string;
    targetKey: string;
    conversation: ConversationIdentity;
    deletionGeneration: number;
    sourceGeneration: number;
    participantNames: readonly string[];
  }): void {
    const existing = this.db.get<{ operation_id: string; target_identity_kind: string }>(
      `SELECT operation_id, target_identity_kind FROM dl_lifecycle_operations
       WHERE target_type = 'source' AND deletion_generation = ?
         AND (
           target_key = ?
           OR (target_identity_kind = 'SOURCE_ID'
             AND turn_id = ? AND agent_registration_id = ?
             AND connector_installation_id = ? AND native_session_id = ?
             AND native_turn_id = ? AND project_id = ?)
         )`,
      input.deletionGeneration,
      input.targetKey,
      input.conversation.turnId,
      input.conversation.agentRegistrationId,
      input.conversation.connectorInstallationId,
      input.conversation.nativeSessionId,
      input.conversation.nativeTurnId,
      input.conversation.projectId,
    );
    if (existing === undefined) {
      this.createDeletionOperation({
        operationId: input.operationId,
        targetIdentityKind: 'TURN_SCOPED',
        targetKey: input.targetKey,
        sourceId: null,
        conversation: input.conversation,
        deletionGeneration: input.deletionGeneration,
        sourceGeneration: input.sourceGeneration,
        participantNames: input.participantNames,
      });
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
    // A newly registered participant can be inserted before an existing
    // participant (F1-09 Support projections precede the physical Source
    // owner). Move every persisted order out of the target range first: the
    // unique `(operation_id, participant_order)` constraint otherwise makes
    // a correct forward reconciliation fail halfway through a restore.
    this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET participant_order = participant_order + ? WHERE operation_id = ?`,
      persistedNames.length + input.participantNames.length,
      existing.operation_id,
    );
    const now = Date.now();
    if (existing.target_identity_kind === 'TURN_SCOPED') {
      this.db.run(
        `UPDATE dl_lifecycle_operations
         SET turn_id = ?, agent_registration_id = ?, connector_installation_id = ?,
             native_session_id = ?, native_turn_id = ?, project_id = ?,
             source_generation = MAX(source_generation, ?),
             status = 'pending', completed_at_ms = NULL, failed_at_ms = NULL
         WHERE operation_id = ?`,
        input.conversation.turnId,
        input.conversation.agentRegistrationId,
        input.conversation.connectorInstallationId,
        input.conversation.nativeSessionId,
        input.conversation.nativeTurnId,
        input.conversation.projectId,
        input.sourceGeneration,
        existing.operation_id,
      );
    } else {
      this.db.run(
        `UPDATE dl_lifecycle_operations
         SET source_generation = MAX(source_generation, ?),
             status = 'pending', completed_at_ms = NULL, failed_at_ms = NULL
         WHERE operation_id = ?`,
        input.sourceGeneration,
        existing.operation_id,
      );
    }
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
           last_error_code = NULL, completed_at_ms = NULL, failed_at_ms = NULL,
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL`,
        existing.operation_id,
        participantName,
        participantOrder,
        now,
      );
    });
  }

  requeueSourceIdDeletionOperation(input: {
    operationId: string;
    sourceId: string;
    conversation: ConversationIdentity | null;
    deletionGeneration: number;
    sourceGeneration: number;
    projectId?: string | null;
    participantNames: readonly string[];
  }): void {
    const existing = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM dl_lifecycle_operations
       WHERE target_type = 'source' AND target_key = ?
         AND deletion_generation = ?`,
      input.sourceId,
      input.deletionGeneration,
    );
    if (existing === undefined) {
      this.createDeletionOperation({
        operationId: input.operationId,
        targetIdentityKind: 'SOURCE_ID',
        targetKey: input.sourceId,
        sourceId: input.sourceId,
        conversation: input.conversation,
        deletionGeneration: input.deletionGeneration,
        sourceGeneration: input.sourceGeneration,
        participantNames: input.participantNames,
      });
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
    this.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET participant_order = participant_order + ? WHERE operation_id = ?`,
      persistedNames.length + input.participantNames.length,
      existing.operation_id,
    );
    const now = Date.now();
    this.db.run(
      `UPDATE dl_lifecycle_operations
       SET source_id = ?, turn_id = ?, agent_registration_id = ?,
           connector_installation_id = ?, native_session_id = ?, native_turn_id = ?,
           project_id = ?, source_generation = MAX(source_generation, ?),
           status = 'pending', completed_at_ms = NULL, failed_at_ms = NULL
       WHERE operation_id = ? AND target_identity_kind = 'SOURCE_ID'`,
      input.sourceId,
      input.conversation?.turnId ?? null,
      input.conversation?.agentRegistrationId ?? null,
      input.conversation?.connectorInstallationId ?? null,
      input.conversation?.nativeSessionId ?? null,
      input.conversation?.nativeTurnId ?? null,
      input.projectId ?? input.conversation?.projectId ?? null,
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
           last_error_code = NULL, completed_at_ms = NULL, failed_at_ms = NULL,
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL`,
        existing.operation_id,
        participantName,
        participantOrder,
        now,
      );
    });
  }

  pendingDeleteSourceOperationCount(): number {
    return (
      this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n
         FROM dl_lifecycle_operations
         WHERE status = 'pending' AND operation_kind = 'DELETE_SOURCE'`,
      )?.n ?? 0
    );
  }

  purgeCompletedLifecycleOperations(limit: number, completedBeforeMs?: number): number {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new DataLifecycleStateCorrupt();
    }
    const beforePredicate = completedBeforeMs === undefined ? '' : ' AND completed_at_ms <= ?';
    const parameters = completedBeforeMs === undefined ? [limit] : [completedBeforeMs, limit];
    return this.db.run(
      `DELETE FROM dl_lifecycle_operations
       WHERE operation_id IN (
         SELECT operation_id FROM dl_lifecycle_operations
         WHERE status = 'completed'
           ${beforePredicate}
         ORDER BY completed_at_ms, operation_id
         LIMIT ?
       )`,
      ...parameters,
    ).changes;
  }

  /**
   * The repair path after a terminal failure: a source whose rows were
   * erased stays deletable through its newest SOURCE_ID operation, which
   * carries the propagation identity. Never a guessed source_id.
   */
  findLatestSourceIdOperationTarget(sourceId: string): SourceDeletionTarget | null {
    const row = this.db.get<{
      source_generation: number;
      turn_id: string | null;
      agent_registration_id: string | null;
      connector_installation_id: string | null;
      native_session_id: string | null;
      native_turn_id: string | null;
      project_id: string | null;
    }>(
      `SELECT source_generation, turn_id, agent_registration_id,
              connector_installation_id, native_session_id, native_turn_id,
              project_id
       FROM dl_lifecycle_operations
       WHERE target_identity_kind = 'SOURCE_ID' AND source_id = ?
       ORDER BY deletion_generation DESC, created_at_ms DESC
       LIMIT 1`,
      sourceId,
    );
    if (row === undefined) {
      return null;
    }
    return {
      sourceId,
      sourceGeneration: row.source_generation,
      projectId: row.project_id,
      conversation: this.toConversation(row),
    };
  }

  findLatestSourceIdOperationTargetForConversation(
    conversation: ConversationIdentity,
  ): SourceDeletionTarget | null {
    const row = this.db.get<{
      source_id: string;
      source_generation: number;
      turn_id: string | null;
      agent_registration_id: string | null;
      connector_installation_id: string | null;
      native_session_id: string | null;
      native_turn_id: string | null;
      project_id: string | null;
    }>(
      `SELECT source_id, source_generation, turn_id, agent_registration_id,
              connector_installation_id, native_session_id, native_turn_id,
              project_id
       FROM dl_lifecycle_operations
       WHERE target_identity_kind = 'SOURCE_ID'
         AND turn_id = ? AND agent_registration_id = ?
         AND connector_installation_id = ? AND native_session_id = ?
         AND native_turn_id = ? AND project_id = ?
       ORDER BY deletion_generation DESC, created_at_ms DESC
       LIMIT 1`,
      conversation.turnId,
      conversation.agentRegistrationId,
      conversation.connectorInstallationId,
      conversation.nativeSessionId,
      conversation.nativeTurnId,
      conversation.projectId,
    );
    if (row === undefined) {
      return null;
    }
    return {
      sourceId: row.source_id,
      sourceGeneration: row.source_generation,
      projectId: row.project_id,
      conversation: this.toConversation(row),
    };
  }

  private toConversation(row: {
    turn_id: string | null;
    agent_registration_id: string | null;
    connector_installation_id: string | null;
    native_session_id: string | null;
    native_turn_id: string | null;
    project_id: string | null;
  }): ConversationIdentity | null {
    if (row.turn_id === null) {
      return null;
    }
    if (
      row.agent_registration_id === null ||
      row.connector_installation_id === null ||
      row.native_session_id === null ||
      row.native_turn_id === null ||
      row.project_id === null
    ) {
      throw new DataLifecycleStateCorrupt();
    }
    return {
      turnId: row.turn_id,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      nativeSessionId: row.native_session_id,
      nativeTurnId: row.native_turn_id,
      projectId: row.project_id,
    };
  }

  private toOperation(row: OperationWorkRow): LifecycleOperation {
    if (row.operation_kind === 'DELETE_SOURCE' && row.target_identity_kind === 'SOURCE_ID') {
      if (row.source_id === null || row.target_key !== row.source_id) {
        throw new DataLifecycleStateCorrupt();
      }
      return {
        operationKind: 'DELETE_SOURCE',
        targetIdentityKind: 'SOURCE_ID',
        operationId: row.operation_id,
        targetKey: row.target_key,
        sourceId: row.source_id,
        conversation: this.toConversation(row),
        deletionGeneration: this.requireGeneration(row.deletion_generation),
        sourceGeneration: this.requireSourceGeneration(row.source_generation),
      };
    }
    if (row.operation_kind === 'DELETE_SOURCE' && row.target_identity_kind === 'TURN_SCOPED') {
      const conversation = this.toConversation(row);
      if (conversation === null) {
        throw new DataLifecycleStateCorrupt();
      }
      return {
        operationKind: 'DELETE_SOURCE',
        targetIdentityKind: 'TURN_SCOPED',
        operationId: row.operation_id,
        targetKey: row.target_key,
        conversation,
        deletionGeneration: this.requireGeneration(row.deletion_generation),
        sourceGeneration: this.requireSourceGeneration(row.source_generation),
      };
    }
    if (row.operation_kind === 'DELETE_SOURCE' && row.target_identity_kind === 'LEGACY_UNSCOPED') {
      if (row.agent_registration_id === null || row.native_session_id === null) {
        throw new DataLifecycleStateCorrupt();
      }
      return {
        operationKind: 'DELETE_SOURCE',
        targetIdentityKind: 'LEGACY_UNSCOPED',
        operationId: row.operation_id,
        targetKey: row.target_key,
        legacy: {
          agentRegistrationId: row.agent_registration_id,
          nativeSessionId: row.native_session_id,
        },
        deletionGeneration: this.requireGeneration(row.deletion_generation),
        sourceGeneration: this.requireSourceGeneration(row.source_generation),
      };
    }
    if (row.operation_kind === 'REVOKE_USE' && row.target_identity_kind === 'DATA_USE_SCOPE') {
      if (
        row.data_use_kind === null ||
        row.permission_generation === null ||
        row.deletion_generation !== null ||
        row.source_generation !== null ||
        !DATA_USE_KINDS.includes(row.data_use_kind as DataUseKind)
      ) {
        throw new DataLifecycleStateCorrupt();
      }
      return {
        operationKind: 'REVOKE_USE',
        targetIdentityKind: 'DATA_USE_SCOPE',
        operationId: row.operation_id,
        targetKey: row.target_key,
        useKind: row.data_use_kind as DataUseKind,
        permissionGeneration: row.permission_generation,
      };
    }
    throw new DataLifecycleStateCorrupt();
  }

  private requireGeneration(generation: number | null): number {
    if (generation === null || generation < 1) {
      throw new DataLifecycleStateCorrupt();
    }
    return generation;
  }

  private requireSourceGeneration(generation: number | null): number {
    if (generation === null || generation < 0) {
      throw new DataLifecycleStateCorrupt();
    }
    return generation;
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
