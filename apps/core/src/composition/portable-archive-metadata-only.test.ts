import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../test-support/global-schema-test-support.js';
import {
  MemoryPortableInventoryJournal as MemoryInventoryJournal,
  portableOwnerRecord as ownerRecord,
  portableOwnerSegments as owners,
  portableTestProducer as currentProducer,
} from '../test-support/portable-archive-test-support.js';
import {
  createPortableSemanticFixture,
  MemoryContentTarget,
  MemoryRestoreTarget,
  portableOrigin,
  sourceOrganization,
  sourceRecord,
  sourceRevision,
} from '../test-support/portable-archive-semantic-fixture.js';
import { openDatabase as openPlatformDatabase } from './database-platform-policy.js';
import { type PortableArchiveFrame, readPortableArchiveFrames, writePortableArchiveFrames } from './portable-archive-format.js';
import { createPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import { readPortableArchive } from './portable-archive-reader.js';
import { writePortableArchive } from './portable-archive-writer.js';
import { createPortableOwnerCodecs, type PortableOwnerRecord } from './portable-owner-records.js';
import { restorePortableArchiveToStaging } from './portable-staging-restore.js';
import { baselineReadModelPublication } from './read-model-publication.js';

const { sqliteRelationships, cleanup } = createPortableSemanticFixture();
afterEach(cleanup);

const METADATA_PASSPHRASE = 'portable cross platform fixture passphrase';
const METADATA_SALT = Buffer.alloc(32, 0x35);
const METADATA_ARCHIVE_ID = Buffer.alloc(16, 0x46);

type MetadataFixtureFidelity = 'LIVE_CAPTURE' | 'ACCEPTED_METADATA_ONLY';

function metadataFixtureRecords(fidelity: MetadataFixtureFidelity, withRevision: boolean): PortableOwnerRecord[] {
  const alias = 'a'.repeat(43);
  const records = [
    ownerRecord({
      ownerId: 'user-control',
      ownerOrdinal: 0,
      recordType: 'USER',
      ordinal: 0,
      tuple: ['user-1'],
      body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'user-1' },
    }),
    ownerRecord({
      ownerId: 'data-lifecycle',
      ownerOrdinal: 1,
      recordType: 'RESTORE_EPOCH',
      ordinal: 0,
      tuple: ['singleton'],
      body: { restoreEpoch: 0 },
    }),
    ownerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'ORGANIZATION',
      ordinal: 0,
      tuple: ['source-1'],
      body: sourceOrganization().body,
    }),
    ownerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'PORTABLE_ORIGIN',
      ordinal: 1,
      tuple: [alias],
      body: { ...portableOrigin().body, originClass: 'AGENT', sourceKind: 'AGENT_CONVERSATION', agentType: 'codex', captureOrigin: 'LIVE', fidelity },
    }),
    ownerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'SOURCE',
      ordinal: 2,
      tuple: ['source-1'],
      body: { ...sourceRecord().body, sourceKind: 'AGENT_CONVERSATION' },
    }),
  ];
  if (withRevision)
    records.push(
      ownerRecord({
        ownerId: 'source-evidence',
        ownerOrdinal: 2,
        recordType: 'SOURCE_REVISION',
        ordinal: 3,
        tuple: ['source-revision-1'],
        body: { ...sourceRevision().body, contentId: null, revisionKind: 'USER_PROMPT_SUBMITTED' },
      }),
    );
  return records;
}

async function writeMetadataFixture(fidelity: MetadataFixtureFidelity, withRevision: boolean): Promise<Buffer> {
  const records = metadataFixtureRecords(fidelity, withRevision);
  const parts: Buffer[] = [];
  const relationships = sqliteRelationships();
  try {
    await writePortableArchive({
      platformPolicy: createPortableArchivePlatformPolicy(),
      passphrase: METADATA_PASSPHRASE,
      salt: METADATA_SALT,
      archiveId: METADATA_ARCHIVE_ID,
      relationships,
      prepare: () => ({
        owners: owners(records),
        items: () => records.map((record) => ({ kind: 'OWNER_RECORD' as const, record })),
        inventory: new MemoryInventoryJournal(),
        producer: currentProducer(),
        cut: {
          operationId: 'metadata-only-fixture',
          cutCreatedAtMs: 1,
          snapshotSha256: 'a'.repeat(64),
          snapshotBytes: 2,
          pinCount: 0,
          pinDigest: createHash('sha256').digest('hex'),
          databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 64 },
          restoreEpoch: 0,
        },
        connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      }),
      write: async (bytes) => {
        parts.push(Buffer.from(bytes));
      },
    });
    return Buffer.concat(parts);
  } finally {
    relationships.close();
  }
}

// Authenticated adversarial producer for one fixed, small fixture. Every owner
// record must remain one fragment. It changes only the origin fidelity and the
// physical/semantic checksums and lengths required by that change.
async function relabelMetadataFixture(archive: Buffer, fidelity: MetadataFixtureFidelity): Promise<Buffer> {
  const frames: PortableArchiveFrame[] = [];
  await readPortableArchiveFrames({
    chunks: [archive],
    passphrase: METADATA_PASSPHRASE,
    onFrame: async (frame) => {
      frames.push({ ...frame, plaintext: Buffer.from(frame.plaintext) });
    },
  });
  expect(frames.length).toBeLessThan(32);
  const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>;
  const encode = (value: unknown) => Buffer.from(canonicalJsonScj1(value), 'utf8');
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const changed = new Map<string, { bytes: Buffer; delta: number }>();
  const sourceDigest = createHash('sha256');
  let sourceBytes = 0;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    if (frame.kind !== 'OWNER_DATA') continue;
    const plaintext = Buffer.from(frame.plaintext);
    const idLength = plaintext.readUInt16BE(0);
    const prefixLength = 62 + idLength;
    expect(plaintext.readUInt32BE(2 + idLength)).toBe(0);
    expect(plaintext.readUInt32BE(6 + idLength)).toBe(1);
    expect(plaintext.readBigUInt64BE(50 + idLength)).toBe(0n);
    let bytes = plaintext.subarray(prefixLength);
    expect(plaintext.readBigUInt64BE(10 + idLength)).toBe(BigInt(bytes.length));
    expect(plaintext.readUInt32BE(58 + idLength)).toBe(bytes.length);
    const record = json(bytes);
    if (record.recordType === 'PORTABLE_ORIGIN') {
      expect(frame.ownerOrdinal).toBe(2);
      const body = record.body as Record<string, unknown>;
      expect(body).toMatchObject({ originClass: 'AGENT', captureOrigin: 'LIVE', fidelity: 'LIVE_CAPTURE' });
      const rewritten = encode({ ...record, body: { ...body, fidelity } });
      changed.set(String(record.recordId), { bytes: rewritten, delta: rewritten.length - bytes.length });
      const prefix = Buffer.from(plaintext.subarray(0, prefixLength));
      prefix.writeBigUInt64BE(BigInt(rewritten.length), 10 + idLength);
      Buffer.from(digest(rewritten), 'hex').copy(prefix, 18 + idLength);
      prefix.writeUInt32BE(rewritten.length, 58 + idLength);
      frames[i] = { ...frame, plaintext: Buffer.concat([prefix, rewritten]) };
      bytes = rewritten;
    }
    if (frame.ownerOrdinal === 2) {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      sourceDigest.update(length).update(bytes);
      sourceBytes += bytes.length;
    }
  }
  expect(changed.size).toBe(1);
  const recordsDigest = sourceDigest.digest('hex');
  let metadataDigest = '';
  const inventorySummaries: { chunkIndex: number; entryCount: number; plaintextDigest: string }[] = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    if (frame.kind === 'OWNER_METADATA' && frame.ownerOrdinal === 2) {
      const plaintext = encode({ ...json(frame.plaintext), logicalBytes: sourceBytes, recordsDigest });
      metadataDigest = digest(plaintext);
      frames[i] = { ...frame, plaintext };
    }
    if (frame.kind === 'INVENTORY_CHUNK') {
      const chunk = json(frame.plaintext);
      const entries = (chunk.entries as Record<string, unknown>[]).map((entry) => {
        const value = changed.get(String(entry.id));
        return value === undefined ? entry : { ...entry, totalBytes: value.bytes.length, fullDigest: digest(value.bytes) };
      });
      const plaintext = encode({ ...chunk, entries });
      inventorySummaries.push({ chunkIndex: Number(chunk.chunkIndex), entryCount: entries.length, plaintextDigest: digest(plaintext) });
      frames[i] = { ...frame, plaintext };
    }
  }
  expect(metadataDigest).toHaveLength(64);
  expect(inventorySummaries).toHaveLength(1);
  const parts: Buffer[] = [];
  const rolling = createHash('sha256');
  let physicalBytes = 0;
  let physicalCount = 0;
  let rootBytes: Buffer | null = null;
  await writePortableArchiveFrames({
    passphrase: METADATA_PASSPHRASE,
    salt: METADATA_SALT,
    archiveId: METADATA_ARCHIVE_ID,
    write: async (bytes) => {
      parts.push(Buffer.from(bytes));
    },
    afterFrame: async (physical) => {
      if (physical.frame.kind === 'EOF') return;
      rolling.update(physical.header).update(physical.ciphertext).update(physical.tag);
      physicalBytes += physical.header.length + physical.ciphertext.length + physical.tag.length;
      physicalCount += 1;
    },
    frames: async function* (context) {
      for (const frame of frames) {
        if (frame.kind === 'ROOT_INDEX') {
          const root = json(frame.plaintext);
          const totals = root.totals as Record<string, unknown>;
          rootBytes = encode({
            ...root,
            inventoryChunks: inventorySummaries,
            owners: (root.owners as Record<string, unknown>[]).map((owner) =>
              owner.ownerOrdinal === 2 ? { ...owner, logicalBytes: sourceBytes, metadataPlaintextDigest: metadataDigest } : owner,
            ),
            totals: {
              ...totals,
              bytesBeforeRoot: physicalBytes,
              framesBeforeRoot: physicalCount,
              ownerRecordBytes: Number(totals.ownerRecordBytes) + [...changed.values()].reduce((sum, value) => sum + value.delta, 0),
            },
          });
          yield { ...frame, plaintext: rootBytes };
          continue;
        }
        if (frame.kind === 'EOF') {
          if (rootBytes === null) throw new Error('metadata fixture root missing');
          yield {
            ...frame,
            plaintext: encode({
              ...json(frame.plaintext),
              inventoryChunkDigests: inventorySummaries.map((entry) => entry.plaintextDigest),
              preEofBytes: physicalBytes,
              preEofFrameCount: physicalCount,
              preEofRollingDigest: rolling.digest('hex'),
              publicHeaderDigest: context.publicHeaderDigest,
              rootIndexDigest: digest(rootBytes),
            }),
          };
          continue;
        }
        yield frame;
      }
    },
  });
  return Buffer.concat(parts);
}

describe('SAPPA01 metadata-only Agent archive', () => {
  it('reads an encrypted metadata-only Agent Source with no revision', async () => {
    const archive = await writeMetadataFixture('ACCEPTED_METADATA_ONLY', false);
    const relationships = sqliteRelationships();
    try {
      await expect(
        readPortableArchive({ chunks: [archive], passphrase: METADATA_PASSPHRASE, inventory: new MemoryInventoryJournal(), relationships }),
      ).resolves.toMatchObject({ databaseSchemaVersion: 64, contentCount: 0 });
      expect(relationships.get('origins', 'a'.repeat(43))).toMatchObject({ fidelity: 'ACCEPTED_METADATA_ONLY' });
      expect(relationships.get('source-revision-summaries', 'source-1')).toBeUndefined();
    } finally {
      relationships.close();
    }
  });

  it('reads the relabeled encrypted LIVE_CAPTURE control through every semantic check', async () => {
    const archive = await relabelMetadataFixture(await writeMetadataFixture('LIVE_CAPTURE', true), 'LIVE_CAPTURE');
    const relationships = sqliteRelationships();
    try {
      await expect(
        readPortableArchive({ chunks: [archive], passphrase: METADATA_PASSPHRASE, inventory: new MemoryInventoryJournal(), relationships }),
      ).resolves.toMatchObject({ databaseSchemaVersion: 64, contentCount: 0 });
      expect(relationships.get('source-revision-summaries', 'source-1')).toEqual({ count: 1, maximum: 1 });
    } finally {
      relationships.close();
    }
  });

  it('rejects an authenticated metadata-only origin carrying a Source revision', async () => {
    const archive = await relabelMetadataFixture(await writeMetadataFixture('LIVE_CAPTURE', true), 'ACCEPTED_METADATA_ONLY');
    const relationships = sqliteRelationships();
    const targets = (['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const).map((owner) => new MemoryRestoreTarget(owner));
    try {
      await expect(
        readPortableArchive({
          chunks: [archive],
          passphrase: METADATA_PASSPHRASE,
          inventory: new MemoryInventoryJournal(),
          relationships,
          restore: { codecs: createPortableOwnerCodecs(), targets, contentTarget: new MemoryContentTarget() },
        }),
      ).rejects.toMatchObject({ name: 'PortableArchiveSemanticError', code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
      expect(relationships.get('origins', 'a'.repeat(43))).toMatchObject({ fidelity: 'ACCEPTED_METADATA_ONLY' });
      expect(relationships.get('source-revision-summaries', 'source-1')).toEqual({ count: 1, maximum: 1 });
      expect(targets[2]!.records.map((record) => record.recordType)).toContain('SOURCE_REVISION');
    } finally {
      relationships.close();
    }
  });

  it('rolls back malicious metadata-only archive records in the real staging transaction', async () => {
    const archive = await relabelMetadataFixture(await writeMetadataFixture('LIVE_CAPTURE', true), 'ACCEPTED_METADATA_ONLY');
    const harness = createGlobalSchemaTestHarness();
    const relationships = sqliteRelationships();
    try {
      const database = harness.databaseAt(join(harness.temporaryDirectory(), 'stage.sqlite'), openPlatformDatabase);
      runMigrations(database, defaultMigrationsDir);
      await expect(
        restorePortableArchiveToStaging({
          database,
          readModelPublication: baselineReadModelPublication,
          chunks: [archive],
          passphrase: METADATA_PASSPHRASE,
          inventory: new MemoryInventoryJournal(),
          relationships,
          restoredAtMs: 10,
          targetRestoreEpoch: 0,
          installation: {
            installationId: 'synthetic-install',
            controlCenterPort: 43119,
            dataGenerationId: 'synthetic-generation',
            activePairBindingId: 'synthetic-binding',
          },
        }),
      ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
      expect(database.inTransaction).toBe(false);
      for (const table of ['uc_users', 'se_portable_origins', 'se_sources', 'se_source_organizations', 'se_source_revisions']) {
        expect(database.get(`SELECT COUNT(*) AS n FROM ${table}`)).toEqual({ n: 0 });
      }
      expect(database.get('SELECT restore_epoch AS epoch FROM sl_schema_metadata WHERE metadata_id = 1')).toEqual({ epoch: 0 });
      expect(relationships.get('source-revision-summaries', 'source-1')).toEqual({ count: 1, maximum: 1 });
    } finally {
      productionResourceCleanupPolicy.run('metadata-only stage fixture cleanup failed', [() => relationships.close(), () => harness.cleanup()]);
    }
  });
});
