import { DataLifecycleStateCorrupt } from '../../modules/data-lifecycle/data-lifecycle.js';
import type {
  DataLifecyclePortableExportReadPort,
  PortableDeletionGeneration,
  PortableDeletionTombstone,
  PortableRestoreEpoch,
} from '../../modules/data-lifecycle/portable-export-contract.js';
import type { SqliteDatabase } from './database.js';

function validNonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validPositive(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

/** Snapshot reader for the exact DataLifecycle facts permitted by SAPPA01. */
export class SqliteDataLifecyclePortableExportRepository implements DataLifecyclePortableExportReadPort {
  constructor(private readonly db: SqliteDatabase) {}

  restoreEpoch(): PortableRestoreEpoch {
    const row = this.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1');
    if (row === undefined || !validNonnegative(row.restore_epoch)) throw new DataLifecycleStateCorrupt();
    return { restoreEpoch: row.restore_epoch };
  }

  *deletionGenerations(order: 'record' | 'key'): Iterable<PortableDeletionGeneration> {
    for (const row of this.db.iterate<{
      target_type: string;
      target_key: string;
      generation: number;
      updated_at_ms: number;
    }>(`
      SELECT target_type, target_key, generation, updated_at_ms
      FROM dl_deletion_generations
      ORDER BY ${order === 'record' ? 'json_array(target_type, target_key)' : 'target_type COLLATE BINARY, target_key'} COLLATE BINARY
    `)) {
      if (
        (row.target_type !== 'source' && row.target_type !== 'USER') ||
        Buffer.byteLength(row.target_key, 'utf8') === 0 ||
        !validNonnegative(row.generation) ||
        !validNonnegative(row.updated_at_ms)
      )
        throw new DataLifecycleStateCorrupt();
      yield {
        targetType: row.target_type,
        targetKey: row.target_key,
        generation: row.generation,
        updatedAtMs: row.updated_at_ms,
      };
    }
  }

  *deletionTombstones(order: 'record' | 'key'): Iterable<PortableDeletionTombstone> {
    for (const row of this.db.iterate<{
      tombstone_id: string;
      target_type: string;
      target_key: string;
      generation: number;
      source_generation: number | null;
      source_id: string | null;
      created_at_ms: number;
    }>(`
      SELECT tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms
      FROM dl_deletion_tombstones
      ORDER BY ${order === 'record' ? 'json_array(tombstone_id)' : 'tombstone_id'} COLLATE BINARY
    `)) {
      if (
        row.target_type !== 'source' ||
        row.source_generation === null ||
        row.source_id === null ||
        row.source_id !== row.target_key ||
        Buffer.byteLength(row.tombstone_id, 'utf8') === 0 ||
        Buffer.byteLength(row.target_key, 'utf8') === 0 ||
        !validPositive(row.generation) ||
        !validPositive(row.source_generation) ||
        !validNonnegative(row.created_at_ms)
      )
        throw new DataLifecycleStateCorrupt();
      yield {
        tombstoneId: row.tombstone_id,
        targetType: 'source',
        targetKey: row.target_key,
        generation: row.generation,
        sourceGeneration: row.source_generation,
        sourceId: row.source_id,
        createdAtMs: row.created_at_ms,
      };
    }
  }
}
