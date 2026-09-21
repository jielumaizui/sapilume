import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { defaultRestoreSchemaClassificationPath } from './paths.js';

const QUERY_VERSION = 'P2_RESTORE_EMPTY_TARGET_QUERY_V1';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const IDENTIFIER = /^[a-z][a-z0-9_]*$/u;
const DATA_USE_KINDS = [
  'CONTEXT_DELIVERY',
  'CONVERSATION_HISTORY_READ',
  'DIRECTORY_SYNC',
  'EVOLUTION_ANALYSIS',
  'MODEL_PROCESSING',
  'NEW_CONVERSATION_CAPTURE',
  'NEW_FILE_IMPORT',
  'USER_COMMAND_CAPTURE',
] as const;

type Category =
  | 'SEED_FROM_CURRENT_BUILD'
  | 'TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE'
  | 'RESTORE'
  | 'BLOCK_IF_NONEMPTY'
  | 'REBUILD'
  | 'DISCARD_AS_DEVICE_LOCAL';

interface ClassificationEntry {
  readonly objectName: string;
  readonly type: 'table' | 'view' | 'virtual-table' | 'fts-shadow';
  readonly category: Category;
  readonly owner: string;
  readonly predicate: string;
  readonly action: string;
  readonly parentVirtualTable: string | null;
}

export interface PortableRestoreTargetInspection {
  readonly targetEmptyDigest: string;
  readonly targetBootstrapDigest: string;
  readonly bootstrapUserId: string;
  readonly countsByCategory: Readonly<Record<Category, number>>;
  readonly discardedRows: number;
  readonly rebuildableRows: number;
}

export class PortableRestoreTargetRejected extends Error {
  readonly code = 'PORTABLE_RESTORE_TARGET_NONEMPTY';
  constructor() {
    super('portable restore requires an exact empty installation target');
    this.name = 'PortableRestoreTargetRejected';
  }
}

function reject(): never {
  throw new PortableRestoreTargetRejected();
}

function registry(path: string): readonly ClassificationEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return reject();
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) reject();
  const root = parsed as Record<string, unknown>;
  if (root.schema !== 'P2_RESTORE_SCHEMA_CLASSIFICATION_V1' || root.schemaVersion !== 44 || !Array.isArray(root.objects)) reject();
  const seen = new Set<string>();
  return Object.freeze(
    root.objects.map((value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) reject();
      const entry = value as Record<string, unknown>;
      if (
        Object.keys(entry).sort().join('\0') !== 'action\0category\0objectName\0owner\0parentVirtualTable\0predicate\0type' ||
        typeof entry.objectName !== 'string' ||
        !IDENTIFIER.test(entry.objectName) ||
        seen.has(entry.objectName) ||
        !['table', 'view', 'virtual-table', 'fts-shadow'].includes(String(entry.type)) ||
        ![
          'SEED_FROM_CURRENT_BUILD',
          'TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE',
          'RESTORE',
          'BLOCK_IF_NONEMPTY',
          'REBUILD',
          'DISCARD_AS_DEVICE_LOCAL',
        ].includes(String(entry.category)) ||
        typeof entry.owner !== 'string' ||
        typeof entry.predicate !== 'string' ||
        typeof entry.action !== 'string' ||
        (entry.parentVirtualTable !== null && typeof entry.parentVirtualTable !== 'string')
      )
        reject();
      seen.add(entry.objectName);
      return Object.freeze(entry as unknown as ClassificationEntry);
    }),
  );
}

function count(database: SqliteDatabase, objectName: string): number {
  const value = database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM "${objectName}"`)?.count;
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) reject();
  return value;
}

function assertSeed(database: SqliteDatabase, entry: ClassificationEntry, rowCount: number): void {
  if (entry.objectName === 'sl_schema_migrations') {
    if (rowCount !== 44 || database.get<{ version: number }>('SELECT MAX(version) AS version FROM sl_schema_migrations')?.version !== 44) reject();
    return;
  }
  if (entry.objectName === 'sl_schema_metadata') {
    const value = database.get<{ family: string; kind: string; version: number }>(`
      SELECT schema_family AS family, payload_kind AS kind, schema_version AS version
      FROM sl_schema_metadata WHERE metadata_id = 1
    `);
    if (rowCount !== 1 || JSON.stringify(value) !== JSON.stringify({ family: 'sapilume-global-v1', kind: 'RUNTIME', version: 44 })) reject();
    return;
  }
  if (entry.objectName === 'dl_data_use_generations') {
    const rows = database.all<{ useKind: string; generation: number; updatedAtMs: number }>(`
      SELECT use_kind AS useKind, current_generation AS generation, updated_at_ms AS updatedAtMs
      FROM dl_data_use_generations ORDER BY use_kind
    `);
    if (JSON.stringify(rows) !== JSON.stringify(DATA_USE_KINDS.map((useKind) => ({ useKind, generation: 0, updatedAtMs: 0 })))) reject();
    return;
  }
  if (entry.objectName === 'uc_model_role_activation') {
    if (
      rowCount !== 1 ||
      JSON.stringify(
        database.get(`SELECT model_role, activation_revision, switch_revision, origin, origin_activation_id,
        manual_base_profile_id, manual_base_generation FROM uc_model_role_activation`),
      ) !==
        JSON.stringify({
          model_role: 'LLM',
          activation_revision: 0,
          switch_revision: 0,
          origin: 'MANUAL',
          origin_activation_id: null,
          manual_base_profile_id: null,
          manual_base_generation: null,
        })
    )
      reject();
    return;
  }
  if (entry.objectName !== 'sqlite_sequence') reject();
  const autoIncrementTables = new Set(
    database
      .all<{ name: string }>(`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND instr(upper(sql), 'AUTOINCREMENT') > 0
  `)
      .map(({ name }) => name),
  );
  const sequences = database.all<{ name: string; seq: number }>('SELECT name, seq FROM sqlite_sequence ORDER BY name');
  if (
    sequences.length !== rowCount ||
    sequences.some(({ name, seq }) => {
      if (!autoIncrementTables.has(name) || !Number.isSafeInteger(seq) || seq < 0) return true;
      const maximum = database.get<{ value: number | null }>(`SELECT MAX(rowid) AS value FROM "${name.replaceAll('"', '""')}"`)?.value;
      return maximum !== null && maximum !== undefined && (!Number.isSafeInteger(maximum) || maximum > seq);
    })
  )
    reject();
}

function assertCurrentBuildSingleton(database: SqliteDatabase, entry: ClassificationEntry, rowCount: number): void {
  if (rowCount !== 1) reject();
  if (entry.objectName === 'cg_owner_state') {
    if (
      JSON.stringify(database.get(`SELECT watermark, context_watermark, active_head_count FROM cg_owner_state WHERE owner_id = 1`)) !==
      JSON.stringify({ watermark: 0, context_watermark: 0, active_head_count: 0 })
    )
      reject();
    return;
  }
  if (entry.objectName === 'dl_owner_generation_watermarks') {
    if (
      JSON.stringify(
        database.get(`SELECT permission_generation, deletion_generation, updated_at_ms FROM dl_owner_generation_watermarks WHERE metadata_id = 1`),
      ) !== JSON.stringify({ permission_generation: 0, deletion_generation: 0, updated_at_ms: 0 })
    )
      reject();
    return;
  }
  reject();
}

function bootstrap(database: SqliteDatabase): { row: Record<string, unknown>; digest: string } {
  const rows = database.all<Record<string, unknown>>(`
    SELECT user_id, locale, onboarding_step, created_at_ms, updated_at_ms FROM uc_users
  `);
  if (rows.length !== 1) reject();
  const row = rows[0]!;
  if (
    typeof row.user_id !== 'string' ||
    !UUID_V4.test(row.user_id) ||
    row.locale !== null ||
    row.onboarding_step !== 'bookmark' ||
    typeof row.created_at_ms !== 'number' ||
    !Number.isSafeInteger(row.created_at_ms) ||
    row.created_at_ms < 0 ||
    row.updated_at_ms !== row.created_at_ms
  )
    reject();
  return {
    row,
    digest: createHash('sha256')
      .update(Buffer.from(canonicalJsonScj1(row), 'utf8'))
      .digest('hex'),
  };
}

export function inspectPortableRestoreTarget(input: {
  readonly database: SqliteDatabase;
  readonly currentRestoreOperationId: string | null;
  readonly classificationPath?: string | undefined;
}): PortableRestoreTargetInspection {
  const entries = registry(input.classificationPath ?? defaultRestoreSchemaClassificationPath);
  const categories: Record<Category, number> = {
    SEED_FROM_CURRENT_BUILD: 0,
    TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE: 0,
    RESTORE: 0,
    BLOCK_IF_NONEMPTY: 0,
    REBUILD: 0,
    DISCARD_AS_DEVICE_LOCAL: 0,
  };
  const digestEntries: Record<string, unknown>[] = [];
  let bootstrapFact: ReturnType<typeof bootstrap> | null = null;
  let discardedRows = 0;
  let rebuildableRows = 0;
  for (const entry of entries) {
    const rowCount = count(input.database, entry.objectName);
    categories[entry.category] += 1;
    let reason: string;
    if (entry.category === 'SEED_FROM_CURRENT_BUILD') {
      assertSeed(input.database, entry, rowCount);
      reason = 'CURRENT_BUILD_SEED';
    } else if (entry.category === 'TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE') {
      if (entry.objectName !== 'uc_users' || bootstrapFact !== null) reject();
      bootstrapFact = bootstrap(input.database);
      reason = 'EPHEMERAL_BOOTSTRAP_REPLACED';
    } else if (entry.category === 'RESTORE') {
      if (entry.predicate === 'CURRENT_BUILD_SINGLETON') assertCurrentBuildSingleton(input.database, entry, rowCount);
      else if (entry.predicate !== 'TARGET_EMPTY' || rowCount !== 0) reject();
      reason = entry.predicate === 'CURRENT_BUILD_SINGLETON' ? 'CURRENT_BUILD_SINGLETON' : 'EMPTY_CANONICAL_TARGET';
    } else if (entry.category === 'BLOCK_IF_NONEMPTY') {
      if (entry.predicate === 'ONLY_CURRENT_RESTORE_OPERATION') {
        const foreign =
          input.currentRestoreOperationId === null
            ? rowCount
            : input.database.get<{ count: number }>(
                `
              SELECT COUNT(*) AS count FROM dl_portable_restore_operations WHERE operation_id <> ?
            `,
                input.currentRestoreOperationId,
              )?.count;
        const expected = input.currentRestoreOperationId === null ? 0 : 1;
        if (foreign !== 0 || rowCount !== expected) reject();
      } else if (entry.predicate !== 'TARGET_EMPTY' || rowCount !== 0) reject();
      reason = 'EMPTY_AUTHORITY_OR_WORK_TARGET';
    } else if (entry.category === 'REBUILD') {
      rebuildableRows += rowCount;
      reason = 'REBUILD_FROM_CANONICAL_OWNERS';
    } else {
      discardedRows += rowCount;
      reason = 'DISCARD_DEVICE_LOCAL';
    }
    digestEntries.push({
      category: entry.category,
      countBucket:
        entry.predicate === 'ONLY_CURRENT_RESTORE_OPERATION' || entry.category === 'REBUILD' || entry.category === 'DISCARD_AS_DEVICE_LOCAL'
          ? 'IGNORED'
          : rowCount === 0
            ? 'ZERO'
            : rowCount === 1
              ? 'ONE'
              : 'MANY',
      objectName: entry.objectName,
      queryVersion: QUERY_VERSION,
      reason,
    });
  }
  if (bootstrapFact === null) reject();
  const targetEmptyDigest = createHash('sha256')
    .update(
      Buffer.from(
        canonicalJsonScj1({
          entries: digestEntries,
          queryVersion: QUERY_VERSION,
          schema: 'P2_RESTORE_EMPTY_TARGET_DIGEST_V1',
          targetBootstrapDigest: bootstrapFact.digest,
        }),
        'utf8',
      ),
    )
    .digest('hex');
  return Object.freeze({
    targetEmptyDigest,
    targetBootstrapDigest: bootstrapFact.digest,
    bootstrapUserId: bootstrapFact.row.user_id as string,
    countsByCategory: Object.freeze(categories),
    discardedRows,
    rebuildableRows,
  });
}
