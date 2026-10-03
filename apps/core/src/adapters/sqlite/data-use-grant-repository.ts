import { DataLifecycleStateCorrupt, type DataUseGrantHistoryCursor } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  canonicalDataUseScopeJson,
  type DataUseGrant,
  DataUseGrantSchema,
  type DataUseKind,
  type ParsedGrantDataUseCommand,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase } from './database.js';

interface GrantRow {
  permission_id: string;
  use_kind: string;
  user_id: string;
  scope_json: string;
  state: string;
  generation: number;
  retention_policy: string;
  created_at_ms: number;
  updated_at_ms: number;
}

const GRANT_SELECT = `SELECT permission_id, use_kind, user_id, scope_json,
       state, generation, retention_policy, created_at_ms, updated_at_ms
  FROM dl_data_use_grants`;

/** DataLifecycle-owned permission leaf; it never reads Source deletion state. */
export abstract class SqliteDataUseGrantRepository {
  private readonly decodedGrantRows = new Map<string, { row: GrantRow; grant: DataUseGrant }>();

  constructor(
    protected readonly db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
  ) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  getUseGeneration(useKind: DataUseKind): number | null {
    return (
      this.db.get<{ current_generation: number }>('SELECT current_generation FROM dl_data_use_generations WHERE use_kind = ?', useKind)?.current_generation ??
      null
    );
  }

  bumpUseGeneration(useKind: DataUseKind, nowMs: number): number {
    if (
      this.db.run(
        `UPDATE dl_data_use_generations
       SET current_generation = current_generation + 1, updated_at_ms = ?
       WHERE use_kind = ?`,
        nowMs,
        useKind,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
    if (
      this.db.run(
        `UPDATE dl_owner_generation_watermarks
       SET permission_generation = permission_generation + 1, updated_at_ms = ?
       WHERE metadata_id = 1`,
        nowMs,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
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

  listCurrentGrants(): DataUseGrant[] {
    return this.db.all<GrantRow>(`${GRANT_SELECT} WHERE state = 'granted' ORDER BY use_kind, created_at_ms, permission_id`).map((row) => this.toGrant(row));
  }

  listRevokedGrantsPage(input: { readonly userId: string; readonly after: DataUseGrantHistoryCursor | null; readonly limit: number }): DataUseGrant[] {
    const after = input.after;
    return this.db
      .all<GrantRow>(
        `${GRANT_SELECT}
         WHERE user_id = ? AND state = 'revoked'
           AND (? IS NULL OR updated_at_ms < ? OR (updated_at_ms = ? AND permission_id < ?))
         ORDER BY updated_at_ms DESC, permission_id DESC
         LIMIT ?`,
        input.userId,
        after?.updatedAtMs ?? null,
        after?.updatedAtMs ?? null,
        after?.updatedAtMs ?? null,
        after?.permissionId ?? null,
        input.limit,
      )
      .map((row) => this.toGrant(row));
  }

  findGrantById(permissionId: string): DataUseGrant | null {
    const row = this.db.get<GrantRow>(`${GRANT_SELECT} WHERE permission_id = ?`, permissionId);
    return row === undefined ? null : this.toGrant(row);
  }

  findIdenticalGrantedGrant(command: ParsedGrantDataUseCommand): DataUseGrant | null {
    const row = this.db.get<GrantRow>(
      `${GRANT_SELECT}
       WHERE use_kind = ? AND user_id = ? AND state = 'granted' AND scope_json = ?`,
      command.useKind,
      command.userId,
      canonicalDataUseScopeJson(command.scope),
    );
    return row === undefined ? null : this.toGrant(row);
  }

  listGrantedGrants(useKind: DataUseKind, userId: string): DataUseGrant[] {
    return this.db
      .all<GrantRow>(
        `${GRANT_SELECT}
       WHERE use_kind = ? AND user_id = ? AND state = 'granted'
       ORDER BY created_at_ms, permission_id`,
        useKind,
        userId,
      )
      .map((row) => this.toGrant(row));
  }

  insertGrant(grant: DataUseGrant): void {
    if (
      this.db.run(
        `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json,
         state, generation, retention_policy, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        grant.permissionId,
        grant.useKind,
        grant.userId,
        canonicalDataUseScopeJson(grant.scope),
        grant.state,
        grant.generation,
        grant.retentionPolicy,
        grant.createdAtMs,
        grant.updatedAtMs,
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
  }

  revokeGrant(permissionId: string, generation: number, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE dl_data_use_grants
       SET state = 'revoked', generation = ?, updated_at_ms = ?
       WHERE permission_id = ? AND state = 'granted'`,
        generation,
        nowMs,
        permissionId,
      ).changes === 1
    );
  }

  createCompletedRevocation(input: { operationId: string; targetKey: string; useKind: DataUseKind; permissionGeneration: number; nowMs: number }): void {
    if (
      this.db.run(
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
      ).changes !== 1
    )
      throw new DataLifecycleStateCorrupt();
  }

  private toGrant(row: GrantRow): DataUseGrant {
    // Every caller first reads SQLite. Reuse only the decoding of an identical
    // complete row; permission decisions, generations and availability stay live.
    const cached = this.decodedGrantRows.get(row.permission_id);
    let grant =
      cached !== undefined &&
      cached.row.use_kind === row.use_kind &&
      cached.row.user_id === row.user_id &&
      cached.row.scope_json === row.scope_json &&
      cached.row.state === row.state &&
      cached.row.generation === row.generation &&
      cached.row.retention_policy === row.retention_policy &&
      cached.row.created_at_ms === row.created_at_ms &&
      cached.row.updated_at_ms === row.updated_at_ms
        ? cached.grant
        : undefined;
    if (grant === undefined) {
      grant = toGrant(row);
      if (JSON.stringify(row).length <= 16_384) {
        if (this.decodedGrantRows.size >= 128 && !this.decodedGrantRows.has(row.permission_id))
          this.decodedGrantRows.delete(this.decodedGrantRows.keys().next().value!);
        this.decodedGrantRows.set(row.permission_id, { row, grant });
      }
    }
    // Callers own their returned values and cannot poison later reads.
    return {
      ...grant,
      scope: {
        agent: { ...grant.scope.agent },
        source: { ...grant.scope.source },
        operation: { ...grant.scope.operation },
        processingLocation: { ...grant.scope.processingLocation },
        provider: { ...grant.scope.provider },
        profileGeneration: { ...grant.scope.profileGeneration },
        binding: { ...grant.scope.binding },
        modelRole: { ...grant.scope.modelRole },
        modelPurpose: { ...grant.scope.modelPurpose },
        destinationFingerprint: { ...grant.scope.destinationFingerprint },
      },
    };
  }
}

function toGrant(row: GrantRow): DataUseGrant {
  return DataUseGrantSchema.parse({
    permissionId: row.permission_id,
    useKind: row.use_kind,
    userId: row.user_id,
    // The enclosing grant schema validates its scope once at this read boundary.
    scope: JSON.parse(row.scope_json),
    state: row.state,
    generation: row.generation,
    retentionPolicy: row.retention_policy,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  });
}
