import { reconcileModelProfiles } from './backup-restore-model-profiles.js';
import { randomUUID } from 'node:crypto';
import type { BackupInventory } from '../../composition/backup-archive.js';
import { parseDataUseScopeJson } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { parseModelDestinationJson } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import { SqliteEvolutionRepository } from './evolution-repository.js';
import { GLOBAL_SCHEMA_FAMILY, GLOBAL_SCHEMA_PAYLOAD_KIND } from './migrations.js';
import { discardRestoredPortableArchiveOperations } from './portable-archive-operation-repository.js';

interface SchemaMetadata {
  schema_family: string;
  payload_kind: string;
  schema_version: number;
  restore_epoch: number;
}

type Row = Record<string, SqliteValue>;

export interface CurrentSecuritySnapshot {
  readonly installation: readonly Row[];
  readonly users: readonly Row[];
  readonly registrations: readonly Row[];
  readonly preferences: readonly Row[];
  readonly bindings: readonly Row[];
  readonly modelProfiles: readonly Row[];
  readonly modelRoleActivation: readonly Row[];
  readonly credentialCleanups: readonly Row[];
  readonly dataUseGenerations: readonly Row[];
  readonly dataUseGrants: readonly Row[];
  readonly deletionGenerations: readonly Row[];
  readonly deletionTombstones: readonly Row[];
  readonly restoreEpoch: number;
}

const NON_TERMINAL_COGNITION_STATES = ['received', 'waiting_for_evidence', 'target_resolved', 'interpreting', 'retry_pending', 'applying'] as const;

export function databaseIntegrityOk(db: SqliteDatabase): boolean {
  const quick = db.get<{ quick_check: string }>('PRAGMA quick_check');
  return quick?.quick_check === 'ok' && databaseForeignKeysOk(db);
}

export function databaseForeignKeysOk(db: SqliteDatabase): boolean {
  return db.all('PRAGMA foreign_key_check').length === 0;
}

export function databaseReadable(db: SqliteDatabase): boolean {
  try {
    return databaseIntegrityOk(db) && readSchemaMetadata(db) !== null;
  } catch {
    return false;
  }
}

export function readSchemaMetadata(db: SqliteDatabase): SchemaMetadata | null {
  const hasTable = db.get<{ count: number }>(`SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name='sl_schema_metadata'`);
  if (hasTable?.count !== 1) return null;
  const rows = db.all<SchemaMetadata>(`SELECT schema_family, payload_kind, schema_version, restore_epoch FROM sl_schema_metadata`);
  if (rows.length !== 1) return null;
  return rows[0]!;
}

export function maxAppliedMigrationVersion(db: SqliteDatabase): number {
  return db.get<{ version: number }>('SELECT coalesce(max(version), 0) AS version FROM sl_schema_migrations')?.version ?? 0;
}

export function readBackupInventory(db: SqliteDatabase): BackupInventory {
  const count = (sql: string, ...parameters: SqliteValue[]): number => db.get<{ count: number }>(sql, ...parameters)?.count ?? 0;
  const cognitionStates = NON_TERMINAL_COGNITION_STATES.map(() => '?').join(',');
  return {
    sources: count('SELECT count(*) AS count FROM se_sources'),
    sourceRevisions: count('SELECT count(*) AS count FROM se_source_revisions'),
    cognitions: count('SELECT count(*) AS count FROM cg_cognitions'),
    pendingOwnerWork:
      count(`SELECT count(*) AS count FROM se_connector_inbox WHERE status IN ('accepted','running','retry_wait')`) +
      count(`SELECT count(*) AS count FROM cg_operations WHERE state IN (${cognitionStates})`, ...NON_TERMINAL_COGNITION_STATES) +
      count(`SELECT count(*) AS count FROM dl_lifecycle_operations WHERE status IN ('WAITING','PARTIAL')`) +
      count(`SELECT count(*) AS count FROM ct_work_receipts WHERE state = 'pending'`) +
      count(`SELECT count(*) AS count FROM ac_executions WHERE state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN')`) +
      count(`SELECT count(*) AS count FROM uc_credential_cleanup_operations WHERE status IN ('PENDING','CLAIMED')`),
    deletionTombstones: count('SELECT count(*) AS count FROM dl_deletion_tombstones'),
    dataUseGrants: count('SELECT count(*) AS count FROM dl_data_use_grants'),
  };
}

export function backupInventoryDisagrees(db: SqliteDatabase, expected: BackupInventory): boolean {
  return JSON.stringify(readBackupInventory(db)) !== JSON.stringify(expected);
}

export function restorableDatabaseStateIssue(db: SqliteDatabase, expectedInstallationId?: string | null): string | null {
  const metadata = readSchemaMetadata(db);
  if (
    metadata === null ||
    metadata.schema_family !== GLOBAL_SCHEMA_FAMILY ||
    metadata.payload_kind !== GLOBAL_SCHEMA_PAYLOAD_KIND ||
    metadata.schema_version < 1 ||
    metadata.restore_epoch < 0
  ) {
    return 'schema metadata is not the supported global runtime family';
  }
  const installation = db.all<{ installation_id: string }>('SELECT installation_id FROM app_installations');
  if (installation.length > 1) return 'installation identity is not singular';
  if (expectedInstallationId && installation[0]?.installation_id !== expectedInstallationId) {
    return 'installation identity does not match the active runtime';
  }
  return null;
}

export function restorableDatabaseLogicalIssue(db: SqliteDatabase, expectedInstallationId?: string | null): string | null {
  return databaseForeignKeysOk(db) ? restorableDatabaseStateIssue(db, expectedInstallationId) : 'SQLite foreign-key check failed';
}

function rows(db: SqliteDatabase, table: string): Row[] {
  // These are fixed internal table names and all global-v1 owner tables are
  // rowid tables. Freeze a deterministic order so the restore fence compares
  // state, not an optimizer-dependent scan order.
  return db.all<Row>(`SELECT * FROM ${table} ORDER BY rowid`);
}

export function captureCurrentSecurityState(db: SqliteDatabase): CurrentSecuritySnapshot {
  return db.transaction(() => {
    const metadata = readSchemaMetadata(db);
    if (metadata === null || !databaseForeignKeysOk(db)) throw new Error('current global database is not verified');
    const modelRoleActivation = rows(db, 'uc_model_role_activation');
    if (modelRoleActivation.length !== 1 || modelRoleActivation[0]?.['model_role'] !== 'LLM') {
      throw new Error('current LLM activation provenance is missing');
    }
    return {
      installation: rows(db, 'app_installations'),
      users: rows(db, 'uc_users'),
      registrations: rows(db, 'uc_agent_registrations'),
      preferences: rows(db, 'uc_agent_connection_preferences'),
      bindings: rows(db, 'uc_local_agent_bindings'),
      modelProfiles: rows(db, 'uc_cognition_model_profiles'),
      modelRoleActivation,
      credentialCleanups: rows(db, 'uc_credential_cleanup_operations'),
      dataUseGenerations: rows(db, 'dl_data_use_generations'),
      dataUseGrants: rows(db, 'dl_data_use_grants'),
      deletionGenerations: rows(db, 'dl_deletion_generations'),
      deletionTombstones: rows(db, 'dl_deletion_tombstones'),
      restoreEpoch: metadata.restore_epoch,
    };
  });
}

function insertRow(db: SqliteDatabase, table: string, row: Row, mode: 'INSERT' | 'INSERT OR REPLACE' = 'INSERT'): void {
  const columns = Object.keys(row);
  if (columns.length === 0) return;
  db.run(`${mode} INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, ...columns.map((column) => row[column] ?? null));
}

function replaceRows(db: SqliteDatabase, table: string, replacement: readonly Row[]): void {
  db.run(`DELETE FROM ${table}`);
  for (const row of replacement) insertRow(db, table, row);
}

function registrationExists(db: SqliteDatabase, id: SqliteValue): boolean {
  return typeof id === 'string' && db.get('SELECT 1 FROM uc_agent_registrations WHERE agent_registration_id = ?', id) !== undefined;
}

function sourceExists(db: SqliteDatabase, id: SqliteValue): boolean {
  return typeof id === 'string' && db.get('SELECT 1 FROM se_sources WHERE source_id = ?', id) !== undefined;
}

function reconcileIdentityAndAuthorization(
  db: SqliteDatabase,
  current: CurrentSecuritySnapshot | null,
  fallbackInstallation: { installationId: string; controlCenterPort: number },
  now: number,
): void {
  db.run('DELETE FROM app_web_sessions');
  // A restored search envelope is older external authority and holds FK
  // references to grants that must be reconciled from the current owner.
  // Reapproval after restore binds a fresh envelope to the new epoch.
  db.run('DELETE FROM dl_external_search_authorizations');

  if (current === null) {
    replaceRows(db, 'app_installations', [
      {
        installation_id: fallbackInstallation.installationId,
        control_center_port: fallbackInstallation.controlCenterPort,
        created_at_ms: now,
      },
    ]);
    db.run('DELETE FROM uc_local_agent_bindings');
    db.run(`UPDATE uc_agent_connection_preferences SET preference = 'disabled', updated_at_ms = ?`, now);
    db.run(
      `UPDATE uc_cognition_model_profiles
      SET credential_ref = NULL, credential_fingerprint = NULL, state = 'candidate',
          generation = generation + 1, updated_at_ms = ?, capability_fingerprint = NULL`,
      now,
    );
    db.run(`UPDATE uc_model_role_activation SET origin = 'MANUAL', origin_activation_id = NULL,
      manual_base_profile_id = NULL, manual_base_generation = NULL,
      activation_revision = activation_revision + 1, switch_revision = switch_revision + 1
      WHERE model_role = 'LLM'`);
    db.run('DELETE FROM dl_data_use_grants');
  } else {
    replaceRows(db, 'app_installations', current.installation);
    const restoredUserId = db.get<{ user_id: string }>('SELECT user_id FROM uc_users')?.user_id;
    for (const registration of current.registrations) {
      insertRow(db, 'uc_agent_registrations', registration, 'INSERT OR REPLACE');
    }
    replaceRows(db, 'uc_agent_connection_preferences', current.preferences);
    replaceRows(db, 'uc_local_agent_bindings', current.bindings);
    db.run('DELETE FROM uc_model_role_activation');
    reconcileModelProfiles(db, current.modelProfiles, now);
    replaceRows(db, 'uc_model_role_activation', current.modelRoleActivation);
    db.run('DELETE FROM dl_data_use_grants');
    for (const grant of current.dataUseGrants) {
      const scope = parseDataUseScopeJson(String(grant['scope_json']));
      if (scope.agent.mode === 'EXACT' && !registrationExists(db, scope.agent.value)) continue;
      if (scope.source.mode === 'EXACT' && !sourceExists(db, scope.source.value)) continue;
      insertRow(db, 'dl_data_use_grants', {
        ...grant,
        user_id: restoredUserId ?? grant['user_id'] ?? null,
        generation: Number(grant['generation']) + 1,
        updated_at_ms: now,
      });
    }
  }

  const currentGenerations = new Map((current?.dataUseGenerations ?? []).map((row) => [String(row['use_kind']), Number(row['current_generation'])]));
  for (const row of rows(db, 'dl_data_use_generations')) {
    const useKind = String(row['use_kind']);
    const generation = Math.max(Number(row['current_generation']), currentGenerations.get(useKind) ?? 0) + 1;
    db.run('UPDATE dl_data_use_generations SET current_generation = ?, updated_at_ms = ? WHERE use_kind = ?', generation, now, useKind);
    db.run('UPDATE dl_data_use_grants SET generation = ? WHERE use_kind = ?', generation, useKind);
  }
}

function reconcileModelRoleActivation(
  db: SqliteDatabase,
  current: CurrentSecuritySnapshot | null,
  credentialPresent: ((credentialRef: string) => boolean) | undefined,
): void {
  if (current === null) return;
  const activation = db.get<{
    origin: string;
    manual_base_profile_id: string | null;
    manual_base_generation: number | null;
  }>(`SELECT origin, manual_base_profile_id, manual_base_generation FROM uc_model_role_activation WHERE model_role = 'LLM'`);
  if (activation === undefined) throw new Error('current LLM activation provenance is missing');
  if (activation.origin === 'MANUAL') return;
  if (activation.origin !== 'EVOLUTION') throw new Error('current LLM activation provenance is invalid');
  const active = db.get<{ profile_id: string; generation: number }>(
    `SELECT profile_id, generation FROM uc_cognition_model_profiles WHERE model_role = 'LLM' AND state = 'active'`,
  );
  if (active === undefined) throw new Error('EV model route has no current active profile');
  if (db.run(`UPDATE uc_cognition_model_profiles SET state = 'retired' WHERE profile_id = ? AND state = 'active'`, active.profile_id).changes !== 1) {
    throw new Error('EV model route retirement failed');
  }
  const base =
    activation.manual_base_profile_id === null
      ? undefined
      : db.get<{
          profile_id: string;
          generation: number;
          state: string;
          destination_json: string;
          capability_fingerprint: string | null;
          credential_ref: string | null;
        }>(
          `SELECT profile_id, generation, state, destination_json, capability_fingerprint, credential_ref
      FROM uc_cognition_model_profiles WHERE profile_id = ? AND model_role = 'LLM'`,
          activation.manual_base_profile_id,
        );
  const grantedPurposes = (profileId: string, generation: number, destinationFingerprint: string) =>
    rows(db, 'dl_data_use_grants').flatMap((grant) => {
      if (grant['use_kind'] !== 'MODEL_PROCESSING' || grant['state'] !== 'granted') return [];
      const scope = parseDataUseScopeJson(String(grant['scope_json']));
      return scope.processingLocation.mode === 'EXACT' &&
        scope.processingLocation.value === 'REMOTE' &&
        scope.provider.mode === 'EXACT' &&
        scope.provider.value === profileId &&
        scope.profileGeneration.mode === 'EXACT' &&
        scope.profileGeneration.value === generation &&
        scope.modelRole.mode === 'EXACT' &&
        scope.modelRole.value === 'LLM' &&
        scope.modelPurpose.mode === 'EXACT' &&
        scope.destinationFingerprint.mode === 'EXACT' &&
        scope.destinationFingerprint.value === destinationFingerprint
        ? [scope.modelPurpose.value]
        : [];
    });
  if (base !== undefined && base.generation === activation.manual_base_generation && base.state === 'retired' && base.capability_fingerprint !== null) {
    const activeProfile = current.modelProfiles.find((profile) => profile['profile_id'] === active.profile_id);
    if (activeProfile === undefined) throw new Error('current EV model profile is missing');
    const activeDestination = modelDestinationFingerprint(parseModelDestinationJson(String(activeProfile['destination_json'])));
    const baseDestination = modelDestinationFingerprint(parseModelDestinationJson(base.destination_json));
    const used = grantedPurposes(active.profile_id, active.generation, activeDestination).filter(
      (purpose) => purpose === 'COGNITION_INTERPRETATION' || purpose === 'COGNITION_CONSOLIDATION' || purpose === 'EVIDENCE_ANSWER',
    );
    const eligible = grantedPurposes(base.profile_id, base.generation, baseDestination);
    const credentialRef = base.credential_ref;
    let credentialAvailable = credentialRef === null;
    if (credentialRef !== null && credentialPresent !== undefined) {
      try {
        credentialAvailable = credentialPresent(credentialRef);
      } catch {
        credentialAvailable = false;
      }
    }
    if (credentialAvailable && used.length > 0 && used.every((purpose) => eligible.includes(purpose))) {
      if (
        db.run(
          `UPDATE uc_cognition_model_profiles SET state = 'active' WHERE profile_id = ? AND state = 'retired' AND generation = ?`,
          base.profile_id,
          base.generation,
        ).changes !== 1
      )
        throw new Error('manual model route restoration failed');
    }
  }
  const changed = db.run(
    `UPDATE uc_model_role_activation SET origin = 'MANUAL', origin_activation_id = NULL,
       activation_revision = activation_revision + 1, switch_revision = switch_revision + 1
       WHERE model_role = 'LLM' AND origin = 'EVOLUTION'`,
  );
  if (changed.changes !== 1) throw new Error('EV model route provenance normalization failed');
}

function reconcileDeletionState(db: SqliteDatabase, current: CurrentSecuritySnapshot | null, now: number): void {
  for (const row of current?.deletionGenerations ?? []) {
    const existing = db.get<{ generation: number }>(
      'SELECT generation FROM dl_deletion_generations WHERE target_type = ? AND target_key = ?',
      row['target_type']!,
      row['target_key']!,
    );
    const generation = Math.max(existing?.generation ?? 0, Number(row['generation']));
    db.run(
      `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(target_type, target_key) DO UPDATE SET generation=excluded.generation, updated_at_ms=excluded.updated_at_ms`,
      row['target_type']!,
      row['target_key']!,
      generation,
      now,
    );
  }
  for (const row of current?.deletionTombstones ?? []) {
    const existing = db.get<{ generation: number }>(
      'SELECT generation FROM dl_deletion_tombstones WHERE target_type = ? AND target_key = ?',
      row['target_type']!,
      row['target_key']!,
    );
    const candidateSourceId = row['source_id'] ?? null;
    const sourceId = candidateSourceId !== null && sourceExists(db, candidateSourceId) ? candidateSourceId : null;
    const generation = Math.max(existing?.generation ?? 0, Number(row['generation']));
    db.run(
      `INSERT INTO dl_deletion_tombstones
        (tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target_type, target_key) DO UPDATE SET
         generation=excluded.generation,
         source_generation=max(coalesce(dl_deletion_tombstones.source_generation,0),coalesce(excluded.source_generation,0)),
         source_id=coalesce(dl_deletion_tombstones.source_id,excluded.source_id)`,
      String(row['tombstone_id'] ?? randomUUID()),
      row['target_type']!,
      row['target_key']!,
      generation,
      row['source_generation'] ?? null,
      sourceId,
      row['created_at_ms'] ?? now,
    );
  }
  db.run(`UPDATE se_sources SET lifecycle_state='CONTENT_REMOVED'
    WHERE source_id IN (
      SELECT coalesce(source_id, target_key) FROM dl_deletion_tombstones
      WHERE source_id IS NOT NULL OR target_type IN ('SOURCE','source')
    )`);
  db.run(`UPDATE se_sources SET lifecycle_state='CONTENT_REMOVED' WHERE source_id IN (
    SELECT output.source_id FROM (SELECT source_id, input_refs_json FROM se_capability_output_receipts
      UNION ALL SELECT source_id, input_refs_json FROM se_portable_capability_outputs) AS output, json_each(output.input_refs_json) AS ref
    JOIN se_sources AS input ON input.source_id = json_extract(ref.value, '$.sourceId') WHERE input.lifecycle_state <> 'ACTIVE')`);
  db.run(
    `UPDATE cg_problem_threads SET question = NULL, goal_source_id = NULL, goal_source_revision_id = NULL,
    goal_evidence_span_id = NULL, status = 'CLOSED', revision = revision + 1, updated_at_ms = ?
    WHERE goal_source_id IN (SELECT source_id FROM se_sources WHERE lifecycle_state <> 'ACTIVE')`,
    now,
  );
  db.run(`DELETE FROM cg_problem_source_refs WHERE source_id IN (SELECT source_id FROM se_sources WHERE lifecycle_state <> 'ACTIVE')`);
  db.run(
    `UPDATE cg_problem_episodes SET output_source_revision_id = NULL, outcome_state = 'UNKNOWN', observability = 'UNKNOWN', updated_at_ms = ?
    WHERE output_source_revision_id IN (
      SELECT source_revision_id FROM se_source_revisions AS revision
      JOIN se_sources AS source ON source.source_id = revision.source_id WHERE source.lifecycle_state <> 'ACTIVE')`,
    now,
  );
  db.run(
    `UPDATE ac_executions SET state = 'INVALIDATED', failure_code = 'SOURCE_DELETED', output_source_id = NULL, output_source_revision_id = NULL,
    observation_request_ref = NULL, claim_token = NULL, lease_until_ms = NULL, revision = revision + 1,
    outcome_state = 'UNKNOWN', terminal_at_ms = coalesce(terminal_at_ms, ?), updated_at_ms = ?
    WHERE output_source_id IN (SELECT source_id FROM se_sources WHERE lifecycle_state <> 'ACTIVE')`,
    now,
    now,
  );
  db.run(
    `UPDATE se_content_objects SET payload=NULL, removed_at_ms=coalesce(removed_at_ms, ?)
    WHERE content_id IN (
      SELECT sr.content_id FROM se_source_revisions sr
      JOIN se_sources s ON s.source_id=sr.source_id
      WHERE s.lifecycle_state='CONTENT_REMOVED' AND sr.content_id IS NOT NULL
    )`,
    now,
  );
}

function reconcileCredentialCleanups(db: SqliteDatabase, current: CurrentSecuritySnapshot | null, now: number): void {
  if (current === null) return;
  db.run('DELETE FROM uc_credential_cleanup_operations');
  for (const row of current.credentialCleanups) {
    const claimed = row['status'] === 'CLAIMED';
    insertRow(
      db,
      'uc_credential_cleanup_operations',
      claimed
        ? {
            ...row,
            status: 'PENDING',
            due_at_ms: now,
            claim_token: null,
            lease_until_ms: null,
            last_error_code: 'CREDENTIAL_CLEANUP_RESTORED',
          }
        : row,
    );
  }
}

function discardRestoredWorkAndProjections(db: SqliteDatabase, now: number): void {
  db.run(
    `UPDATE ac_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' ELSE 'FAILED' END,
    result_json = NULL, settled_at_ms = coalesce(settled_at_ms, ?) WHERE state IN ('RESERVED','SENT')`,
    now,
  );
  db.run('UPDATE ac_model_attempts SET result_json = NULL');
  db.run(
    `UPDATE ac_execution_steps SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' ELSE 'FAILED' END,
    claim_token = NULL, updated_at_ms = ? WHERE state IN ('RESERVED','SENT')`,
    now,
  );
  db.run(
    `UPDATE ac_executions SET state = 'INVALIDATED', failure_code = 'RESTORED_EPOCH_CHANGED',
    claim_token = NULL, lease_until_ms = NULL, observation_request_ref = NULL, terminal_at_ms = ?,
    updated_at_ms = ?, revision = revision + 1 WHERE state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN')`,
    now,
    now,
  );
  db.run(
    `UPDATE cg_problem_threads SET status = 'PAUSED', revision = revision + 1, updated_at_ms = ?
    WHERE status = 'WAITING_EVIDENCE'`,
    now,
  );
  db.run(`UPDATE cg_problem_observation_requests SET state = 'INVALIDATED', updated_at_ms = ? WHERE state = 'OPEN'`, now);
  db.run(
    `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
    settled_at_ms = coalesce(settled_at_ms, ?), error_code = 'RESTORED_EPOCH_CHANGED'
    WHERE work_id IN (SELECT work_id FROM ev_work WHERE kind = 'CAPABILITY_BUILD') AND state IN ('RESERVED','SENT')`,
    now,
  );
  db.run(`UPDATE ev_work SET state = 'FAILED', claim_token = NULL, lease_until_ms = NULL WHERE kind = 'CAPABILITY_BUILD' AND state IN ('PENDING','CLAIMED')`);
  db.run(
    `UPDATE ev_learning_attempts SET state = 'INVALIDATED', reason_code = 'RESTORED_EPOCH_CHANGED',
    revision = revision + 1, updated_at_ms = ? WHERE state IN ('BUILDING','TRAINING','PREVIEW_READY','INTERRUPTED_UNKNOWN')`,
    now,
  );
  db.run(`UPDATE ac_executions SET output_artifact_ref = NULL WHERE purpose = 'TRAIN'`);
  db.run(`UPDATE ac_execution_steps SET result_ref = NULL WHERE execution_id IN (SELECT execution_id FROM ac_executions WHERE purpose = 'TRAIN')`);
  db.run('DELETE FROM ev_training_artifacts');
  // SAPBK02 carries SQLite owner truth, not the external plaintext scratch
  // files bound to portable operations. Such rows cannot survive a restore.
  discardRestoredPortableArchiveOperations(db);
  db.run(
    `UPDATE se_connector_inbox SET status='discarded', payload=NULL, processed_at_ms=?,
    claim_token=NULL, claimed_at_ms=NULL, lease_until_ms=NULL, last_error_code='DISCARDED_BY_RESTORE'
    WHERE status IN ('accepted','running','retry_wait')`,
    now,
  );
  db.run(
    `UPDATE cg_operations SET state='discarded_by_restore', terminal_at_ms=?, updated_at_ms=?,
    claim_token=NULL, claimed_at_ms=NULL, lease_until_ms=NULL, last_error_code='DISCARDED_BY_RESTORE'
    WHERE state IN (${NON_TERMINAL_COGNITION_STATES.map(() => '?').join(',')})`,
    now,
    now,
    ...NON_TERMINAL_COGNITION_STATES,
  );
  db.run(
    `UPDATE cg_explicit_commands
     SET final_result='REFUSED', final_cognition_id=NULL,
         final_detail_code='DISCARDED_BY_RESTORE', finalized_at_ms=?
     WHERE finalized_at_ms IS NULL
       AND operation_id IN (
         SELECT operation_id FROM cg_operations WHERE state='discarded_by_restore'
       )`,
    now,
  );
  db.run(
    `UPDATE dl_lifecycle_operations SET status='FAILED', failed_at_ms=coalesce(failed_at_ms, ?)
    WHERE status IN ('WAITING','PARTIAL')`,
    now,
  );
  db.run(
    `UPDATE dl_lifecycle_participant_results SET status='failed', failed_at_ms=coalesce(failed_at_ms, ?),
    claim_token=NULL, lease_until_ms=NULL, last_error_code='DISCARDED_BY_RESTORE'
    WHERE status IN ('pending','processing')`,
    now,
  );
  db.run(`UPDATE uc_credential_cleanup_operations SET status='FAILED', claim_token=NULL, lease_until_ms=NULL,
    last_error_code='DISCARDED_BY_RESTORE' WHERE status IN ('PENDING','CLAIMED')`);
  db.run(
    `UPDATE ct_work_receipts SET state='failed', completed_at_ms=?, last_error_code='DISCARDED_BY_RESTORE'
    WHERE state='pending'`,
    now,
  );
  db.run(
    `UPDATE ar_context_delivery_results
     SET status='SETTLED', outcome='UNAVAILABLE', detail_code='RESTORE_INTERRUPTED',
         context_pack_identity=NULL, duration_ms=max(0, ? - created_at_ms),
         handoff='NOT_ATTEMPTED', settled_at_ms=?
     WHERE status='PREPARING'`,
    now,
    now,
  );
  db.run(
    `UPDATE ar_run_coordination_records
     SET state='ENDED', observability='UNOBSERVABLE', close_reason='RESTORE',
         closed_at_ms=coalesce(closed_at_ms, ?), revision=revision + 1
     WHERE state='OPEN'`,
    now,
  );
  db.run(
    `UPDATE ct_context_packs SET invalidated_at_ms=coalesce(invalidated_at_ms, ?),
    invalidation_reason=coalesce(invalidation_reason,'RESTORED_EPOCH_CHANGED')`,
    now,
  );

  db.run('DELETE FROM app_cognition_vector_items');
  db.run('DELETE FROM app_cognition_vector_generations');
  db.run('DELETE FROM app_projection_work_receipts');
  db.run('DELETE FROM app_gap_marker_projection_receipts');
  db.run('DELETE FROM app_source_metadata_fts');
  db.run('DELETE FROM app_workshop_fts');
  db.run('DELETE FROM app_source_library_rows');
  db.run('DELETE FROM app_cognition_workshop_rows');
  db.run('DELETE FROM app_cognition_workshop_findings');
  db.run('DELETE FROM app_cognition_hive_edges');
  db.run('DELETE FROM app_cognition_hive_cells');
  db.run('DELETE FROM app_cognition_moc_edges');
  db.run('DELETE FROM app_cognition_moc_memberships');
  db.run('DELETE FROM app_cognition_moc_nodes');
  db.run(`DELETE FROM app_needs_attention WHERE code='COGNITION_QUALITY_FINDING'`);
  db.run('DELETE FROM cg_quality_evaluation_seen');
  db.run(
    `UPDATE cg_quality_evaluation_state
    SET status='PENDING', due_at_ms=?, claim_token=NULL, lease_until_ms=NULL,
        last_evaluated_at_ms=NULL, last_error_code='RESTORED_REEVALUATION_REQUIRED',
        sweep_token=NULL, sweep_stage='IDLE', scan_after_key=NULL,
        sweep_cognition_watermark=NULL, sweep_source_watermark=NULL,
        last_cognition_watermark=NULL, last_source_watermark=NULL
    WHERE state_id=1`,
    now,
  );
  db.run('DELETE FROM app_garden_operation_contributions');
  db.run('DELETE FROM app_garden_cognition_contributions');
  db.run(
    `UPDATE app_garden_summary
    SET forming_operations=0, forming_proposals=0,
        active_cognitions=0, deliverable_influences=0, updated_at_ms=?
    WHERE summary_id=1`,
    now,
  );
  db.run('DELETE FROM app_cognition_fts_work_receipts');
  db.run(`DELETE FROM app_cognition_fts`);
  db.run(
    `INSERT INTO app_projection_work_receipts
    (projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark, status, due_at_ms, created_at_ms)
    SELECT 'SOURCES', 'restore-source:' || source_id, 'SOURCE', source_id,
           row_number() OVER (ORDER BY source_id), 'pending', ?, ? FROM se_sources`,
    now,
    now,
  );
  db.run(
    `WITH changes(receipt_id, owner_kind, owner_object_id, sort_group, sort_key) AS (
      SELECT 'restore-operation:' || operation_id, 'OPERATION', operation_id, 0, operation_id
      FROM cg_operations
      UNION ALL
      SELECT 'restore-quality:' || finding_key || ':' || finding_version,
             'QUALITY_FINDING', finding_key || ':' || finding_version, 1,
             printf('%020d:%s', finding_version, finding_key)
      FROM cg_quality_finding_versions
    ), numbered AS (
      SELECT *, row_number() OVER (ORDER BY sort_group, sort_key) AS watermark FROM changes
    )
    INSERT INTO app_projection_work_receipts
      (projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
       status, due_at_ms, created_at_ms)
    SELECT 'WORKSHOP', receipt_id, owner_kind, owner_object_id, watermark, 'pending', ?, ?
    FROM numbered`,
    now,
    now,
  );
  db.run(
    `WITH clock(now_ms) AS (SELECT ?),
    changes(receipt_id, owner_kind, owner_object_id, status, due_at_ms, sort_group) AS (
      SELECT 'restore-cognition:' || cognition.cognition_id,
             'COGNITION', cognition.cognition_id, 'pending', clock.now_ms, 0
      FROM cg_cognitions AS cognition CROSS JOIN clock
      WHERE cognition.lifecycle_state='ACTIVE'
      UNION ALL
      SELECT 'restore-relation:' || relation.relation_id,
             'RELATION', relation.relation_id, 'pending', clock.now_ms, 1
      FROM cg_relations AS relation CROSS JOIN clock
      WHERE relation.lifecycle_state='ACTIVE'
      UNION ALL
      SELECT 'restore-topic:' || topic.topic_id,
             'MOC_TOPIC', topic.topic_id, 'pending', clock.now_ms, 2
      FROM cg_topics AS topic CROSS JOIN clock
      UNION ALL
      SELECT 'restore-collection:' || collection.collection_id,
             'MOC_COLLECTION', collection.collection_id, 'pending', clock.now_ms, 3
      FROM cg_collections AS collection CROSS JOIN clock
      UNION ALL
      SELECT 'restore-quality-boundary:' || membership.cognition_id || ':' || finding.active_from_ms,
             'COGNITION', membership.cognition_id, 'scheduled', finding.active_from_ms, 4
      FROM cg_quality_finding_heads AS head
      JOIN cg_quality_finding_versions AS finding USING (finding_key, finding_version)
      JOIN cg_quality_finding_cognitions AS membership USING (finding_key, finding_version)
      CROSS JOIN clock
      WHERE finding.status='OPEN' AND finding.active_from_ms > clock.now_ms
      GROUP BY membership.cognition_id, finding.active_from_ms
    ), numbered AS (
      SELECT *, row_number() OVER (ORDER BY sort_group, due_at_ms, receipt_id) AS watermark
      FROM changes
    )
    INSERT INTO app_projection_work_receipts
      (projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
       status, due_at_ms, created_at_ms)
    SELECT 'HIVE', receipt_id, owner_kind, owner_object_id, watermark,
           status, due_at_ms, ? FROM numbered`,
    now,
    now,
  );
  db.run(
    `WITH clock(now_ms) AS (SELECT ?),
    changes(receipt_id, owner_kind, owner_object_id, status, due_at_ms, created_at_ms, sort_group) AS (
      SELECT 'restore-garden-operation:' || operation.operation_id,
             'OPERATION', operation.operation_id, 'pending', clock.now_ms, clock.now_ms, 0
      FROM cg_operations AS operation CROSS JOIN clock
      UNION ALL
      SELECT 'restore-garden-cognition:' || cognition.cognition_id,
             'COGNITION', cognition.cognition_id, 'pending', clock.now_ms, clock.now_ms, 1
      FROM cg_cognitions AS cognition CROSS JOIN clock
      WHERE cognition.lifecycle_state='ACTIVE'
      UNION ALL
      SELECT 'restore-garden-effective:' || cognition.cognition_id,
             'COGNITION', cognition.cognition_id, 'scheduled', revision.effective_from_ms,
             clock.now_ms, 2
      FROM cg_cognitions AS cognition
      JOIN cg_revisions AS revision
        ON revision.cognitive_revision_id=cognition.current_revision_id
      CROSS JOIN clock
      WHERE cognition.lifecycle_state='ACTIVE' AND revision.lifecycle_state='ACTIVE'
        AND revision.effective_from_ms > clock.now_ms
      UNION ALL
      SELECT 'restore-garden-expiry:' || cognition.cognition_id,
             'COGNITION', cognition.cognition_id, 'scheduled', revision.expires_at_ms,
             clock.now_ms, 3
      FROM cg_cognitions AS cognition
      JOIN cg_revisions AS revision
        ON revision.cognitive_revision_id=cognition.current_revision_id
      CROSS JOIN clock
      WHERE cognition.lifecycle_state='ACTIVE' AND revision.lifecycle_state='ACTIVE'
        AND revision.expires_at_ms > clock.now_ms
    ), numbered AS (
      SELECT *, row_number() OVER (ORDER BY sort_group, due_at_ms, receipt_id) AS watermark
      FROM changes
    )
    INSERT INTO app_projection_work_receipts
      (projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
       status, due_at_ms, created_at_ms)
    SELECT 'GARDEN', receipt_id, owner_kind, owner_object_id, watermark,
           status, due_at_ms, created_at_ms
    FROM numbered`,
    now,
  );
  db.run(
    `INSERT INTO app_cognition_fts_work_receipts
    (receipt_id, owner_kind, owner_object_id, owner_watermark, supersedes_revision_id, status, due_at_ms, created_at_ms)
    SELECT 'restore-revision:' || r.cognitive_revision_id, 'COGNITION_REVISION', r.cognitive_revision_id,
           row_number() OVER (ORDER BY r.cognitive_revision_id), NULL, 'pending', ?, ?
    FROM cg_revisions r JOIN cg_cognitions c ON c.current_revision_id=r.cognitive_revision_id
    WHERE c.lifecycle_state='ACTIVE' AND r.lifecycle_state='ACTIVE'`,
    now,
    now,
  );
  db.run(
    `UPDATE app_projection_watermarks SET owner_watermark=0,
    garden_source_count=CASE WHEN projection_kind='SOURCES' THEN (
      SELECT count(*) FROM se_sources WHERE lifecycle_state='ACTIVE'
    ) ELSE garden_source_count END,
    readiness=CASE WHEN (SELECT count(*) FROM app_projection_work_receipts w
      WHERE w.projection_kind=app_projection_watermarks.projection_kind
        AND w.status='pending')=0 THEN 'CURRENT' ELSE 'UPDATING' END,
    backlog_count=(SELECT count(*) FROM app_projection_work_receipts w
      WHERE w.projection_kind=app_projection_watermarks.projection_kind
        AND w.status='pending'),
    pending_count=(SELECT count(*) FROM app_projection_work_receipts w
      WHERE w.projection_kind=app_projection_watermarks.projection_kind
        AND w.status='pending'),
    processing_count=0, failed_count=0,
    latest_written_owner_watermark=(SELECT COALESCE(MAX(owner_watermark), 0)
      FROM app_projection_work_receipts w
      WHERE w.projection_kind=app_projection_watermarks.projection_kind),
    last_error_code=NULL, updated_at_ms=?`,
    now,
  );
  db.run(
    `UPDATE app_cognition_fts_watermark SET owner_watermark=0,
    readiness=CASE WHEN (SELECT count(*) FROM app_cognition_fts_work_receipts)=0 THEN 'CURRENT' ELSE 'UPDATING' END,
    backlog_count=(SELECT count(*) FROM app_cognition_fts_work_receipts),
    pending_count=(SELECT count(*) FROM app_cognition_fts_work_receipts),
    processing_count=0, failed_count=0,
    latest_written_owner_watermark=(SELECT COALESCE(MAX(owner_watermark), 0)
      FROM app_cognition_fts_work_receipts),
    updated_at_ms=?`,
    now,
  );
  db.run(
    `UPDATE app_cognition_hive_layout_meta
    SET layout_version=layout_version+1, next_position_seq=0, updated_at_ms=?`,
    now,
  );
  db.run(`UPDATE app_display_cache_epochs SET epoch=epoch+1, updated_at_ms=?`, now);
}

export function reconcileRestoredDatabase(input: {
  staging: SqliteDatabase;
  current: CurrentSecuritySnapshot | null;
  installationId: string;
  controlCenterPort: number;
  credentialPresent?: ((credentialRef: string) => boolean) | undefined;
  now?: number;
}): { outcome: 'merged' | 'default-deny'; restoreEpoch: number } {
  const now = input.now ?? Date.now();
  const archiveMetadata = readSchemaMetadata(input.staging);
  if (archiveMetadata === null) throw new Error('staging metadata missing');
  const archiveActivation = rows(input.staging, 'uc_model_role_activation');
  if (archiveActivation.length !== 1 || archiveActivation[0]?.['model_role'] !== 'LLM') {
    throw new Error('staging LLM activation provenance is missing');
  }
  const restoreEpoch = Math.max(archiveMetadata.restore_epoch, input.current?.restoreEpoch ?? 0) + 1;
  input.staging.transaction(() => {
    reconcileIdentityAndAuthorization(input.staging, input.current, { installationId: input.installationId, controlCenterPort: input.controlCenterPort }, now);
    reconcileDeletionState(input.staging, input.current, now);
    reconcileModelRoleActivation(input.staging, input.current, input.credentialPresent);
    if (
      input.staging.run(
        `UPDATE dl_owner_generation_watermarks
       SET permission_generation = (
             SELECT COALESCE(SUM(current_generation), 0) FROM dl_data_use_generations
           ),
           deletion_generation = (
             SELECT COALESCE(SUM(generation), 0) FROM dl_deletion_generations
           ),
           updated_at_ms = ?
       WHERE metadata_id = 1`,
        now,
      ).changes !== 1
    )
      throw new Error('staging owner generation metadata missing');
    discardRestoredWorkAndProjections(input.staging, now);
    new SqliteEvolutionRepository(input.staging, new EvolutionConfiguration(new SqliteConfigurationRepository(input.staging))).retireForRestore(now);
    // Archive owner-work is never current external authority. Restore the
    // verified live cleanup ledger only after archive work has been retired,
    // so an unreferenced current secret never loses its sole durable receipt.
    reconcileCredentialCleanups(input.staging, input.current, now);
    input.staging.run('UPDATE sl_schema_metadata SET restore_epoch=? WHERE metadata_id=1', restoreEpoch);
  });
  const issue = restorableDatabaseLogicalIssue(input.staging, input.installationId);
  if (issue !== null) throw new Error(`BACKUP_SECURITY_RECONCILIATION_FAILED: ${issue}`);
  return { outcome: input.current === null ? 'default-deny' : 'merged', restoreEpoch };
}
