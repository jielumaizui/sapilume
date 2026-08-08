import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import {
  parseLegacySourceTargetKey,
  parseSourceTargetKey,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';

/**
 * SQL side of encrypted backup/restore (F0-10, F1-02 scoped grants). All
 * backup/restore SQL lives here so the composition layer never writes
 * statements.
 *
 * Merge policy when the current database is still readable:
 * - DataUse grant set: the CURRENT database wins. A backup never silently
 *   re-grants or re-revokes a data use; revoked or absent grants are never
 *   widened by an older backup.
 * - DataUse generations: per use kind keep the maximum; a backup must not
 *   lower a known permission epoch.
 * - DeletionGeneration: per target keep the maximum; a backup must not lower
 *   a known deletion barrier.
 * - DeletionTombstones: union by id; known deletes survive a restore.
 * - Installation, settings, typed configuration values/revisions, model
 *   profile non-secret state and web sessions are machine-local truth: the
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
  dataUseGrants: number;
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
    dataUseGrants: countOf(db, 'SELECT COUNT(*) AS n FROM dl_data_use_grants'),
  };
}

/**
 * Authenticated-inventory validation for a staging database that has NOT been
 * migrated yet: the five legacy counts always match exactly; the scoped
 * grant count is enforced whenever the manifest recorded one (F1-02+). A
 * pre-0019 archive carries no grant count, and its pre-migration staging has
 * no grants table to count.
 */
export function backupInventoryDisagrees(
  db: SqliteDatabase,
  expected: {
    projects: number;
    sources: number;
    sourceRevisions: number;
    pendingInboxEvents: number;
    deletionTombstones: number;
    dataUseGrants: number | null;
  },
): boolean {
  if (
    expected.projects !== countOf(db, 'SELECT COUNT(*) AS n FROM uc_projects') ||
    expected.sources !== countOf(db, 'SELECT COUNT(*) AS n FROM se_sources') ||
    expected.sourceRevisions !== countOf(db, 'SELECT COUNT(*) AS n FROM se_source_revisions') ||
    expected.pendingInboxEvents !==
      countOf(db, "SELECT COUNT(*) AS n FROM lag_connector_inbox WHERE status = 'accepted'") ||
    expected.deletionTombstones !== countOf(db, 'SELECT COUNT(*) AS n FROM dl_deletion_tombstones')
  ) {
    return true;
  }
  if (expected.dataUseGrants === null) {
    return false;
  }
  const grantsTable = db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dl_data_use_grants'",
  );
  const actualGrants =
    grantsTable === undefined
      ? null
      : countOf(db, 'SELECT COUNT(*) AS n FROM dl_data_use_grants');
  return expected.dataUseGrants !== actualGrants;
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
  const generationState = db.get<{ total: number; invalid: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN use_kind IN ('NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY',
                                       'MANUAL_FILE_IMPORT', 'COGNITION_MODEL_PROCESSING')
                      AND current_generation >= 1
                     THEN 0 ELSE 1 END) AS invalid
     FROM dl_data_use_generations`,
  );
  if (generationState?.total !== 4 || (generationState.invalid ?? 0) !== 0) {
    return 'embedded database has invalid DataUse generation state';
  }
  const invalidGrants = countOf(
    db,
    `SELECT COUNT(*) AS n FROM dl_data_use_grants
     WHERE use_kind NOT IN ('NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY',
                            'MANUAL_FILE_IMPORT', 'COGNITION_MODEL_PROCESSING')
        OR state NOT IN ('active', 'revoked')
        OR generation < 1
        OR retention_policy != 'KEEP_UNTIL_USER_DELETES'
        OR (processing_location IS NOT NULL AND processing_location NOT IN ('LOCAL', 'REMOTE'))
        OR (profile_generation IS NOT NULL AND profile_generation < 1)`,
  );
  if (invalidGrants !== 0) {
    return 'embedded database has invalid DataUseGrant state';
  }
  const displayCacheVersions = db.get<{ total: number; invalid: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN version_kind IN ('permission', 'deletion')
                          AND version >= 1
                     THEN 0 ELSE 1 END) AS invalid
     FROM dl_display_cache_versions`,
  );
  if (displayCacheVersions?.total !== 2 || (displayCacheVersions.invalid ?? 0) !== 0) {
    return 'embedded database has invalid display-cache version state';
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
  const targetKeys = db.all<{ target_key: string; source_id: string | null }>(
    `SELECT DISTINCT target_key, source_id
     FROM dl_deletion_tombstones WHERE target_type = 'source'`,
  );
  if (
    targetKeys.some(
      (row) => {
        if (
          row.source_id !== null &&
          (row.source_id.length === 0 || row.source_id.includes('\u0000'))
        ) {
          return true;
        }
        if (parseSourceTargetKey(row.target_key) !== null) {
          return false;
        }
        if (parseLegacySourceTargetKey(row.target_key) !== null) {
          return false;
        }
        // F1-10 manual-source barriers use the canonical source id as key;
        // unlike historical composite keys, their persisted mapping must be
        // exact so restore can rebuild the full SOURCE_ID participant graph.
        return row.source_id !== row.target_key;
      },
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
              OR inbox.source_revision_id IS NOT NULL OR inbox.source_generation IS NOT NULL
              OR inbox.retry_count != 0 OR inbox.last_error_code IS NOT NULL
              OR inbox.claim_token IS NOT NULL OR inbox.claimed_at_ms IS NOT NULL
              OR inbox.lease_until_ms IS NOT NULL))
        OR (inbox.status = 'running' AND (inbox.payload IS NULL OR inbox.turn_id IS NULL
              OR inbox.processed_at_ms IS NOT NULL OR inbox.next_retry_at_ms IS NOT NULL
              OR inbox.source_revision_id IS NOT NULL OR inbox.source_generation IS NOT NULL
              OR inbox.claim_token IS NULL OR inbox.claimed_at_ms IS NULL
              OR inbox.lease_until_ms IS NULL))
        OR (inbox.status = 'retry_wait' AND (inbox.payload IS NULL OR inbox.turn_id IS NULL
              OR inbox.processed_at_ms IS NOT NULL OR inbox.next_retry_at_ms IS NULL
              OR inbox.last_error_code IS NULL
              OR inbox.source_revision_id IS NOT NULL OR inbox.source_generation IS NOT NULL
              OR inbox.claim_token IS NOT NULL OR inbox.claimed_at_ms IS NOT NULL
              OR inbox.lease_until_ms IS NOT NULL))
        OR (inbox.status = 'committed' AND (inbox.payload IS NOT NULL
              OR inbox.processed_at_ms IS NULL OR inbox.next_retry_at_ms IS NOT NULL
              OR inbox.last_error_code IS NOT NULL
              OR inbox.claim_token IS NOT NULL OR inbox.claimed_at_ms IS NOT NULL
              OR inbox.lease_until_ms IS NOT NULL))
        OR (inbox.status IN ('discarded', 'failed') AND (inbox.payload IS NOT NULL
              OR inbox.processed_at_ms IS NULL OR inbox.next_retry_at_ms IS NOT NULL
              OR inbox.last_error_code IS NULL OR inbox.source_revision_id IS NOT NULL
              OR inbox.source_generation IS NOT NULL
              OR inbox.claim_token IS NOT NULL OR inbox.claimed_at_ms IS NOT NULL
              OR inbox.lease_until_ms IS NOT NULL))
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
         AND revision.stop_cycle IS NULL AND revision.stop_hook_active IS NULL
         AND revision.native_turn_id IS NOT NULL)
       OR
       (revision.revision_kind = 'ASSISTANT_STOP_OBSERVED'
         AND revision.stop_cycle >= 1 AND revision.stop_hook_active IN (0, 1)
         AND revision.native_turn_id IS NOT NULL)
       OR
       (revision.revision_kind = 'MANUAL_FILE_IMPORTED'
         AND revision.turn_id IS NULL AND revision.native_turn_id IS NULL
         AND revision.stop_cycle IS NULL AND revision.stop_hook_active IS NULL
         AND revision.agent_session_generation IS NULL)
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
           OR (evidence.role = 'DOCUMENT'
               AND revision.revision_kind = 'MANUAL_FILE_IMPORTED')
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
  // F1 spans: every Evidence carries exactly one canonical full-body range
  // (start zero, end the exact UTF-8 byte length, hashing to the content
  // object's digest). Extra file paragraph spans must stay proper sub-ranges.
  const invalidSpans = countOf(
    db,
    `SELECT COUNT(*) AS n FROM se_evidence AS evidence
     WHERE (
       SELECT COUNT(*)
       FROM se_evidence_spans AS span
       JOIN se_source_revisions AS revision
         ON revision.source_revision_id = evidence.source_revision_id
       JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE span.evidence_id = evidence.evidence_id
         AND span.start_utf8_byte = 0
         AND span.end_utf8_byte = length(CAST(content.payload AS BLOB))
         AND span.quote_sha256 = content.sha256
     ) != 1
     OR EXISTS (
       SELECT 1
       FROM se_evidence_spans AS span
       JOIN se_source_revisions AS revision
         ON revision.source_revision_id = evidence.source_revision_id
       JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE span.evidence_id = evidence.evidence_id
         AND NOT (
           span.start_utf8_byte = 0
           AND span.end_utf8_byte = length(CAST(content.payload AS BLOB))
         )
         AND (
           span.end_utf8_byte <= span.start_utf8_byte
           OR span.end_utf8_byte > length(CAST(content.payload AS BLOB))
         )
     )`,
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
    db.get('SELECT COUNT(*) AS n FROM dl_data_use_generations');
    db.get('SELECT COUNT(*) AS n FROM dl_data_use_grants');
    db.get('SELECT COUNT(*) AS n FROM dl_deletion_generations');
    db.get('SELECT COUNT(*) AS n FROM dl_deletion_tombstones');
    db.get('SELECT COUNT(*) AS n FROM dl_display_cache_versions');
    db.get('SELECT COUNT(*) AS n FROM app_installations');
    db.get('SELECT COUNT(*) AS n FROM app_settings');
    db.get('SELECT COUNT(*) AS n FROM app_web_sessions');
    db.get('SELECT COUNT(*) AS n FROM app_activity_log');
    db.get('SELECT COUNT(*) AS n FROM app_needs_attention');
    db.get('SELECT COUNT(*) AS n FROM app_gap_marker_projection_receipts');
    db.get('SELECT COUNT(*) AS n FROM app_configuration_values');
    db.get('SELECT COUNT(*) AS n FROM uc_cognition_model_profiles');
    return true;
  } catch {
    return false;
  }
}

interface UseGenerationRow {
  use_kind: string;
  current_generation: number;
  updated_at_ms: number;
}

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

interface ConfigurationValueRow {
  key: string;
  value_json: string;
  revision: number;
  updated_at_ms: number;
}

interface ConfigurationRevisionRow {
  revision_id: string;
  key: string;
  value_json: string | null;
  expected_revision: number;
  applied_revision: number;
  apply_mode: string;
  result: string;
  created_at_ms: number;
  previous_value_json: string | null;
  reason_code: string;
}

interface ModelProfileRow {
  profile_id: string;
  adapter_kind: string;
  endpoint_url: string;
  model_id: string;
  processing_location: string;
  credential_ref: string | null;
  credential_fingerprint: string | null;
  input_budget_tokens: number;
  output_budget_tokens: number;
  state: string;
  generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface DeletionGenerationRow {
  target_type: string;
  target_key: string;
  generation: number;
  updated_at_ms: number;
}

interface DisplayCacheVersionRow {
  version_kind: 'permission' | 'deletion';
  version: number;
  updated_at_ms: number;
}

interface TombstoneRow {
  tombstone_id: string;
  target_type: string;
  target_key: string;
  generation: number;
  source_generation: number;
  source_id: string | null;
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
  const useGenerations = current.all<UseGenerationRow>(
    'SELECT use_kind, current_generation, updated_at_ms FROM dl_data_use_generations',
  );
  const grants = current.all<GrantRow>(
    `SELECT permission_id, use_kind, user_id, agent_registration_id, project_id,
            source_id, operation_id, processing_location, provider_id,
            profile_generation, state, generation, retention_policy,
            created_at_ms, updated_at_ms
     FROM dl_data_use_grants`,
  );
  const generations = current.all<DeletionGenerationRow>(
    'SELECT target_type, target_key, generation, updated_at_ms FROM dl_deletion_generations',
  );
  const displayCacheVersions = current.all<DisplayCacheVersionRow>(
    `SELECT version_kind, version, updated_at_ms
     FROM dl_display_cache_versions`,
  );
  const tombstones = current.all<TombstoneRow>(
    `SELECT tombstone_id, target_type, target_key, generation,
            source_generation, source_id, created_at_ms
     FROM dl_deletion_tombstones`,
  );
  const installations = current.all<InstallationRow>(
    'SELECT installation_id, control_center_port, created_at_ms FROM app_installations',
  );
  const settings = current.all<SettingRow>('SELECT key, value, updated_at_ms FROM app_settings');
  const configurationValues = current.all<ConfigurationValueRow>(
    'SELECT key, value_json, revision, updated_at_ms FROM app_configuration_values',
  );
  const configurationRevisions = current.all<ConfigurationRevisionRow>(
    `SELECT revision_id, key, value_json, expected_revision, applied_revision,
            apply_mode, result, created_at_ms, previous_value_json, reason_code
     FROM app_configuration_revisions`,
  );
  const modelProfiles = current.all<ModelProfileRow>(
    `SELECT profile_id, adapter_kind, endpoint_url, model_id, processing_location,
            credential_ref, credential_fingerprint, input_budget_tokens,
            output_budget_tokens, state, generation,
            created_at_ms, updated_at_ms
     FROM uc_cognition_model_profiles`,
  );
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
    // Permission epochs never move backwards: per use kind the stronger
    // generation survives. The grant set itself comes from the CURRENT
    // database, so a revoked or absent grant is never widened by the backup.
    // Grants are insert-only over time, so every grant id the staged import
    // operations reference exists in this replacement set.
    for (const row of useGenerations) {
      staging.run(
        `INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT (use_kind) DO UPDATE SET
           current_generation = MAX(dl_data_use_generations.current_generation, excluded.current_generation),
           updated_at_ms = MAX(dl_data_use_generations.updated_at_ms, excluded.updated_at_ms)`,
        row.use_kind,
        row.current_generation,
        row.updated_at_ms,
      );
    }
    staging.run('DELETE FROM dl_data_use_grants');
    const danglingKinds = new Set<string>();
    for (const row of grants) {
      // Scoped references point at content objects (Project/Agent/Source)
      // that the restored backup may not contain. A grant whose scope
      // dangles cannot even exist in this database (its FK target is gone);
      // it is dropped, never resurrected as active or revoked scope.
      const projectDangling =
        row.project_id !== null &&
        staging.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM uc_projects WHERE project_id = ?',
          row.project_id,
        )?.n === 0;
      const agentDangling =
        row.agent_registration_id !== null &&
        staging.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM uc_agent_registrations WHERE agent_registration_id = ?',
          row.agent_registration_id,
        )?.n === 0;
      const sourceDangling =
        row.source_id !== null &&
        staging.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM se_sources WHERE source_id = ?',
          row.source_id,
        )?.n === 0;
      if (projectDangling || agentDangling || sourceDangling) {
        danglingKinds.add(row.use_kind);
        continue;
      }
      staging.run(
        `INSERT INTO dl_data_use_grants (
           permission_id, use_kind, user_id, agent_registration_id, project_id,
           source_id, operation_id, processing_location, provider_id,
           profile_generation, state, generation, retention_policy,
           created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.permission_id,
        row.use_kind,
        row.user_id,
        row.agent_registration_id,
        row.project_id,
        row.source_id,
        row.operation_id,
        row.processing_location,
        row.provider_id,
        row.profile_generation,
        row.state,
        row.generation,
        row.retention_policy,
        row.created_at_ms,
        row.updated_at_ms,
      );
    }
    if (danglingKinds.size > 0) {
      // Dropping dangling grants is a grant-set change on every affected use
      // kind: its epoch moves once more above both timelines.
      const now = Date.now();
      for (const useKind of danglingKinds) {
        staging.run(
          `UPDATE dl_data_use_generations
           SET current_generation = current_generation + 1, updated_at_ms = ?
           WHERE use_kind = ?`,
          now,
          useKind,
        );
      }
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
    // Browser display records are disposable support state. Preserve the
    // strongest eligibility version from both timelines, then advance both
    // dimensions once because a restore can replace visible content and
    // authorization facts atomically underneath an already-open browser.
    for (const row of displayCacheVersions) {
      staging.run(
        `INSERT INTO dl_display_cache_versions (version_kind, version, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT (version_kind) DO UPDATE SET
           version = MAX(dl_display_cache_versions.version, excluded.version),
           updated_at_ms = MAX(dl_display_cache_versions.updated_at_ms, excluded.updated_at_ms)`,
        row.version_kind,
        row.version,
        row.updated_at_ms,
      );
    }
    const restoreCacheVersionAt = Date.now();
    if (
      staging.run(
        `UPDATE dl_display_cache_versions
         SET version = version + 1, updated_at_ms = ?`,
        restoreCacheVersionAt,
      ).changes !== 2
    ) {
      throw new Error('display-cache version state is incomplete during restore merge');
    }
    for (const row of tombstones) {
      const collision = staging.get<TombstoneRow>(
        `SELECT tombstone_id, target_type, target_key, generation,
                source_generation, source_id, created_at_ms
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
                source_generation, source_id, created_at_ms
         FROM dl_deletion_tombstones
         WHERE target_type = ? AND target_key = ?`,
        row.target_type,
        row.target_key,
      );
      if (sameTarget === undefined) {
        staging.run(
          `INSERT INTO dl_deletion_tombstones
             (tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          row.tombstone_id,
          row.target_type,
          row.target_key,
          row.generation,
          row.source_generation,
          row.source_id,
          row.created_at_ms,
        );
      } else {
        if (
          sameTarget.source_id !== null &&
          row.source_id !== null &&
          sameTarget.source_id !== row.source_id
        ) {
          throw new Error('deletion Tombstone source mapping conflicts across restore timelines');
        }
        staging.run(
          `UPDATE dl_deletion_tombstones
           SET generation = MAX(generation, ?),
               source_generation = MAX(source_generation, ?),
               source_id = COALESCE(source_id, ?),
               created_at_ms = MAX(created_at_ms, ?)
           WHERE tombstone_id = ?`,
          row.generation,
          row.source_generation,
          row.source_id,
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
    // Typed configuration and model profile non-secret state are machine-local
    // truth: the CURRENT database replaces the staged rows, and a profile
    // generation carried by a scoped grant keeps referring to the same facts.
    staging.run('DELETE FROM app_configuration_values');
    for (const row of configurationValues) {
      staging.run(
        'INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms) VALUES (?, ?, ?, ?)',
        row.key,
        row.value_json,
        row.revision,
        row.updated_at_ms,
      );
    }
    staging.run('DELETE FROM app_configuration_revisions');
    for (const row of configurationRevisions) {
      staging.run(
        `INSERT INTO app_configuration_revisions
           (revision_id, key, value_json, expected_revision, applied_revision,
            apply_mode, result, created_at_ms, previous_value_json, reason_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.revision_id,
        row.key,
        row.value_json,
        row.expected_revision,
        row.applied_revision,
        row.apply_mode,
        row.result,
        row.created_at_ms,
        row.previous_value_json,
        row.reason_code,
      );
    }
    staging.run('DELETE FROM uc_cognition_model_profiles');
    for (const row of modelProfiles) {
      staging.run(
        `INSERT INTO uc_cognition_model_profiles
           (profile_id, adapter_kind, endpoint_url, model_id, processing_location,
            credential_ref, credential_fingerprint, input_budget_tokens,
            output_budget_tokens, state, generation,
            created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.profile_id,
        row.adapter_kind,
        row.endpoint_url,
        row.model_id,
        row.processing_location,
        row.credential_ref,
        row.credential_fingerprint,
        row.input_budget_tokens,
        row.output_budget_tokens,
        row.state,
        row.generation,
        row.created_at_ms,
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
 * Unreadable-current-database path: the backup's own grant set must never
 * take effect (default deny). Every use kind moves to a fresh generation
 * above the backup's own epoch and every active grant is revoked, so the
 * restored state starts with an empty active grant set. Owner tables with
 * the lag_/ar_/se_/cg_/ct_ prefixes are never touched here: the caller
 * drives the capture owner's discard of unverified accepted events through
 * the same registry used at boot.
 */
export function forceDefaultDenyPermissions(staging: SqliteDatabase, nowMs: number): void {
  staging.run(
    'UPDATE dl_data_use_generations SET current_generation = current_generation + 1, updated_at_ms = ?',
    nowMs,
  );
  staging.run(
    `UPDATE dl_data_use_grants
     SET state = 'revoked',
         generation = (
           SELECT generation_row.current_generation
           FROM dl_data_use_generations AS generation_row
           WHERE generation_row.use_kind = dl_data_use_grants.use_kind
         ),
         updated_at_ms = ?
     WHERE state = 'active'`,
    nowMs,
  );
  // This path may replace content and always changes permission truth. A
  // browser cache is therefore ineligible on both axes after the switch.
  if (
    staging.run(
      `UPDATE dl_display_cache_versions
       SET version = version + 1, updated_at_ms = ?`,
      nowMs,
    ).changes !== 2
  ) {
    throw new Error('display-cache version state is incomplete during default deny');
  }
}
