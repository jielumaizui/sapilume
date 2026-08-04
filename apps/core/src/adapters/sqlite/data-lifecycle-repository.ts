import { randomUUID } from 'node:crypto';
import {
  DataUsePermissionViewSchema,
  type DataUseKind,
  type DataUsePermissionView,
  type DataUseState,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  DataLifecycleStateCorrupt,
  type DataLifecycleRepository,
} from '../../modules/data-lifecycle/data-lifecycle.js';

import type { SqliteDatabase } from './database.js';

interface PermissionRow {
  use_kind: string;
  state: string;
  generation: number;
}

/** SQLite adapter for DataLifecycle; it only touches dl_* tables. */
export class SqliteDataLifecycleRepository implements DataLifecycleRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  getPermission(useKind: DataUseKind): DataUsePermissionView | null {
    const row = this.db.get<PermissionRow>(
      'SELECT use_kind, state, generation FROM dl_data_use_permissions WHERE use_kind = ?',
      useKind,
    );
    if (row === undefined) {
      return null;
    }
    const parsed = DataUsePermissionViewSchema.safeParse({
      useKind: row.use_kind,
      state: row.state,
      generation: row.generation,
    });
    if (!parsed.success) {
      throw new DataLifecycleStateCorrupt();
    }
    return parsed.data;
  }

  transitionPermission(useKind: DataUseKind, from: DataUseState, to: DataUseState): boolean {
    const result = this.db.run(
      `UPDATE dl_data_use_permissions
       SET state = ?, generation = generation + 1, updated_at_ms = ?
       WHERE use_kind = ? AND state = ?`,
      to,
      Date.now(),
      useKind,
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
}
