import type { PortableOwnerRestoreRecord, PortableOwnerRestoreWritePort } from '../../composition/portable-owner-records.js';
import type { SqliteDatabase } from './database.js';

export class SqliteDataLifecyclePortableRestoreRepository implements PortableOwnerRestoreWritePort {
  readonly ownerId = 'data-lifecycle' as const;
  private archiveRestoreEpoch: number | null = null;

  constructor(
    private readonly database: SqliteDatabase,
    private readonly restoredAtMs: number,
    private readonly targetRestoreEpoch: number,
  ) {
    if (!Number.isSafeInteger(targetRestoreEpoch) || targetRestoreEpoch < 0) {
      throw new Error('PORTABLE_TARGET_RESTORE_EPOCH_INVALID');
    }
  }

  writeRecord(record: PortableOwnerRestoreRecord): void {
    const body = record.body;
    if (record.recordType === 'RESTORE_EPOCH') {
      if (this.archiveRestoreEpoch !== null) throw new Error('PORTABLE_RESTORE_EPOCH_DUPLICATE');
      this.archiveRestoreEpoch = body.restoreEpoch as number;
      return;
    }
    if (record.recordType === 'DELETION_GENERATION') {
      this.database.run(
        `
        INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
        VALUES (?, ?, ?, ?)
      `,
        body.targetType as string,
        body.targetKey as string,
        body.generation as number,
        body.updatedAtMs as number,
      );
      return;
    }
    if (record.recordType === 'DELETION_TOMBSTONE') {
      this.database.exec(`CREATE TEMP TABLE IF NOT EXISTS portable_restore_tombstones (
        ordinal INTEGER PRIMARY KEY,
        tombstone_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_key TEXT NOT NULL,
        generation INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        source_generation INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      ) STRICT`);
      this.database.run(
        `
        INSERT INTO temp.portable_restore_tombstones (
          ordinal, tombstone_id, target_type, target_key, generation,
          source_id, source_generation, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
        record.ordinal,
        body.tombstoneId as string,
        body.targetType as string,
        body.targetKey as string,
        body.generation as number,
        body.sourceId as string,
        body.sourceGeneration as number,
        body.createdAtMs as number,
      );
      return;
    }
    throw new Error('PORTABLE_DATA_LIFECYCLE_RECORD_UNSUPPORTED');
  }

  finalize(): number {
    if (this.archiveRestoreEpoch === null) throw new Error('PORTABLE_RESTORE_EPOCH_MISSING');
    if (this.database.get("SELECT 1 FROM temp.sqlite_schema WHERE name = 'portable_restore_tombstones'") !== undefined) {
      this.database.run(`
        INSERT INTO dl_deletion_tombstones (
          tombstone_id, target_type, target_key, generation, source_id,
          source_generation, created_at_ms
        )
        SELECT tombstone_id, target_type, target_key, generation, source_id,
               source_generation, created_at_ms
        FROM temp.portable_restore_tombstones ORDER BY ordinal
      `);
      this.database.exec('DROP TABLE temp.portable_restore_tombstones');
    }
    const metadata = this.database.get<{ restore_epoch: number }>(`
      SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1
    `);
    if (metadata === undefined) throw new Error('PORTABLE_SCHEMA_METADATA_MISSING');
    const nextRestoreEpoch = Math.max(metadata.restore_epoch, this.targetRestoreEpoch, this.archiveRestoreEpoch) + 1;
    if (!Number.isSafeInteger(nextRestoreEpoch)) throw new Error('PORTABLE_RESTORE_EPOCH_OVERFLOW');
    this.database.run(`UPDATE sl_schema_metadata SET restore_epoch = ? WHERE metadata_id = 1`, nextRestoreEpoch);
    this.database.run(
      `
      UPDATE dl_owner_generation_watermarks
      SET permission_generation = COALESCE((SELECT SUM(current_generation) FROM dl_data_use_generations), 0),
          deletion_generation = COALESCE((SELECT SUM(generation) FROM dl_deletion_generations), 0),
          updated_at_ms = ?
      WHERE metadata_id = 1
    `,
      this.restoredAtMs,
    );
    const watermark = this.database.get<{ permission: number; deletion: number }>(`
      SELECT permission_generation AS permission, deletion_generation AS deletion
      FROM dl_owner_generation_watermarks WHERE metadata_id = 1
    `);
    if (
      watermark === undefined ||
      !Number.isSafeInteger(watermark.permission) ||
      !Number.isSafeInteger(watermark.deletion) ||
      watermark.permission < 0 ||
      watermark.deletion < 0
    ) {
      throw new Error('PORTABLE_GENERATION_WATERMARK_INVALID');
    }
    return nextRestoreEpoch;
  }
}
