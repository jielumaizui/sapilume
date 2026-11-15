import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { SqliteCognitionPortableExportRepository } from '../adapters/sqlite/cognition-portable-export-repository.js';
import { SqliteCognitionPortableRestoreRepository } from '../adapters/sqlite/cognition-portable-restore-repository.js';
import { SqliteDataLifecyclePortableExportRepository } from '../adapters/sqlite/data-lifecycle-portable-export-repository.js';
import { SqliteDataLifecyclePortableRestoreRepository } from '../adapters/sqlite/data-lifecycle-portable-restore-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { SqliteSourceEvidencePortableExportRepository } from '../adapters/sqlite/source-evidence-portable-export-repository.js';
import { SqliteSourceEvidencePortableRestoreRepository } from '../adapters/sqlite/source-evidence-portable-restore-repository.js';
import { SqliteUserControlPortableExportRepository } from '../adapters/sqlite/user-control-portable-export-repository.js';
import { SqliteUserControlPortableRestoreRepository } from '../adapters/sqlite/user-control-portable-restore-repository.js';
import type { PortableArchiveCryptoPolicy } from './portable-archive-format.js';
import { type PortableArchiveSemanticReadReceipt, readPortableArchive } from './portable-archive-reader.js';
import type { PortableArchiveInventoryJournal, PortableArchiveRelationshipIndex } from './portable-archive-semantic.js';
import { rebuildPortableDerivedState } from './portable-derived-rebuild.js';
import { freezePortableExportOrigins } from './portable-export-origins.js';
import { createPortableOwnerCodecs } from './portable-owner-records.js';
import { collectPortableOriginFacts } from './portable-owner-registry.js';
import type { ReadModelPublicationStrategy } from './read-model-publication.js';

export interface PortableStagingValidationChecks {
  readonly quickCheck: 'PASSED';
  readonly foreignKeyCheck: 'PASSED';
  readonly ownerReferentialCheck: 'PASSED';
  readonly portableRoundTripCheck: 'PASSED';
  readonly dbBindingCheck: 'PASSED';
}

export interface PortableStagingRestoreReceipt {
  readonly archive: PortableArchiveSemanticReadReceipt;
  readonly restoreEpoch: number;
  readonly checks: PortableStagingValidationChecks;
}

function assertFreshStagingDatabase(database: SqliteDatabase): void {
  const metadata = database.get<{ family: string; kind: string; version: number; epoch: number }>(`
    SELECT schema_family AS family, payload_kind AS kind, schema_version AS version, restore_epoch AS epoch
    FROM sl_schema_metadata WHERE metadata_id = 1
  `);
  if (JSON.stringify(metadata) !== JSON.stringify({ family: 'sapilume-global-v1', kind: 'RUNTIME', version: 72, epoch: 0 })) {
    throw new Error('PORTABLE_STAGING_SCHEMA_INVALID');
  }
  if (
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
  ) {
    throw new Error('PORTABLE_STAGING_NOT_FRESH');
  }
  for (const table of [
    'uc_users',
    'uc_cognition_model_profiles',
    'dl_deletion_generations',
    'dl_deletion_tombstones',
    'se_sources',
    'se_source_revisions',
    'se_evidence',
    'se_content_objects',
    'se_portable_origins',
    'cg_cognitions',
    'cg_revisions',
    'cg_relations',
    'cg_topics',
    'dl_portable_restore_operations',
    'uc_agent_registrations',
    'dl_data_use_grants',
    'cg_operations',
    'ct_context_packs',
    'ar_run_coordination_records',
    'app_installations',
  ]) {
    if (database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)?.count !== 0) {
      throw new Error('PORTABLE_STAGING_NOT_FRESH');
    }
  }
}

function assertPortableRoundTrip(
  database: SqliteDatabase,
  archive: PortableArchiveSemanticReadReceipt,
  cryptoPolicy: PortableArchiveCryptoPolicy | undefined,
): void {
  const sources = {
    userControl: new SqliteUserControlPortableExportRepository(database),
    dataLifecycle: new SqliteDataLifecyclePortableExportRepository(database),
    sourceEvidence: new SqliteSourceEvidencePortableExportRepository(database),
    cognition: new SqliteCognitionPortableExportRepository(database),
  };
  const codecs = createPortableOwnerCodecs();
  const aliasKey = Buffer.alloc(32, 0x5a);
  try {
    const origins = freezePortableExportOrigins({
      originAliasKey: aliasKey,
      facts: collectPortableOriginFacts(codecs, sources),
      cryptoPolicy,
    });
    for (const [ordinal, codec] of codecs.entries()) {
      const actual = codec.roundTripEstimate(sources, origins);
      const expected = archive.roundTripEstimates[ordinal];
      if (
        expected === undefined ||
        actual.recordCount !== expected.recordCount ||
        actual.contentRefCount !== expected.contentRefCount ||
        actual.logicalBytes !== expected.logicalBytes ||
        (codec.ownerId === 'data-lifecycle' && actual.recordsDigest !== expected.recordsDigest) ||
        actual.recordTypes.join('\0') !== expected.recordTypes.join('\0')
      ) {
        throw new Error('PORTABLE_STAGING_ROUND_TRIP_INVALID');
      }
    }
    const content = database.get<{ count: number; bytes: number }>(`
      SELECT COUNT(*) AS count, COALESCE(SUM(byte_length), 0) AS bytes
      FROM se_content_objects WHERE payload IS NOT NULL
    `);
    if (content?.count !== archive.contentCount || content.bytes !== archive.contentBytes) {
      throw new Error('PORTABLE_STAGING_CONTENT_INVENTORY_INVALID');
    }
  } finally {
    aliasKey.fill(0);
  }
}

export function verifyPortableOwnerReferences(database: SqliteDatabase): void {
  const violations = database.get<{ count: number }>(`
    SELECT
      (SELECT COUNT(*) FROM uc_users) - 1
      + (SELECT COUNT(*) FROM se_sources AS source
         WHERE NOT EXISTS (SELECT 1 FROM se_source_organizations AS owner WHERE owner.source_id = source.source_id))
      + (SELECT COUNT(*) FROM se_sources AS source
         WHERE source.portable_origin_id IS NULL OR source.origin_agent_id IS NOT NULL
            OR source.connector_installation_id IS NOT NULL OR source.native_session_id IS NOT NULL)
      + (SELECT COUNT(*) FROM se_sources AS source
         LEFT JOIN se_portable_web_sources AS web ON web.source_id = source.source_id
         WHERE (source.source_kind = 'WEB') <> (web.source_id IS NOT NULL))
      + (SELECT COUNT(*) FROM se_portable_web_sources AS web
         JOIN se_source_revisions AS revision ON revision.source_id = web.source_id
         LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id
         WHERE revision.revision_kind <> 'WEB_FETCH_V1' OR content.content_id IS NULL OR content.sha256 <> web.content_sha256)
      + (SELECT COUNT(*) FROM cg_cognitions AS cognition
         WHERE cognition.current_revision_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM cg_revisions AS revision
           WHERE revision.cognitive_revision_id = cognition.current_revision_id
             AND revision.cognition_id = cognition.cognition_id
         ))
      + (SELECT COUNT(*) FROM dl_portable_restore_operations)
      AS count
  `)?.count;
  if (violations !== 0) throw new Error('PORTABLE_STAGING_OWNER_REFERENTIAL_INVALID');
}

export function verifyPortableAutoincrementSeeds(database: SqliteDatabase): void {
  const primaryKeys = new Map<string, string>([
    ['se_connector_turns', 'acceptance_seq'],
    ['se_user_command_receipts', 'accepted_seq'],
    ['ct_evidence_qa_qualifications', 'qualification_sequence'],
    ['cg_topic_memberships', 'membership_seq'],
    ['cg_collection_items', 'item_seq'],
    ['cg_delivery_exceptions', 'exception_seq'],
    ['app_cognition_workshop_findings', 'projection_seq'],
    ['app_cognition_moc_nodes', 'page_seq'],
    ['app_cognition_moc_edges', 'edge_seq'],
    ['app_cognition_moc_memberships', 'membership_seq'],
  ]);
  const rows = database.all<{ name: string; seq: number }>('SELECT name, seq FROM sqlite_sequence ORDER BY name');
  const sequenceOwners = new Set(rows.map(({ name }) => name));
  for (const row of rows) {
    const key = primaryKeys.get(row.name);
    const maximum = key === undefined ? undefined : database.get<{ maximum: number }>(`SELECT COALESCE(MAX(${key}), 0) AS maximum FROM ${row.name}`)?.maximum;
    // SQLite records the greatest AUTOINCREMENT value ever allocated. Empty
    // INSERT...SELECT statements may materialize zero; deletes and failed
    // UPSERT attempts may leave a valid gap above MAX(id).
    if (key === undefined || maximum === undefined || !Number.isSafeInteger(maximum) || !Number.isSafeInteger(row.seq) || row.seq < 0 || maximum > row.seq)
      throw new Error('PORTABLE_STAGING_SEQUENCE_INVALID');
  }
  for (const [table, key] of primaryKeys) {
    const maximum = database.get<{ maximum: number }>(`SELECT COALESCE(MAX(${key}), 0) AS maximum FROM ${table}`)?.maximum;
    if (maximum === undefined || !Number.isSafeInteger(maximum) || (maximum > 0 && !sequenceOwners.has(table))) {
      throw new Error('PORTABLE_STAGING_SEQUENCE_INVALID');
    }
  }
}

export async function restorePortableArchiveToStaging(input: {
  readonly database: SqliteDatabase;
  readonly readModelPublication: ReadModelPublicationStrategy;
  readonly chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly passphrase: string;
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
  readonly inventory: PortableArchiveInventoryJournal;
  readonly relationships: PortableArchiveRelationshipIndex;
  readonly restoredAtMs: number;
  readonly targetRestoreEpoch: number;
  readonly installation: {
    readonly installationId: string;
    readonly controlCenterPort: number;
    readonly dataGenerationId: string;
    readonly activePairBindingId: string;
  };
  readonly signal?: AbortSignal | undefined;
}): Promise<PortableStagingRestoreReceipt> {
  const signal = input.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  assertFreshStagingDatabase(input.database);
  const userControl = new SqliteUserControlPortableRestoreRepository(input.database);
  const dataLifecycle = new SqliteDataLifecyclePortableRestoreRepository(input.database, input.restoredAtMs, input.targetRestoreEpoch);
  const sourceEvidence = new SqliteSourceEvidencePortableRestoreRepository(input.database);
  const cognition = new SqliteCognitionPortableRestoreRepository(input.database);
  input.database.exec('BEGIN IMMEDIATE');
  try {
    input.database.exec('PRAGMA defer_foreign_keys = ON');
    const archive = await readPortableArchive({
      cryptoPolicy: input.cryptoPolicy,
      chunks: input.chunks,
      passphrase: input.passphrase,
      inventory: input.inventory,
      relationships: input.relationships,
      restore: {
        codecs: createPortableOwnerCodecs(),
        targets: [userControl, dataLifecycle, sourceEvidence, cognition],
        contentTarget: sourceEvidence,
      },
      signal,
    });
    signal.throwIfAborted();
    if (archive.databaseSchemaVersion < 29 || archive.databaseSchemaVersion > 72) {
      throw new Error('PORTABLE_ARCHIVE_SCHEMA_UNSUPPORTED');
    }
    sourceEvidence.finalize(archive.cutCreatedAtMs);
    cognition.finalize();
    const restoreEpoch = dataLifecycle.finalize();
    const installations = new SqliteInstallationRepository(input.database);
    installations.create(input.installation.controlCenterPort, input.installation.installationId, input.restoredAtMs);
    installations.bindActivePair(input.installation);
    await rebuildPortableDerivedState(input.database, input.restoredAtMs, input.readModelPublication, signal);
    signal.throwIfAborted();
    if (input.database.all(`PRAGMA foreign_key_check`).length !== 0) throw new Error('PORTABLE_STAGING_FOREIGN_KEY_INVALID');
    if (input.database.get<{ quick_check: string }>('PRAGMA quick_check')?.quick_check !== 'ok') {
      throw new Error('PORTABLE_STAGING_QUICK_CHECK_INVALID');
    }
    verifyPortableOwnerReferences(input.database);
    assertPortableRoundTrip(input.database, archive, input.cryptoPolicy);
    verifyPortableAutoincrementSeeds(input.database);
    installations.assertActivePairBinding(input.installation);
    await yieldToEventLoop();
    signal.throwIfAborted();
    input.database.exec('COMMIT');
    return Object.freeze({
      archive,
      restoreEpoch,
      checks: Object.freeze({
        quickCheck: 'PASSED',
        foreignKeyCheck: 'PASSED',
        ownerReferentialCheck: 'PASSED',
        portableRoundTripCheck: 'PASSED',
        dbBindingCheck: 'PASSED',
      }),
    });
  } catch (error) {
    if (input.database.isOpen && input.database.inTransaction) {
      try {
        input.database.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'portable staging restore and rollback both failed');
      }
    }
    throw error;
  }
}
