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
}
