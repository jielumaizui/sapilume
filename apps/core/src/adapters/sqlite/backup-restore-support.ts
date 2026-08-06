import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import {
  parseLegacySourceTargetKey,
  parseSourceTargetKey,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';

/**
 * SQL side of encrypted backup/restore (F0-10). All backup/restore SQL lives
 * here so the composition layer never writes statements.
 *
 * Merge policy when the current database is still readable:
 * - DataUsePermission rows: the CURRENT database wins. A backup never
 *   silently re-grants or re-revokes a data use.
 * - DeletionGeneration: per target keep the maximum; a backup must not lower
 *   a known deletion barrier.
 * - DeletionTombstones: union by id; known deletes survive a restore.
 * - Installation, settings and web sessions are machine-local truth: the
 *   CURRENT database replaces the staged rows (the session that drives the
 *   restore keeps working after the switch).
 * Current support facts also survive: activity is unioned, current
 * Needs-Attention decisions win per issue key, and GapMarker projection
 * receipts are unioned. A projected marker has already been removed from the
 * filesystem, so replacing these rows from an older backup would erase the
 * only remaining evidence of a connector gap.
 * Everything else (projects, bindings, evidence, inbox and runtime state)
 * comes from the backup.
 */

export interface BackupInventoryCounts {
  projects: number;
  sources: number;
  sourceRevisions: number;
  pendingInboxEvents: number;
  deletionTombstones: number;
}

function countOf(db: SqliteDatabase, sql: string): number {
  return db.get<{ n: number }>(sql)?.n ?? 0;
}

/** Content inventory recorded in the manifest and shown on restore preview. */
export function readBackupInventory(db: SqliteDatabase): BackupInventoryCounts {
  return {
    projects: countOf(db, 'SELECT COUNT(*) AS n FROM uc_projects'),
    sources: countOf(db, 'SELECT COUNT(*) AS n FROM se_sources'),
    sourceRevisions: countOf(db, 'SELECT COUNT(*) AS n FROM se_source_revisions'),
    pendingInboxEvents: countOf(
      db,
      "SELECT COUNT(*) AS n FROM lag_connector_inbox WHERE status = 'accepted'",
    ),
    deletionTombstones: countOf(db, 'SELECT COUNT(*) AS n FROM dl_deletion_tombstones'),
  };
}

export function maxAppliedMigrationVersion(db: SqliteDatabase): number {
  return db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM app_schema_migrations')?.v ?? 0;
}

/** Full integrity check of a database (used on staged snapshots). */
export function databaseIntegrityOk(db: SqliteDatabase): boolean {
  const rows = db.all<{ integrity_check: string }>('PRAGMA integrity_check');
  return rows.length === 1 && rows[0]?.integrity_check === 'ok';
}

/** Semantic invariants required before a staged database can become live. */
export function restorableDatabaseIssue(
  db: SqliteDatabase,
  expectedInstallationId: string,
): string | null {
  if (db.all<Record<string, unknown>>('PRAGMA foreign_key_check').length > 0) {
    return 'embedded database has foreign-key violations';
  }
  const permissionState = db.get<{ total: number; invalid: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN use_kind IN ('NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY')
                      AND state IN ('granted', 'revoked') AND generation >= 1
                     THEN 0 ELSE 1 END) AS invalid
     FROM dl_data_use_permissions`,
  );
  if (permissionState?.total !== 2 || (permissionState.invalid ?? 0) !== 0) {
    return 'embedded database has invalid DataUsePermission state';
  }
  const installations = db.all<{ installation_id: string }>(
    'SELECT installation_id FROM app_installations',
  );
  if (installations.length > 1) {
    return 'embedded database has multiple installation owners';
  }
  if (
    installations.length === 1 &&
    installations[0]?.installation_id !== expectedInstallationId
  ) {
    return 'manifest installation does not match the embedded database';
  }
  const users = db.get<{ users: number; invalid: number }>(
    `SELECT COUNT(*) AS users,
            SUM(CASE WHEN onboarding_step IN ('bookmark', 'language', 'done')
                      AND (onboarding_step != 'done' OR locale IS NOT NULL)
                     THEN 0 ELSE 1 END) AS invalid
     FROM uc_users`,
  );
  if ((users?.users ?? 0) > 1 || (users?.invalid ?? 0) !== 0) {
    return 'embedded database has an invalid UserControl owner';
  }
  const uncoveredTombstones = countOf(
    db,
    `SELECT COUNT(*) AS n
     FROM dl_deletion_tombstones AS tombstone
     WHERE tombstone.target_type != 'source'
        OR NOT EXISTS (
          SELECT 1 FROM dl_deletion_generations AS generation
          WHERE generation.target_type = tombstone.target_type
            AND generation.target_key = tombstone.target_key
            AND generation.generation >= tombstone.generation
        )`,
  );
  if (uncoveredTombstones !== 0) {
    return 'embedded database has a Tombstone without its deletion barrier';
  }
  const targetKeys = db.all<{ target_key: string }>(
    "SELECT DISTINCT target_key FROM dl_deletion_tombstones WHERE target_type = 'source'",
  );
  if (
    targetKeys.some(
      (row) =>
        parseSourceTargetKey(row.target_key) === null &&
        parseLegacySourceTargetKey(row.target_key) === null,
    )
  ) {
    return 'embedded database has an ambiguous source Tombstone identity';
  }
  const invalidOperations = countOf(
    db,
    `SELECT COUNT(*) AS n
     FROM dl_lifecycle_operations AS operation
     WHERE NOT EXISTS (
       SELECT 1 FROM dl_lifecycle_participant_results AS participant
       WHERE participant.operation_id = operation.operation_id
     )
        OR (operation.status = 'completed' AND EXISTS (
          SELECT 1 FROM dl_lifecycle_participant_results AS participant
          WHERE participant.operation_id = operation.operation_id
            AND participant.status != 'completed'
        ))
        OR (operation.status = 'pending' AND NOT EXISTS (
          SELECT 1 FROM dl_lifecycle_participant_results AS participant
          WHERE participant.operation_id = operation.operation_id
            AND participant.status = 'pending'
        ))
        OR (operation.status = 'pending' AND EXISTS (
          SELECT 1 FROM dl_lifecycle_participant_results AS participant
          WHERE participant.operation_id = operation.operation_id
            AND participant.status IN ('failed', 'blocked')
        ))
        OR (operation.status = 'failed' AND (
          EXISTS (
            SELECT 1 FROM dl_lifecycle_participant_results AS participant
            WHERE participant.operation_id = operation.operation_id
              AND participant.status = 'pending'
          )
          OR NOT EXISTS (
            SELECT 1 FROM dl_lifecycle_participant_results AS participant
            WHERE participant.operation_id = operation.operation_id
              AND participant.status = 'failed'
          )
        ))`,
  );
  if (invalidOperations !== 0) {
    return 'embedded database has inconsistent deletion-operation receipts';
  }
  const invalidStopCycleOwners = countOf(
    db,
    `SELECT COUNT(*) AS n FROM lag_connector_turns AS turn
     WHERE turn.last_stop_cycle < COALESCE((
       SELECT MAX(inbox.stop_cycle) FROM lag_connector_inbox AS inbox
       WHERE inbox.turn_id = turn.turn_id
         AND inbox.event_kind = 'ASSISTANT_STOP_OBSERVED'
     ), 0)
        OR turn.last_stop_cycle < COALESCE((
          SELECT MAX(revision.stop_cycle) FROM se_source_revisions AS revision
          WHERE revision.turn_id = turn.turn_id
            AND revision.revision_kind = 'ASSISTANT_STOP_OBSERVED'
        ), 0)`,
  );
  if (invalidStopCycleOwners !== 0) {
    return 'embedded database has a ConnectorTurn Stop cycle behind its events';
  }
  const invalidInbox = countOf(
    db,
    `SELECT COUNT(*) AS n FROM lag_connector_inbox AS inbox
     WHERE (inbox.status = 'accepted' AND (inbox.payload IS NULL OR inbox.turn_id IS NULL
              OR inbox.processed_at_ms IS NOT NULL OR inbox.next_retry_at_ms IS NULL
              OR inbox.source_revision_id IS NOT NULL OR inbox.source_generation IS NOT NULL))
        OR (inbox.status = 'committed' AND (inbox.payload IS NOT NULL
              OR inbox.processed_at_ms IS NULL OR inbox.next_retry_at_ms IS NOT NULL
              OR inbox.last_error_code IS NOT NULL))
        OR (inbox.status IN ('discarded', 'failed') AND (inbox.payload IS NOT NULL
              OR inbox.processed_at_ms IS NULL OR inbox.next_retry_at_ms IS NOT NULL
              OR inbox.last_error_code IS NULL OR inbox.source_revision_id IS NOT NULL
              OR inbox.source_generation IS NOT NULL))
        OR (inbox.project_resolution != 'LEGACY_UNSCOPED' AND inbox.identity_key != (
              'codex' || char(0) || inbox.connector_installation_id || char(0)
              || inbox.native_session_id || char(0) || inbox.native_turn_id || char(0)
              || inbox.event_kind
              || CASE WHEN inbox.event_kind = 'ASSISTANT_STOP_OBSERVED'
                   THEN char(0) || inbox.bridge_request_id ELSE '' END))
        OR (inbox.project_resolution = 'LEGACY_UNSCOPED'
              AND (inbox.turn_id IS NOT NULL OR inbox.status = 'accepted'))
        OR (inbox.project_resolution != 'LEGACY_UNSCOPED' AND NOT EXISTS (
          SELECT 1 FROM lag_connector_turns AS turn
          WHERE turn.turn_id = inbox.turn_id
            AND turn.agent_registration_id = inbox.agent_registration_id
            AND turn.connector_installation_id = inbox.connector_installation_id
            AND turn.native_session_id = inbox.native_session_id
            AND turn.native_turn_id = inbox.native_turn_id
            AND turn.agent_session_generation = inbox.agent_session_generation
            AND turn.project_id = inbox.project_id
            AND turn.project_resolution = inbox.project_resolution
            AND turn.capture_permission_generation = inbox.permission_generation
            AND turn.deletion_generation_observed = inbox.deletion_generation_observed
            AND (inbox.stop_cycle IS NULL OR turn.last_stop_cycle >= inbox.stop_cycle)
        ))
        OR (inbox.status = 'committed'
              AND inbox.project_resolution != 'LEGACY_UNSCOPED'
              AND (
                (inbox.source_revision_id IS NULL AND NOT EXISTS (
                  SELECT 1 FROM lag_connector_turns AS turn
                  WHERE turn.turn_id = inbox.turn_id AND turn.state = 'DELETED'
                ))
                OR
                (inbox.source_revision_id IS NOT NULL AND (
                  inbox.source_generation IS NULL OR NOT EXISTS (
                    SELECT 1
                    FROM se_source_revisions AS revision
                    JOIN se_sources AS source ON source.source_id = revision.source_id
                    JOIN se_content_objects AS content ON content.content_id = revision.content_id
                    WHERE revision.source_revision_id = inbox.source_revision_id
                      AND revision.turn_id = inbox.turn_id
                      AND revision.event_identity_key = inbox.identity_key
                      AND revision.acceptance_seq = inbox.acceptance_seq
                      AND revision.revision_kind = inbox.event_kind
                      AND revision.native_turn_id = inbox.native_turn_id
                      AND revision.stop_cycle IS inbox.stop_cycle
                      AND revision.stop_hook_active IS inbox.stop_hook_active
                      AND revision.agent_session_generation = inbox.agent_session_generation
                      AND revision.permission_generation = inbox.permission_generation
                      AND revision.deletion_generation_observed = inbox.deletion_generation_observed
                      AND revision.occurred_at_ms IS inbox.occurred_at_ms
                      AND revision.captured_at_ms = inbox.captured_at_ms
                      AND revision.received_at_ms = inbox.received_at_ms
                      AND source.source_generation = inbox.source_generation
                      AND content.sha256 = inbox.payload_sha256
                  )
                ))
              ))
        OR COALESCE((
          (inbox.event_kind = 'USER_PROMPT_SUBMITTED'
            AND inbox.stop_cycle IS NULL AND inbox.stop_hook_active IS NULL)
          OR
          (inbox.event_kind = 'ASSISTANT_STOP_OBSERVED'
            AND inbox.stop_cycle >= 1 AND inbox.stop_hook_active IN (0, 1))
        ), 0) = 0`,
  );
  if (invalidInbox !== 0) {
    return 'embedded database has invalid ConnectorInbox work state';
  }
  const invalidSourceRevisions = countOf(
    db,
    `SELECT COUNT(*) AS n FROM se_source_revisions AS revision
     WHERE COALESCE((
       (revision.revision_kind = 'USER_PROMPT_SUBMITTED'
         AND revision.stop_cycle IS NULL AND revision.stop_hook_active IS NULL)
       OR
       (revision.revision_kind = 'ASSISTANT_STOP_OBSERVED'
         AND revision.stop_cycle >= 1 AND revision.stop_hook_active IN (0, 1))
     ), 0) = 0
     OR NOT EXISTS (
       SELECT 1 FROM se_sources AS source
       WHERE source.source_id = revision.source_id
         AND source.project_id IS revision.project_id
     )
     OR (SELECT COUNT(*) FROM se_evidence AS evidence
         WHERE evidence.source_revision_id = revision.source_revision_id) != 1
     OR EXISTS (
       SELECT 1 FROM se_source_revisions AS duplicate
       WHERE duplicate.source_id = revision.source_id
         AND duplicate.revision_kind = 'ASSISTANT_STOP_OBSERVED'
         AND duplicate.stop_cycle = revision.stop_cycle
         AND duplicate.source_revision_id != revision.source_revision_id
     )`,
  );
  if (invalidSourceRevisions !== 0) {
    return 'embedded database has invalid SourceRevision event state';
  }
  const invalidEvidence = countOf(
    db,
    `SELECT COUNT(*) AS n FROM se_evidence AS evidence
     WHERE NOT EXISTS (
       SELECT 1 FROM se_source_revisions AS revision
       WHERE revision.source_revision_id = evidence.source_revision_id
         AND revision.project_id IS evidence.project_id
         AND (
           (evidence.role = 'USER' AND revision.revision_kind = 'USER_PROMPT_SUBMITTED')
           OR (evidence.role = 'AGENT_GENERATED'
               AND revision.revision_kind = 'ASSISTANT_STOP_OBSERVED')
         )
     )`,
  );
  if (invalidEvidence !== 0) {
    return 'embedded database has invalid Evidence state';
  }
  const invalidContextDeliveries = countOf(
    db,
    `SELECT COUNT(*) AS n FROM ar_context_delivery_results
     WHERE (outcome IN ('DELIVERED', 'TRUNCATED')) != (context_pack_identity IS NOT NULL)`,
  );
  if (invalidContextDeliveries !== 0) {
    return 'embedded database has invalid ContextDelivery result state';
  }
  const contentObjects = db.all<{ sha256: string; payload: string }>(
    'SELECT sha256, payload FROM se_content_objects',
  );
  if (
    contentObjects.some(
      (content) =>
        content.sha256 !==
        `sha256:${createHash('sha256').update(content.payload, 'utf8').digest('hex')}`,
    )
  ) {
    return 'embedded database has a SourceEvidence content digest mismatch';
  }
  // F1 spans are canonical full-body ranges: start at zero, end at the exact
  // UTF-8 byte length, and hash to the content object's digest.
  const invalidSpans = countOf(
    db,
    `SELECT COUNT(*) AS n
     FROM se_evidence_spans AS span
     JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
     JOIN se_source_revisions AS revision
       ON revision.source_revision_id = evidence.source_revision_id
     JOIN se_content_objects AS content ON content.content_id = revision.content_id
     WHERE span.start_utf8_byte != 0
        OR span.end_utf8_byte != length(CAST(content.payload AS BLOB))
        OR span.quote_sha256 != content.sha256`,
  );
  if (invalidSpans !== 0) {
    return 'embedded database has an invalid EvidenceSpan canonical range';
  }
  return null;
}

/** WAL checkpoint (TRUNCATE) so a database becomes a single self-contained file. */
export function checkpointTruncate(db: SqliteDatabase): void {
  db.pragmaValue('wal_checkpoint(TRUNCATE)');
}

/**
 * Light readability probe over exactly the tables the merge reads. Used to
 * distinguish "current database is unreadable" (restore needs the explicit
 * old-data confirmation) from a genuine merge failure (a bug, rethrown).
 */
export function databaseReadable(db: SqliteDatabase): boolean {
  try {
    db.get('SELECT COUNT(*) AS n FROM dl_data_use_permissions');
    db.get('SELECT COUNT(*) AS n FROM dl_deletion_generations');
    db.get('SELECT COUNT(*) AS n FROM dl_deletion_tombstones');
    db.get('SELECT COUNT(*) AS n FROM app_installations');
    db.get('SELECT COUNT(*) AS n FROM app_settings');
    db.get('SELECT COUNT(*) AS n FROM app_web_sessions');
    db.get('SELECT COUNT(*) AS n FROM app_activity_log');
    db.get('SELECT COUNT(*) AS n FROM app_needs_attention');
    db.get('SELECT COUNT(*) AS n FROM app_gap_marker_projection_receipts');
    return true;
  } catch {
    return false;
  }
}

interface PermissionRow {
  use_kind: string;
  state: string;
  generation: number;
  updated_at_ms: number;
}

interface DeletionGenerationRow {
  target_type: string;
  target_key: string;
  generation: number;
  updated_at_ms: number;
}

interface TombstoneRow {
  tombstone_id: string;
  target_type: string;
  target_key: string;
  generation: number;
  source_generation: number;
  created_at_ms: number;
}

interface InstallationRow {
  installation_id: string;
  control_center_port: number;
  created_at_ms: number;
}

interface SettingRow {
  key: string;
  value: string;
  updated_at_ms: number;
}

interface WebSessionRow {
  session_id: string;
  secret_hash: string;
  csrf_token_hash: string;
  created_at_ms: number;
  expires_at_ms: number;
  last_seen_at_ms: number;
}

interface ActivityRow {
  entry_id: string;
  kind: string;
  object_type: string;
  object_id: string;
  summary: string;
  created_at_ms: number;
}

interface NeedsAttentionRow {
  issue_id: string;
  code: string;
  object_key: string;
  state: string;
  detail: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface GapProjectionReceiptRow {
  marker_id: string;
  projected_at_ms: number;
}

/** Merges current safety/machine state into the staged database. Runs in its
 * own transaction; when the caller wraps it with the deletion replay, the
 * inner scope becomes a savepoint of that outer transaction. */
export function mergeCurrentSafetyStateIntoStaging(
  current: SqliteDatabase,
  staging: SqliteDatabase,
): void {
  const permissions = current.all<PermissionRow>(
    'SELECT use_kind, state, generation, updated_at_ms FROM dl_data_use_permissions',
  );
  const generations = current.all<DeletionGenerationRow>(
    'SELECT target_type, target_key, generation, updated_at_ms FROM dl_deletion_generations',
  );
  const tombstones = current.all<TombstoneRow>(
    'SELECT tombstone_id, target_type, target_key, generation, source_generation, created_at_ms FROM dl_deletion_tombstones',
  );
  const installations = current.all<InstallationRow>(
    'SELECT installation_id, control_center_port, created_at_ms FROM app_installations',
  );
  const settings = current.all<SettingRow>('SELECT key, value, updated_at_ms FROM app_settings');
  const webSessions = current.all<WebSessionRow>(
    'SELECT session_id, secret_hash, csrf_token_hash, created_at_ms, expires_at_ms, last_seen_at_ms FROM app_web_sessions',
  );
  const activity = current.all<ActivityRow>(
    'SELECT entry_id, kind, object_type, object_id, summary, created_at_ms FROM app_activity_log',
  );
  const needsAttention = current.all<NeedsAttentionRow>(
    `SELECT issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms
     FROM app_needs_attention`,
  );
  const gapReceipts = current.all<GapProjectionReceiptRow>(
    'SELECT marker_id, projected_at_ms FROM app_gap_marker_projection_receipts',
  );

  staging.transaction(() => {
    for (const row of permissions) {
      staging.run(
        `INSERT INTO dl_data_use_permissions (use_kind, state, generation, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (use_kind) DO UPDATE SET
           state = excluded.state,
           generation = excluded.generation,
           updated_at_ms = excluded.updated_at_ms`,
        row.use_kind,
        row.state,
        row.generation,
        row.updated_at_ms,
      );
    }
    for (const row of generations) {
      staging.run(
        `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (target_type, target_key) DO UPDATE SET
           generation = MAX(dl_deletion_generations.generation, excluded.generation),
           updated_at_ms = MAX(dl_deletion_generations.updated_at_ms, excluded.updated_at_ms)`,
        row.target_type,
        row.target_key,
        row.generation,
        row.updated_at_ms,
      );
    }
    for (const row of tombstones) {
      const collision = staging.get<TombstoneRow>(
        `SELECT tombstone_id, target_type, target_key, generation,
                source_generation, created_at_ms
         FROM dl_deletion_tombstones WHERE tombstone_id = ?`,
        row.tombstone_id,
      );
      if (
        collision !== undefined &&
        (collision.target_type !== row.target_type ||
          collision.target_key !== row.target_key ||
          collision.generation !== row.generation)
      ) {
        // IDs are transport identities, not deletion authority. Preserve the
        // backup deletion under a fresh id so an id collision cannot suppress
        // either the backup barrier or the current safety barrier.
        staging.run(
          'UPDATE dl_deletion_tombstones SET tombstone_id = ? WHERE tombstone_id = ?',
          `restore-collision-${randomUUID()}`,
          row.tombstone_id,
        );
      }
      const sameTarget = staging.get<TombstoneRow>(
        `SELECT tombstone_id, target_type, target_key, generation,
                source_generation, created_at_ms
         FROM dl_deletion_tombstones
         WHERE target_type = ? AND target_key = ?`,
        row.target_type,
        row.target_key,
      );
      if (sameTarget === undefined) {
        staging.run(
          `INSERT INTO dl_deletion_tombstones
             (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
          row.tombstone_id,
          row.target_type,
          row.target_key,
          row.generation,
          row.source_generation,
          row.created_at_ms,
        );
      } else {
        staging.run(
          `UPDATE dl_deletion_tombstones
           SET generation = MAX(generation, ?),
               source_generation = MAX(source_generation, ?),
               created_at_ms = MAX(created_at_ms, ?)
           WHERE tombstone_id = ?`,
          row.generation,
          row.source_generation,
          row.created_at_ms,
          sameTarget.tombstone_id,
        );
      }
    }
    staging.run('DELETE FROM app_installations');
    for (const row of installations) {
      staging.run(
        'INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, ?, ?)',
        row.installation_id,
        row.control_center_port,
        row.created_at_ms,
      );
    }
    for (const row of settings) {
      staging.run(
        `INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
        row.key,
        row.value,
        row.updated_at_ms,
      );
    }
    staging.run('DELETE FROM app_web_sessions');
    for (const row of webSessions) {
      staging.run(
        `INSERT INTO app_web_sessions
           (session_id, secret_hash, csrf_token_hash, created_at_ms, expires_at_ms, last_seen_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        row.session_id,
        row.secret_hash,
        row.csrf_token_hash,
        row.created_at_ms,
        row.expires_at_ms,
        row.last_seen_at_ms,
      );
    }
    for (const row of activity) {
      const collision = staging.get<ActivityRow>(
        `SELECT entry_id, kind, object_type, object_id, summary, created_at_ms
         FROM app_activity_log WHERE entry_id = ?`,
        row.entry_id,
      );
      if (
        collision !== undefined &&
        (collision.kind !== row.kind ||
          collision.object_type !== row.object_type ||
          collision.object_id !== row.object_id ||
          collision.summary !== row.summary ||
          collision.created_at_ms !== row.created_at_ms)
      ) {
        staging.run(
          'UPDATE app_activity_log SET entry_id = ? WHERE entry_id = ?',
          `restore-collision-${randomUUID()}`,
          row.entry_id,
        );
      }
      staging.run(
        `INSERT INTO app_activity_log
           (entry_id, kind, object_type, object_id, summary, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (entry_id) DO UPDATE SET
           kind = excluded.kind,
           object_type = excluded.object_type,
           object_id = excluded.object_id,
           summary = excluded.summary,
           created_at_ms = excluded.created_at_ms`,
        row.entry_id,
        row.kind,
        row.object_type,
        row.object_id,
        row.summary,
        row.created_at_ms,
      );
    }
    staging.run(
      `DELETE FROM app_activity_log WHERE entry_id NOT IN (
         SELECT entry_id FROM app_activity_log
         ORDER BY created_at_ms DESC, entry_id DESC LIMIT 1000
       )`,
    );
    for (const row of needsAttention) {
      // Preserve the current issue id as well as its state: a browser driving
      // the restore may already hold that id for a later dismiss command.
      staging.run(
        'DELETE FROM app_needs_attention WHERE issue_id = ? OR (code = ? AND object_key = ?)',
        row.issue_id,
        row.code,
        row.object_key,
      );
      staging.run(
        `INSERT INTO app_needs_attention
           (issue_id, code, object_key, state, detail, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        row.issue_id,
        row.code,
        row.object_key,
        row.state,
        row.detail,
        row.created_at_ms,
        row.updated_at_ms,
      );
    }
    for (const row of gapReceipts) {
      staging.run(
        `INSERT INTO app_gap_marker_projection_receipts
           (marker_id, projected_at_ms) VALUES (?, ?)
         ON CONFLICT (marker_id) DO UPDATE SET
           projected_at_ms = excluded.projected_at_ms`,
        row.marker_id,
        row.projected_at_ms,
      );
    }
  });
}

/**
 * Unreadable-current-database path: the backup's own permission state must
 * never take effect (default deny). Accepted payloads from an unverified
 * lineage cannot be executed safely and ConnectorInbox is only a short-lived
 * buffer, so they are terminally discarded and content-cleared with an audit
 * record instead of being parked forever in an ownerless state.
 */
export function forceDefaultDenyPermissions(staging: SqliteDatabase, nowMs: number): number {
  staging.run(
    "UPDATE dl_data_use_permissions SET state = 'revoked', generation = generation + 1, updated_at_ms = ?",
    nowMs,
  );
  const discarded = staging.run(
    `UPDATE lag_connector_inbox
     SET status = 'discarded', payload = NULL, processed_at_ms = ?, next_retry_at_ms = NULL,
         last_error_code = 'RESTORE_LINEAGE_UNCONFIRMED'
     WHERE status = 'accepted'`,
    nowMs,
  );
  if (discarded.changes > 0) {
    staging.run(
      `INSERT INTO app_activity_log
         (entry_id, kind, object_type, object_id, summary, created_at_ms)
       VALUES (lower(hex(randomblob(16))), 'RESTORE_UNVERIFIED_INBOX_DISCARDED',
               'connector-inbox', 'restore', ?, ?)`,
      `${discarded.changes} unverified accepted event(s) discarded`,
      nowMs,
    );
  }
  return discarded.changes;
}
