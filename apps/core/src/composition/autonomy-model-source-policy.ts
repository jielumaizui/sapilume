import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { AutonomyPolicy } from '../modules/user-control/autonomy-policy.js';
import { autonomySourceSelected } from '../modules/user-control/autonomy-envelope.js';

/** Read current Source and UC metadata from their original owners. */
export function autonomyModelSourcePolicy(database: SqliteDatabase): (sourceId: string) => boolean {
  const policy = new AutonomyPolicy(new SqliteConfigurationRepository(database));
  return (sourceId) => {
    const envelope = policy.readEffective().envelope;
    return (
      (envelope === null || autonomySourceSelected(envelope, sourceId)) &&
      database.get(
        `SELECT 1 FROM se_sources WHERE source_id = ? AND lifecycle_state = 'ACTIVE'
       AND NOT EXISTS (SELECT 1 FROM dl_deletion_tombstones WHERE lower(target_type) = 'source' AND target_key = ?)`,
        sourceId,
        sourceId,
      ) !== undefined
    );
  };
}
