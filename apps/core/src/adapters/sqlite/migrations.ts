import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userTextAuthorizesUserGlobalScope } from '../../modules/user-control/cognition-scope-authorization.js';
import type { SqliteDatabase } from './database.js';

const MIGRATION_NAME = /^(\d+)_[a-z0-9_]+\.sql$/;
const F1_SOURCE_PROJECT_EVIDENCE_SPANS_MIGRATION = '0018_f1_source_project_evidence_spans.sql';
const F1_SCOPE_AUTHORIZATION_SEMANTIC_REPAIR_MIGRATION = '0039_f1_scope_authorization_semantic_repair.sql';
const FOREIGN_KEY_REBUILD_MIGRATIONS = new Set([
  '0033_f1_agent_registration_instances.sql',
  '0034_f1_temporal_validity.sql',
]);

function tableColumns(db: SqliteDatabase, table: string): Set<string> {
  return new Set(
    db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).map(
      (column) => column.name,
    ),
  );
}

function requireColumns(
  db: SqliteDatabase,
  table: string,
  required: readonly string[],
  context: string,
): void {
  const columns = tableColumns(db, table);
  const missing = required.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    throw new Error(`${context}: ${table} missing column(s) ${missing.join(', ')}`);
  }
}

function indexColumns(db: SqliteDatabase, index: string): string[] | null {
  const exists = db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?",
    index,
  );
  return exists === undefined
    ? null
    : db.all<{ name: string }>(`SELECT name FROM pragma_index_info('${index}')`).map(
        (column) => column.name,
      );
}

function requireIndex(
  db: SqliteDatabase,
  index: string,
  expectedColumns: readonly string[],
  context: string,
): void {
  const actual = indexColumns(db, index);
  if (actual === null || actual.join('\u0000') !== expectedColumns.join('\u0000')) {
    throw new Error(
      `${context}: ${index} expected (${expectedColumns.join(', ')}) but found ${actual === null ? 'missing' : `(${actual.join(', ')})`}`,
    );
  }
}

function requireIndexAbsent(db: SqliteDatabase, index: string, context: string): void {
  if (indexColumns(db, index) !== null) {
    throw new Error(`${context}: unexpected pre-existing index ${index}`);
  }
}

function assertPublishedF1Schema(db: SqliteDatabase, applied: ReadonlySet<number>): void {
  const highest = applied.size === 0 ? 0 : Math.max(...applied);
  if (highest < 30) return;
  for (let version = 1; version <= highest; version += 1) {
    if (!applied.has(version)) {
      throw new Error(`schema invariant: migration ledger gap before ${highest} at ${version}`);
    }
  }
  if (applied.has(30)) {
    requireIndex(
      db,
      'app_cognition_hive_cells_project_coordinate',
      ['project_id', 'axial_q', 'axial_r'],
      'schema invariant after migration 0030',
    );
  }
  if (applied.has(31)) {
    requireColumns(
      db,
      'cg_revisions',
      ['scope_authorization_kind', 'scope_authorization_command_id'],
      'schema invariant after migration 0031',
    );
    requireIndex(
      db,
      'cg_revisions_scope_authorization_command',
      ['scope_authorization_command_id'],
      'schema invariant after migration 0031',
    );
  }
  if (applied.has(32)) {
    requireColumns(
      db,
      'ct_context_decisions',
      ['cognition_id'],
      'schema invariant after migration 0032',
    );
    requireIndex(
      db,
      'ct_context_decisions_pack_cognition',
      ['pack_id', 'cognition_id'],
      'schema invariant after migration 0032',
    );
  }
  if (applied.has(34)) {
    requireColumns(
      db,
      'cg_revisions',
      ['effective_from_ms', 'expires_at_ms'],
      'schema invariant after migration 0034',
    );
  }
  if (applied.has(35)) {
    for (const trigger of [
      'cg_revisions_scope_authorization_insert',
      'cg_revisions_scope_authorization_update',
    ]) {
      if (
        db.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?",
          trigger,
        ) === undefined
      ) {
        throw new Error(`schema invariant after migration 0035: missing trigger ${trigger}`);
      }
    }
    const invalid = db.get<{ n: number }>(`
      SELECT COUNT(*) AS n FROM cg_revisions
      WHERE (effective_scope = 'USER_GLOBAL') <>
            (scope_authorization_kind IS NOT NULL AND scope_authorization_command_id IS NOT NULL)
         OR (scope_authorization_kind IS NULL) <> (scope_authorization_command_id IS NULL)
    `)?.n ?? 0;
    if (invalid !== 0) {
      throw new Error(`schema invariant after migration 0035: ${invalid} invalid provenance row(s)`);
    }
  }
  if (applied.has(36)) {
    requireColumns(
      db,
      'ct_context_packs',
      ['evaluated_at_ms'],
      'schema invariant after migration 0036',
    );
    for (const trigger of [
      'ct_context_packs_evaluated_at_insert',
      'ct_context_packs_evaluated_at_update',
    ]) {
      if (
        db.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?",
          trigger,
        ) === undefined
      ) {
        throw new Error(`schema invariant after migration 0036: missing trigger ${trigger}`);
      }
    }
    const missingEvaluationTime = db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM ct_context_packs WHERE evaluated_at_ms IS NULL',
    )?.n ?? 0;
    if (missingEvaluationTime !== 0) {
      throw new Error(
        `schema invariant after migration 0036: ${missingEvaluationTime} Context Pack(s) missing evaluated_at_ms`,
      );
    }
  }
  if (applied.has(37)) {
    const profileColumns = tableColumns(db, 'uc_cognition_model_profiles');
    if (profileColumns.has('timeout_ms')) {
      throw new Error('schema invariant after migration 0037: duplicate profile timeout_ms still exists');
    }
    requireIndex(
      db,
      'uc_cognition_model_profiles_single_active',
      ['state'],
      'schema invariant after migration 0037',
    );
  }
  if (applied.has(38)) {
    requireColumns(
      db,
      'app_configuration_revisions',
      ['previous_value_json', 'reason_code'],
      'schema invariant after migration 0038',
    );
    for (const trigger of [
      'app_configuration_revisions_evidence_insert',
      'app_configuration_revisions_evidence_update',
    ]) {
      if (
        db.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?",
          trigger,
        ) === undefined
      ) {
        throw new Error(`schema invariant after migration 0038: missing trigger ${trigger}`);
      }
    }
    const missingReasons = db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM app_configuration_revisions WHERE reason_code IS NULL',
    )?.n ?? 0;
    if (missingReasons !== 0) {
      throw new Error(`schema invariant after migration 0038: ${missingReasons} history row(s) missing reason`);
    }
  }
  if (applied.has(39)) {
    reconcileHistoricalScopeAuthorization(db, false);
  }
  if (db.all<Record<string, unknown>>('PRAGMA foreign_key_check').length > 0) {
    throw new Error(`schema invariant after migration ${highest}: foreign key violation`);
  }
}

function assertMigrationPrecondition(
  db: SqliteDatabase,
  file: string,
): void {
  if (file === '0030_f1_hive_incremental_layout_indexes.sql') {
    requireColumns(
      db,
      'app_cognition_hive_cells',
      ['project_id', 'axial_q', 'axial_r'],
      'migration 0030 predecessor',
    );
    requireIndexAbsent(db, 'app_cognition_hive_cells_project_coordinate', 'migration 0030 predecessor');
  }
  if (file === '0031_f1_cognition_scope_authorization_provenance.sql') {
    requireColumns(db, 'cg_revisions', ['effective_scope', 'created_by_operation_id'], 'migration 0031 predecessor');
    const columns = tableColumns(db, 'cg_revisions');
    if (columns.has('scope_authorization_kind') || columns.has('scope_authorization_command_id')) {
      throw new Error('migration 0031 predecessor: provenance columns already partially applied');
    }
    requireIndexAbsent(db, 'cg_revisions_scope_authorization_command', 'migration 0031 predecessor');
  }
  if (file === '0032_f1_context_explanation_decision_identity.sql') {
    requireColumns(db, 'ct_context_decisions', ['pack_id', 'decision_id'], 'migration 0032 predecessor');
    if (tableColumns(db, 'ct_context_decisions').has('cognition_id')) {
      throw new Error('migration 0032 predecessor: cognition_id already partially applied');
    }
    requireIndexAbsent(db, 'ct_context_decisions_pack_cognition', 'migration 0032 predecessor');
  }
  if (file === '0035_f1_scope_provenance_and_schema_invariants.sql') {
    requireColumns(
      db,
      'cg_revisions',
      [
        'effective_scope',
        'created_by_operation_id',
        'scope_authorization_kind',
        'scope_authorization_command_id',
        'effective_from_ms',
        'expires_at_ms',
      ],
      'migration 0035 predecessor',
    );
    requireColumns(
      db,
      'ct_context_decisions',
      ['cognition_id'],
      'migration 0035 predecessor',
    );
    requireIndex(
      db,
      'app_cognition_hive_cells_project_coordinate',
      ['project_id', 'axial_q', 'axial_r'],
      'migration 0035 predecessor',
    );

    const inconsistentPairs = db.get<{ n: number }>(`
      SELECT COUNT(*) AS n
      FROM cg_revisions
      WHERE (scope_authorization_kind IS NULL) <>
            (scope_authorization_command_id IS NULL)
    `)?.n ?? 0;
    if (inconsistentPairs !== 0) {
      throw new Error(
        `migration 0035 predecessor: ${inconsistentPairs} revision(s) have partially populated scope authorization provenance`,
      );
    }

    const missingOwners = db.get<{ n: number }>(`
      SELECT COUNT(*) AS n
      FROM cg_revisions AS revision
      LEFT JOIN cg_explicit_commands AS command
        ON command.operation_id = revision.created_by_operation_id
      WHERE revision.effective_scope = 'USER_GLOBAL'
        AND revision.scope_authorization_kind IS NULL
        AND revision.scope_authorization_command_id IS NULL
        AND command.command_id IS NULL
    `)?.n ?? 0;
    if (missingOwners !== 0) {
      throw new Error(
        `migration 0035 predecessor: ${missingOwners} USER_GLOBAL revision(s) missing explicit command owner`,
      );
    }
  }
  if (file === '0036_f1_context_frozen_evaluation_time.sql') {
    requireColumns(
      db,
      'ct_context_packs',
      ['created_at_ms'],
      'migration 0036 predecessor',
    );
    if (tableColumns(db, 'ct_context_packs').has('evaluated_at_ms')) {
      throw new Error('migration 0036 predecessor: evaluated_at_ms already partially applied');
    }
    for (const trigger of [
      'ct_context_packs_evaluated_at_insert',
      'ct_context_packs_evaluated_at_update',
    ]) {
      if (
        db.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?",
          trigger,
        ) !== undefined
      ) {
        throw new Error(`migration 0036 predecessor: unexpected pre-existing trigger ${trigger}`);
      }
    }
  }
  if (file === '0037_f1_single_model_timeout_owner.sql') {
    requireColumns(
      db,
      'uc_cognition_model_profiles',
      ['profile_id', 'timeout_ms', 'state', 'generation'],
      'migration 0037 predecessor',
    );
    requireIndex(
      db,
      'uc_cognition_model_profiles_single_active',
      ['state'],
      'migration 0037 predecessor',
    );
  }
  if (file === '0038_f1_configuration_history_evidence.sql') {
    requireColumns(
      db,
      'app_configuration_revisions',
      ['value_json', 'result', 'created_at_ms'],
      'migration 0038 predecessor',
    );
    const columns = tableColumns(db, 'app_configuration_revisions');
    if (columns.has('previous_value_json') || columns.has('reason_code')) {
      throw new Error('migration 0038 predecessor: history evidence columns already partially applied');
    }
  }
  if (file === F1_SCOPE_AUTHORIZATION_SEMANTIC_REPAIR_MIGRATION) {
    requireColumns(
      db,
      'cg_revisions',
      ['effective_scope', 'created_by_operation_id', 'scope_authorization_kind', 'scope_authorization_command_id'],
      'migration 0039 predecessor',
    );
    requireColumns(
      db,
      'app_configuration_revisions',
      ['previous_value_json', 'reason_code'],
      'migration 0039 predecessor',
    );
  }
}

/**
 * The released F0 desktop database marked the session-scoped Source shape as
 * v17, while the later v17 SQL files describe the turn-scoped shape. Normalize
 * only the missing nullable columns immediately before 0018, in its enclosing
 * transaction. This makes 0018 capable of reading both shipped predecessor
 * shapes without creating a second durable state or guessing a turn.
 */
function normalizeHistoricalV17SourceTurnColumns(db: SqliteDatabase): void {
  const columns = new Set(
    db.all<{ name: string }>("SELECT name FROM pragma_table_info('se_sources')")
      .map((column) => column.name),
  );
  const hasTurnId = columns.has('turn_id');
  const hasNativeTurnId = columns.has('native_turn_id');

  if (!hasTurnId && !hasNativeTurnId) {
    db.exec(`
      ALTER TABLE se_sources ADD COLUMN turn_id TEXT;
      ALTER TABLE se_sources ADD COLUMN native_turn_id TEXT;
    `);
    return;
  }
  if (hasTurnId !== hasNativeTurnId) {
    throw new Error('incompatible v17 se_sources shape: turn identity columns must be paired');
  }
}

/**
 * Migration 0031 added immutable provenance columns but did not populate
 * legacy USER_GLOBAL rows. Recover only evidence UserControl itself would
 * have accepted: an explicit browser confirmation marker, or affirmative
 * command text checked by the canonical parser. Command ownership alone is
 * deliberately insufficient.
 */
function reconcileHistoricalScopeAuthorization(db: SqliteDatabase, repair: boolean): void {
  const revisions = db.all<{
    revision_id: string;
    authorization_kind: string | null;
    authorization_command_id: string | null;
    command_id: string | null;
    channel: 'BROWSER' | 'MCP' | 'HOOK' | null;
    command_text: string | null;
    target_hint_json: string | null;
  }>(`
    SELECT revision.cognitive_revision_id AS revision_id,
           revision.scope_authorization_kind AS authorization_kind,
           revision.scope_authorization_command_id AS authorization_command_id,
           command.command_id,
           command.channel,
           command.command_text,
           command.target_hint_json
    FROM cg_revisions AS revision
    LEFT JOIN cg_explicit_commands AS command
      ON command.operation_id = revision.created_by_operation_id
    WHERE revision.effective_scope = 'USER_GLOBAL'
  `);

  for (const revision of revisions) {
    if (
      revision.command_id === null ||
      revision.channel === null ||
      revision.command_text === null
    ) {
      throw new Error(
        `migration 0039 predecessor: USER_GLOBAL revision ${revision.revision_id} has no auditable authorization evidence`,
      );
    }
    let browserConfirmed = false;
    try {
      const target = JSON.parse(revision.target_hint_json ?? 'null') as unknown;
      browserConfirmed = revision.channel === 'BROWSER' &&
        typeof target === 'object' && target !== null &&
        (target as Record<string, unknown>).scopeAuthorizationBasis === 'BROWSER_SCOPE_DIALOG';
    } catch {
      browserConfirmed = false;
    }
    const commandAuthorized = revision.channel !== 'HOOK' &&
      userTextAuthorizesUserGlobalScope(revision.command_text);
    const kind = browserConfirmed
      ? 'BROWSER_SCOPE_DIALOG'
      : commandAuthorized
        ? 'COMMAND_TEXT'
        : null;
    if (kind === null) {
      throw new Error(
        `migration 0039 predecessor: USER_GLOBAL revision ${revision.revision_id} has no auditable authorization evidence`,
      );
    }
    if (!repair) {
      if (
        revision.authorization_kind !== kind ||
        revision.authorization_command_id !== revision.command_id
      ) {
        throw new Error(
          `schema invariant after migration 0039: USER_GLOBAL revision ${revision.revision_id} has non-canonical authorization provenance`,
        );
      }
      continue;
    }
    db.run(
      `UPDATE cg_revisions
       SET scope_authorization_kind = ?, scope_authorization_command_id = ?
       WHERE cognitive_revision_id = ?`,
      kind,
      revision.command_id,
      revision.revision_id,
    );
  }
}

/** Highest migration version this build ships; restore compatibility gate. */
export function highestAvailableMigrationVersion(migrationsDir: string): number {
  let highest = 0;
  for (const file of readdirSync(migrationsDir)) {
    const match = MIGRATION_NAME.exec(file);
    if (match?.[1] !== undefined) {
      highest = Math.max(highest, Number(match[1]));
    }
  }
  return highest;
}

/**
 * Forward-only, transactional raw SQL migrations. A failed migration rolls
 * back its transaction so core never serves a half-applied schema; already
 * applied versions are never re-run and out-of-order versions are rejected.
 */
export function runMigrations(db: SqliteDatabase, migrationsDir: string): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at_ms INTEGER NOT NULL
    )
  `);

  const appliedRows = db.all<{ version: number }>(
    'SELECT version FROM app_schema_migrations',
  );
  const applied = new Set(appliedRows.map((row) => row.version));
  assertPublishedF1Schema(db, applied);
  let maxApplied = applied.size === 0 ? 0 : Math.max(...applied);

  const seenVersions = new Set<number>();
  const migrations = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => {
      const match = MIGRATION_NAME.exec(file);
      if (!match || match[1] === undefined) {
        throw new Error(`invalid migration file name: ${file}`);
      }
      const version = Number(match[1]);
      if (seenVersions.has(version)) {
        throw new Error(`duplicate migration version: ${version}`);
      }
      seenVersions.add(version);
      return { file, version };
    })
    .sort((left, right) => left.version - right.version);

  const appliedNow: number[] = [];
  for (const { file, version } of migrations) {
    if (applied.has(version)) {
      continue;
    }
    if (version <= maxApplied) {
      throw new Error(`forward-only migration violation: ${file} (already at ${maxApplied})`);
    }
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    const rebuildsForeignKeyParents = FOREIGN_KEY_REBUILD_MIGRATIONS.has(file);
    const foreignKeysWereEnabled =
      rebuildsForeignKeyParents && db.pragmaValue<number>('foreign_keys') === 1;

    // SQLite cannot replace a referenced parent table while foreign keys are
    // enforced, even when the replacement has the same name and all child
    // rows remain valid. These two forward migrations deliberately rebuild
    // such parents. Scope the suspension to them, preserve the caller's
    // setting, and validate the fully rebuilt graph before recording success.
    if (foreignKeysWereEnabled) {
      db.exec('PRAGMA foreign_keys = OFF');
    }
    try {
      db.transaction(() => {
        assertMigrationPrecondition(db, file);
        if (file === F1_SOURCE_PROJECT_EVIDENCE_SPANS_MIGRATION) {
          normalizeHistoricalV17SourceTurnColumns(db);
        }
        if (file === F1_SCOPE_AUTHORIZATION_SEMANTIC_REPAIR_MIGRATION) {
          reconcileHistoricalScopeAuthorization(db, true);
        }
        db.exec(sql);
        if (
          rebuildsForeignKeyParents &&
          db.all<{ table: string }>('PRAGMA foreign_key_check').length > 0
        ) {
          throw new Error(`foreign-key integrity failure after ${file}`);
        }
        db.run(
          'INSERT INTO app_schema_migrations (version, applied_at_ms) VALUES (?, ?)',
          version,
          Date.now(),
        );
      });
    } finally {
      if (foreignKeysWereEnabled) {
        db.exec('PRAGMA foreign_keys = ON');
      }
    }
    appliedNow.push(version);
    applied.add(version);
    maxApplied = version;
    assertPublishedF1Schema(db, applied);
  }
  return appliedNow;
}
