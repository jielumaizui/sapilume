import {
  DataUseGrantSchema,
  type DataUseGrant,
  type DataUseKind,
  type ParsedGrantDataUseCommand,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { DataLifecycleStateCorrupt } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { SqliteDatabase } from './database.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';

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

const GRANT_SELECT = `SELECT permission_id, use_kind, user_id, agent_registration_id,
       source_id, operation_id, processing_location, provider_id, profile_generation,
       state, generation, retention_policy, created_at_ms, updated_at_ms
  FROM dl_data_use_grants`;

/** DataLifecycle-owned permission leaf; it never reads Source deletion state. */
export abstract class SqliteDataUseGrantRepository {
  constructor(
    protected readonly db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
  ) {}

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
    if (this.db.run(
      `UPDATE dl_owner_generation_watermarks
       SET permission_generation = permission_generation + 1, updated_at_ms = ?
       WHERE metadata_id = 1`,
      nowMs,
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
    const generation = this.getUseGeneration(useKind);
    if (generation === null || generation < 1) throw new DataLifecycleStateCorrupt();
    if (useKind === 'CONTEXT_DELIVERY') {
      this.readModels.recordOwnerChange({
        space: 'garden',
        ownerKind: 'DELIVERY_POLICY',
        ownerObjectId: useKind,
        dueAtMs: nowMs,
        createdAtMs: nowMs,
        summaryDelta: 0,
      });
    }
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
    if (this.db.run(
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
    ).changes !== 1) throw new DataLifecycleStateCorrupt();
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
