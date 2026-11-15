import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';

import { openReadonlyDatabase } from './readonly-database-platform-policy.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { PortableStagingValidationReceiptSchema, type ActivePair } from './installation-lifecycle-contract.js';
import { verifyRootIdentityV1 } from './fs-target-discipline.js';
import { hashBoundedRegularFileNoFollow } from './bounded-file-digest.js';
import { verifyPortableDerivedState } from './portable-derived-rebuild.js';
import { verifyPortableAutoincrementSeeds, verifyPortableOwnerReferences, type PortableStagingRestoreReceipt } from './portable-staging-restore.js';

const DATABASE_MAX_BYTES = 128 * 1024 ** 3;
const invalid = (detail: string): Error => new Error(`PORTABLE_STAGING_ATTESTATION_INVALID: ${detail}`);

/**
 * Attests the closed staging generation. The returned receipt binds the exact
 * database bytes that the lifecycle owner may activate; no open writer exists
 * while the digest is produced.
 */
export function attestPortableStagingGeneration(input: {
  readonly pair: ActivePair;
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly restore: PortableStagingRestoreReceipt;
  readonly validatedAtMs: number;
}) {
  const pair = input.pair;
  verifyRootIdentityV1(pair.dataDir, pair.dataDirIdentity, invalid, pair.platform);
  const names = [...secureNativeFiles.ownerOnlyDirectoryEntries(pair.dataDir, 4)].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (names.join('\0') !== 'data-generation-owner.scj1\0sapilume.db') {
    throw invalid('data generation contains unexpected or missing artifacts');
  }
  const expectedOwner = canonicalJsonScj1(
    {
      schema: 'DATA_GENERATION_OWNER_V1',
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      dataGenerationId: pair.dataGenerationId,
      activePairBindingId: pair.activePairBindingId,
    },
    invalid,
  );
  const owner = readUtf8RegularFileNoFollow(join(pair.dataDir, 'data-generation-owner.scj1'), 16 * 1024);
  if (owner.content !== expectedOwner) throw invalid('data generation owner differs');
  verifyRootIdentityV1(pair.dataDir, pair.dataDirIdentity, invalid, pair.platform);

  const databasePath = join(pair.dataDir, 'sapilume.db');
  const metadata = lstatSync(databasePath, { bigint: true });
  if (process.platform !== 'win32' && Number(metadata.mode & 0o7777n) !== 0o600) {
    throw invalid('database is not owner-only');
  }
  const databaseFile = hashBoundedRegularFileNoFollow(databasePath, DATABASE_MAX_BYTES, invalid);
  const database = openReadonlyDatabase(databasePath, 5_000);
  try {
    if (database.get<{ quick_check: string }>('PRAGMA quick_check')?.quick_check !== 'ok' || database.all('PRAGMA foreign_key_check').length !== 0)
      throw invalid('closed database integrity checks failed');
    verifyPortableOwnerReferences(database);
    verifyPortableAutoincrementSeeds(database);
    verifyPortableDerivedState(database);
    new SqliteInstallationRepository(database).assertActivePairBinding({
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      dataGenerationId: pair.dataGenerationId,
      activePairBindingId: pair.activePairBindingId,
    });
    const schema = database.get<{ family: string; version: number; epoch: number }>(`
      SELECT schema_family AS family, schema_version AS version, restore_epoch AS epoch
      FROM sl_schema_metadata WHERE metadata_id = 1
    `);
    if (
      schema?.family !== pair.schemaFamily ||
      schema.version !== pair.schemaVersion ||
      schema.epoch !== pair.restoreEpoch ||
      input.restore.restoreEpoch !== pair.restoreEpoch
    ) {
      throw invalid('schema or restore epoch differs from the target pair');
    }
  } finally {
    database.close();
  }
  return PortableStagingValidationReceiptSchema.parse({
    schema: 'PORTABLE_STAGING_VALIDATION_RECEIPT_V1',
    dataGenerationId: pair.dataGenerationId,
    dataRootIdentity: pair.dataDirIdentity,
    databaseRelative: 'sapilume.db',
    databaseBytes: databaseFile.bytes,
    databaseSha256: databaseFile.sha256,
    activePairBindingId: pair.activePairBindingId,
    schemaFamily: pair.schemaFamily,
    schemaVersion: pair.schemaVersion,
    restoreEpoch: pair.restoreEpoch,
    checks: input.restore.checks,
    validatedAtMs: input.validatedAtMs,
  });
}

/** Final pre-CAS proof that the staged bytes and exact target pair still match. */
export function attestPortableStagingReceipt(pair: ActivePair, receiptValue: unknown): void {
  const receipt = PortableStagingValidationReceiptSchema.parse(receiptValue);
  verifyRootIdentityV1(pair.dataDir, pair.dataDirIdentity, invalid, pair.platform);
  const database = hashBoundedRegularFileNoFollow(join(pair.dataDir, receipt.databaseRelative), DATABASE_MAX_BYTES, invalid);
  if (
    receipt.dataGenerationId !== pair.dataGenerationId ||
    canonicalJsonScj1(receipt.dataRootIdentity, invalid) !== canonicalJsonScj1(pair.dataDirIdentity, invalid) ||
    receipt.databaseBytes !== database.bytes ||
    receipt.databaseSha256 !== database.sha256 ||
    receipt.activePairBindingId !== pair.activePairBindingId ||
    receipt.schemaFamily !== pair.schemaFamily ||
    receipt.schemaVersion !== pair.schemaVersion ||
    receipt.restoreEpoch !== pair.restoreEpoch
  ) {
    throw invalid('receipt no longer attests the exact target pair and database');
  }
}
