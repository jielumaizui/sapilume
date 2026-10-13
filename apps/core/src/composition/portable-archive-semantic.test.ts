import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { SqlitePortableArchiveRelationshipIndex } from '../adapters/sqlite/portable-archive-relationship-index.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { windowsPortableArchiveCryptoPolicy } from './portable-archive-crypto-policy.js';
import {
  baselinePortableArchiveCryptoPolicy,
  type PortableArchiveCryptoPolicy,
  type PortableArchiveFrame,
  readPortableArchiveFrames,
  writePortableArchiveFrames,
} from './portable-archive-format.js';
import { createPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import { readPortableArchive } from './portable-archive-reader.js';
import {
  comparePortableArchiveInventoryEntries,
  FRAME_MAX_BYTES,
  MAX_INVENTORY_BYTES,
  MAX_INVENTORY_CHUNKS,
  ownerRecordLogicalId,
  PORTABLE_INVENTORY_ENTRY_MAX_BYTES,
  type PortableArchiveInventoryEntry,
  type PortableArchiveInventoryJournal,
  type PortableArchiveLogicalItem,
  type PortableArchiveOwnerSegment,
  type PortableArchiveWritePlan,
  type PortableArchiveRelationshipIndex,
} from './portable-archive-semantic.js';
import { portableArchiveFragmentPrefixBytes, portableArchiveWorstCaseBytes, writePortableArchive } from './portable-archive-writer.js';
import {
  createPortableOwnerCodecs,
  PORTABLE_RECORD_TYPES,
  type PortableContentRestoreWritePort,
  type PortableOwnerId,
  type PortableOwnerRecord,
  type PortableOwnerRestoreRecord,
  type PortableOwnerRestoreWritePort,
} from './portable-owner-records.js';

class MemoryInventoryJournal implements PortableArchiveInventoryJournal {
  private readonly values: PortableArchiveInventoryEntry[] = [];

  async append(entry: PortableArchiveInventoryEntry): Promise<void> {
    this.values.push({ ...entry });
  }

  async *entries(): AsyncIterable<PortableArchiveInventoryEntry> {
    yield* [...this.values].sort(comparePortableArchiveInventoryEntries);
  }
}

class ReturningMismatchInventoryJournal implements PortableArchiveInventoryJournal {
  private readonly values: PortableArchiveInventoryEntry[] = [];
  returnObserved = false;

  async append(entry: PortableArchiveInventoryEntry): Promise<void> {
    this.values.push({ ...entry });
  }

  async *entries(): AsyncIterable<PortableArchiveInventoryEntry> {
    try {
      const sorted = [...this.values].sort(comparePortableArchiveInventoryEntries);
      for (const [index, entry] of sorted.entries()) {
        yield index === 0 ? { ...entry, id: `${entry.id}-mismatch` } : entry;
      }
    } finally {
      this.returnObserved = true;
    }
  }
}

/** Test-only oracle; production uses an operation-owned SQLite journal. */
class MemoryRelationshipIndex implements PortableArchiveRelationshipIndex {
  private readonly byKind = new Map<string, Map<string, unknown>>();

  put(kind: string, key: string, value: unknown): void {
    const values = this.byKind.get(kind) ?? new Map<string, unknown>();
    if (values.has(key)) throw new Error('duplicate relationship test entry');
    values.set(key, value);
    this.byKind.set(kind, values);
  }

  get(kind: string, key: string): unknown | undefined {
    return this.byKind.get(kind)?.get(key);
  }

  replace(kind: string, key: string, value: unknown): void {
    const values = this.byKind.get(kind);
    if (values === undefined || !values.has(key)) throw new Error('missing relationship test entry');
    values.set(key, value);
  }

  *entries(kind: string): Iterable<readonly [string, unknown]> {
    yield* [...(this.byKind.get(kind)?.entries() ?? [])].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  }

  close(): void {}
}

class MemoryRestoreTarget implements PortableOwnerRestoreWritePort {
  readonly records: PortableOwnerRestoreRecord[] = [];
  constructor(readonly ownerId: PortableOwnerId) {}
  writeRecord(record: PortableOwnerRestoreRecord): void {
    this.records.push(record);
  }
}

class MemoryContentTarget implements PortableContentRestoreWritePort {
  readonly ownerId = 'source-evidence' as const;
  readonly values = new Map<string, Buffer>();
  private active: { id: string; bytes: Buffer[] } | null = null;
  beginContent(contentId: string): void {
    this.active = { id: contentId, bytes: [] };
  }
  writeContent(chunk: Uint8Array): void {
    this.active?.bytes.push(Buffer.from(chunk));
  }
  finishContent(): void {
    if (this.active === null) throw new Error('missing active content');
    this.values.set(this.active.id, Buffer.concat(this.active.bytes));
    this.active = null;
  }
}

const relationshipRoots: string[] = [];

function sqliteRelationships(): SqlitePortableArchiveRelationshipIndex {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-semantic-relations-'));
  relationshipRoots.push(root);
  const path = join(root, 'relations.sqlite');
  writeFileSync(path, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return SqlitePortableArchiveRelationshipIndex.open({
    path,
    busyTimeoutMs: 1_000,
    fail: () => {
      throw new Error('portable semantic relationship index rejected');
    },
  });
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'portable semantic fixture cleanup failed',
    relationshipRoots.map(() => () => rmSync(relationshipRoots.pop()!, { recursive: true, force: true })),
  );
});

function recordId(ownerId: string, recordType: string, tuple: unknown): string {
  const domain = Buffer.from('sapilume-owner-record-id/v1\0', 'ascii');
  const owner = Buffer.from(ownerId, 'utf8');
  const type = Buffer.from(recordType, 'utf8');
  const primary = Buffer.from(canonicalJsonScj1(tuple), 'utf8');
  const bytes = Buffer.allocUnsafe(domain.length + 4 + owner.length + 4 + type.length + 4 + primary.length);
  let offset = 0;
  domain.copy(bytes, offset);
  offset += domain.length;
  bytes.writeUInt32BE(owner.length, offset);
  offset += 4;
  owner.copy(bytes, offset);
  offset += owner.length;
  bytes.writeUInt32BE(type.length, offset);
  offset += 4;
  type.copy(bytes, offset);
  offset += type.length;
  bytes.writeUInt32BE(primary.length, offset);
  offset += 4;
  primary.copy(bytes, offset);
  return createHash('sha256').update(bytes).digest('base64url');
}

function ownerRecord(input: {
  readonly ownerId: PortableOwnerRecord['ownerId'];
  readonly ownerOrdinal: number;
  readonly recordType: string;
  readonly ordinal: number;
  readonly tuple: unknown;
  readonly body: Readonly<Record<string, unknown>>;
  readonly contentRefs?: readonly string[];
}): PortableOwnerRecord {
  const id = recordId(input.ownerId, input.recordType, input.tuple);
  const bytes = Buffer.from(
    canonicalJsonScj1({
      body: input.body,
      ordinal: input.ordinal,
      ownerId: input.ownerId,
      recordId: id,
      recordType: input.recordType,
      schema: 'OWNER_RECORD_V1',
      segmentVersion: 1,
    }),
    'utf8',
  );
  return {
    ownerId: input.ownerId,
    ownerOrdinal: input.ownerOrdinal,
    recordType: input.recordType,
    recordId: id,
    ordinal: input.ordinal,
    primaryKeyScj1: Buffer.from(canonicalJsonScj1(input.tuple), 'utf8'),
    body: input.body,
    bytes,
    contentRefs: input.contentRefs ?? [],
  };
}

function sourceRecord(): PortableOwnerRecord {
  const body = {
    createdAtMs: 1,
    lifecycleState: 'ACTIVE',
    originAlias: 'a'.repeat(43),
    sourceGeneration: 1,
    sourceId: 'source-1',
    sourceKind: 'FILE',
    userId: 'user-1',
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'SOURCE',
    ordinal: 3,
    tuple: ['source-1'],
    body,
  });
}

function sourceOrganization(): PortableOwnerRecord {
  const body = {
    displayName: 'Source 1',
    folderId: null,
    organizationRevision: 1,
    sourceId: 'source-1',
    updatedAtMs: 1,
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'ORGANIZATION',
    ordinal: 1,
    tuple: ['source-1'],
    body,
  });
}

function sourceRevision(): PortableOwnerRecord {
  const body = {
    capturedAtMs: 1,
    committedAtMs: 1,
    completeness: 'COMPLETE',
    contentId: 'content-1',
    deletionGenerationObserved: 0,
    occurredAtMs: 1,
    originAlias: 'a'.repeat(43),
    parentSourceRevisionId: null,
    revisionKind: 'FILE_IMPORTED',
    revisionSeq: 1,
    sourceId: 'source-1',
    sourceRevisionId: 'source-revision-1',
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'SOURCE_REVISION',
    ordinal: 4,
    tuple: ['source-revision-1'],
    body,
    contentRefs: ['content-1'],
  });
}

function portableOrigin(): PortableOwnerRecord {
  const body = {
    agentType: null,
    captureOrigin: null,
    fidelity: 'CANONICAL',
    originAlias: 'a'.repeat(43),
    originClass: 'FILE',
    readerVersion: null,
    sourceKind: 'FILE',
    surface: null,
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'PORTABLE_ORIGIN',
    ordinal: 2,
    tuple: ['a'.repeat(43)],
    body,
  });
}

function contentMetadata(byteLength = 7, contentId = 'content-1', digest = createHash('sha256').update('payload').digest('hex')): PortableOwnerRecord {
  const body = {
    byteLength,
    contentId,
    createdAtMs: 1,
    hasPayload: true,
    removedAtMs: null,
    sha256: digest,
  };
  return ownerRecord({
    ownerId: 'source-evidence',
    ownerOrdinal: 2,
    recordType: 'CONTENT_META',
    ordinal: 0,
    tuple: [contentId],
    body,
  });
}

function graphRecords(input: {
  readonly folders?: readonly { readonly folderId: string; readonly parentFolderId: string | null }[];
  readonly collections?: readonly string[];
  readonly collectionEdges?: readonly { readonly parentCollectionId: string; readonly childCollectionId: string }[];
}): readonly PortableOwnerRecord[] {
  const records: PortableOwnerRecord[] = [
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
  ];
  for (const [ordinal, folder] of [...(input.folders ?? [])]
    .sort((left, right) => Buffer.compare(Buffer.from(left.folderId), Buffer.from(right.folderId)))
    .entries()) {
    records.push(
      ownerRecord({
        ownerId: 'source-evidence',
        ownerOrdinal: 2,
        recordType: 'FOLDER',
        ordinal,
        tuple: [folder.folderId],
        body: {
          createdAtMs: 1,
          displayName: folder.folderId,
          folderId: folder.folderId,
          folderRevision: 1,
          parentFolderId: folder.parentFolderId,
          updatedAtMs: 1,
        },
      }),
    );
  }
  const collections = [...(input.collections ?? [])].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  let cognitionOrdinal = 0;
  for (const collectionId of collections) {
    records.push(
      ownerRecord({
        ownerId: 'cognition',
        ownerOrdinal: 3,
        recordType: 'COLLECTION',
        ordinal: cognitionOrdinal,
        tuple: [collectionId],
        body: { authorizedByUserId: 'user-1', collectionId, createdAtMs: 1, displayName: collectionId, updatedAtMs: 1 },
      }),
    );
    cognitionOrdinal += 1;
  }
  for (const edge of [...(input.collectionEdges ?? [])].sort((left, right) =>
    Buffer.compare(
      Buffer.from(`${left.parentCollectionId}\0${left.childCollectionId}`),
      Buffer.from(`${right.parentCollectionId}\0${right.childCollectionId}`),
    ),
  )) {
    records.push(
      ownerRecord({
        ownerId: 'cognition',
        ownerOrdinal: 3,
        recordType: 'COLLECTION_EDGE',
        ordinal: cognitionOrdinal,
        tuple: [edge.parentCollectionId, edge.childCollectionId],
        body: { ...edge, createdAtMs: 1 },
      }),
    );
    cognitionOrdinal += 1;
  }
  return records;
}

async function writeGraphRecords(records: readonly PortableOwnerRecord[]): Promise<void> {
  const relationships = sqliteRelationships();
  try {
    await writePortableArchive({
      platformPolicy: createPortableArchivePlatformPolicy(),
      passphrase: 'a valid portable passphrase',
      prepare: () => ({
        owners: owners(records),
        items: () => records.map((record) => ({ kind: 'OWNER_RECORD' as const, record })),
        inventory: new MemoryInventoryJournal(),
        producer: currentProducer(),
        cut: {
          operationId: 'graph-validation',
          cutCreatedAtMs: 1,
          snapshotSha256: 'a'.repeat(64),
          snapshotBytes: 1,
          pinCount: 0,
          pinDigest: createHash('sha256').digest('hex'),
          databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 32 },
          restoreEpoch: 0,
        },
        connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      }),
      relationships,
      write: async () => {},
    });
  } finally {
    relationships.close();
  }
}

function owners(records: readonly PortableOwnerRecord[]): readonly PortableArchiveOwnerSegment[] {
  return (['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const).map((ownerId, ownerOrdinal) => {
    const ownerRecords = records.filter((record) => record.ownerId === ownerId);
    const digest = createHash('sha256');
    let logicalBytes = 0;
    let contentRefCount = 0;
    for (const record of ownerRecords) {
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(record.bytes.length, 0);
      digest.update(length).update(record.bytes);
      logicalBytes += record.bytes.length;
      contentRefCount += record.contentRefs.length;
    }
    return {
      ownerId,
      ownerOrdinal,
      segmentVersion: 1,
      criticality: 'CANONICAL_CRITICAL',
      estimate: {
        recordCount: ownerRecords.length,
        contentRefCount,
        logicalBytes,
        recordsDigest: digest.digest('hex'),
        recordTypes: PORTABLE_RECORD_TYPES[ownerId],
      },
    };
  });
}

function pinDigest(contentId: string, sha256: string, byteLength: number): string {
  const tuple = Buffer.from(canonicalJsonScj1([contentId, sha256, byteLength]), 'utf8');
  const prefix = Buffer.allocUnsafe(4);
  prefix.writeUInt32BE(tuple.length, 0);
  return createHash('sha256').update(prefix).update(tuple).digest('hex');
}

function currentProducer(): { readonly platform: 'darwin' | 'win32'; readonly arch: 'x64' | 'arm64' } {
  if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    throw new Error('unsupported SAPPA01 test runtime');
  }
  return { platform: process.platform, arch: process.arch };
}

const CROSS_PLATFORM_PASSPHRASE = 'portable cross platform fixture passphrase';
const CROSS_PLATFORM_SALT = Buffer.alloc(32, 0x35);
const CROSS_PLATFORM_ARCHIVE_ID = Buffer.alloc(16, 0x46);
const CROSS_PLATFORM_FIXTURE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/fixtures/p2-portable-semantic-cross-platform.json');

interface CrossPlatformFixture {
  readonly schema: 'SAPPA01_CROSS_PLATFORM_FIXTURES_V1';
  readonly fixtures: readonly {
    readonly producer: { readonly platform: 'darwin' | 'win32'; readonly arch: 'x64' | 'arm64' };
    readonly archiveBase64: string;
    readonly archiveSha256: string;
  }[];
}

async function minimalSemanticArchive(cryptoPolicy?: PortableArchiveCryptoPolicy, databaseSchemaVersion = 32): Promise<Buffer> {
  const user = ownerRecord({
    ownerId: 'user-control',
    ownerOrdinal: 0,
    recordType: 'USER',
    ordinal: 0,
    tuple: ['fixture-user'],
    body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'fixture-user' },
  });
  const epoch = ownerRecord({
    ownerId: 'data-lifecycle',
    ownerOrdinal: 1,
    recordType: 'RESTORE_EPOCH',
    ordinal: 0,
    tuple: ['singleton'],
    body: { restoreEpoch: 7 },
  });
  const parts: Buffer[] = [];
  await writePortableArchive({
    platformPolicy: createPortableArchivePlatformPolicy(),
    cryptoPolicy,
    passphrase: CROSS_PLATFORM_PASSPHRASE,
    prepare: () => ({
      owners: owners([user, epoch]),
      items: () => [
        { kind: 'OWNER_RECORD', record: user },
        { kind: 'OWNER_RECORD', record: epoch },
      ],
      inventory: new MemoryInventoryJournal(),
      producer: currentProducer(),
      cut: {
        operationId: 'cross-platform-fixture',
        cutCreatedAtMs: 1,
        snapshotSha256: 'a'.repeat(64),
        snapshotBytes: 2,
        pinCount: 0,
        pinDigest: createHash('sha256').digest('hex'),
        databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: databaseSchemaVersion },
        restoreEpoch: 7,
      },
      connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    }),
    salt: CROSS_PLATFORM_SALT,
    archiveId: CROSS_PLATFORM_ARCHIVE_ID,
    relationships: new MemoryRelationshipIndex(),
    write: async (bytes) => {
      parts.push(Buffer.from(bytes));
    },
  });
  return Buffer.concat(parts);
}

async function encodeProducerFixture(
  archive: Buffer,
  producer: { readonly platform: 'darwin' | 'win32'; readonly arch: 'x64' | 'arm64' },
  connectorVersion = 14,
): Promise<Buffer> {
  const decoded: PortableArchiveFrame[] = [];
  await readPortableArchiveFrames({
    chunks: [archive],
    passphrase: CROSS_PLATFORM_PASSPHRASE,
    onFrame: async (frame) => {
      decoded.push({ ...frame, plaintext: Buffer.from(frame.plaintext) });
    },
  });
  const parts: Buffer[] = [];
  const rolling = createHash('sha256');
  let preEofBytes = 0;
  let preEofFrameCount = 0;
  let rootBytes: Buffer | null = null;
  await writePortableArchiveFrames({
    passphrase: CROSS_PLATFORM_PASSPHRASE,
    salt: CROSS_PLATFORM_SALT,
    archiveId: CROSS_PLATFORM_ARCHIVE_ID,
    write: async (bytes) => {
      parts.push(Buffer.from(bytes));
    },
    afterFrame: async (frame) => {
      if (frame.frame.kind === 'EOF') return;
      rolling.update(frame.header).update(frame.ciphertext).update(frame.tag);
      preEofBytes += frame.header.length + frame.ciphertext.length + frame.tag.length;
      preEofFrameCount += 1;
    },
    frames: async function* () {
      for (const frame of decoded) {
        if (frame.kind === 'ROOT_INDEX') {
          const root = JSON.parse(Buffer.from(frame.plaintext).toString('utf8')) as Record<string, unknown>;
          const compatibility = root.compatibility as Record<string, unknown>;
          rootBytes = Buffer.from(canonicalJsonScj1({ ...root, compatibility: { ...compatibility, connectorVersion }, producer }), 'utf8');
          yield { ...frame, plaintext: rootBytes };
          continue;
        }
        if (frame.kind === 'EOF') {
          if (rootBytes === null) throw new Error('cross-platform fixture root is missing');
          const eof = JSON.parse(Buffer.from(frame.plaintext).toString('utf8')) as Record<string, unknown>;
          yield {
            ...frame,
            plaintext: Buffer.from(
              canonicalJsonScj1({
                ...eof,
                preEofBytes,
                preEofFrameCount,
                preEofRollingDigest: rolling.digest('hex'),
                rootIndexDigest: createHash('sha256').update(rootBytes).digest('hex'),
              }),
              'utf8',
            ),
          };
          continue;
        }
        yield frame;
      }
    },
  });
  return Buffer.concat(parts);
}

const CROSS_PLATFORM_SEMANTIC_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 7 * 5_000 } : {};

describe('SAPPA01 semantic writer', () => {
  it.each([14, 15, AGENT_CONNECTOR_CONTRACT_VERSION])('reads archived Connector %i metadata without enabling old runtime wire', async (connectorVersion) => {
    const current = await minimalSemanticArchive(undefined, 31);
    const roots: unknown[] = [];
    await readPortableArchiveFrames({
      chunks: [current],
      passphrase: CROSS_PLATFORM_PASSPHRASE,
      onFrame: async (frame) => {
        if (frame.kind === 'ROOT_INDEX') roots.push(JSON.parse(Buffer.from(frame.plaintext).toString('utf8')));
      },
    });
    expect(roots).toHaveLength(1);
    expect(roots[0]).toMatchObject({ compatibility: { connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION } });
    const archive = connectorVersion === AGENT_CONNECTOR_CONTRACT_VERSION ? current : await encodeProducerFixture(current, currentProducer(), connectorVersion);
    await expect(
      readPortableArchive({
        chunks: [archive],
        passphrase: CROSS_PLATFORM_PASSPHRASE,
        inventory: new MemoryInventoryJournal(),
        relationships: new MemoryRelationshipIndex(),
      }),
    ).resolves.toMatchObject({ databaseSchemaVersion: 31 });
  });

  it('rejects every multi-node folder and collection cycle before archive publication', async () => {
    const cases = [
      graphRecords({
        folders: [
          { folderId: 'folder-a', parentFolderId: 'folder-b' },
          { folderId: 'folder-b', parentFolderId: 'folder-a' },
        ],
      }),
      graphRecords({
        folders: [
          { folderId: 'folder-a', parentFolderId: 'folder-b' },
          { folderId: 'folder-b', parentFolderId: 'folder-c' },
          { folderId: 'folder-c', parentFolderId: 'folder-a' },
        ],
      }),
      graphRecords({
        collections: ['collection-a', 'collection-b'],
        collectionEdges: [
          { parentCollectionId: 'collection-a', childCollectionId: 'collection-b' },
          { parentCollectionId: 'collection-b', childCollectionId: 'collection-a' },
        ],
      }),
    ];
    for (const records of cases) {
      await expect(writeGraphRecords(records)).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
    }
  });

  it('accepts deep acyclic folder and collection chains with bounded iterative traversal', async () => {
    const depth = 512;
    const folders = Array.from({ length: depth }, (_, index) => ({
      folderId: `folder-${String(index).padStart(4, '0')}`,
      parentFolderId: index === 0 ? null : `folder-${String(index - 1).padStart(4, '0')}`,
    }));
    const collections = Array.from({ length: depth }, (_, index) => `collection-${String(index).padStart(4, '0')}`);
    const collectionEdges = collections.slice(1).map((childCollectionId, index) => ({
      parentCollectionId: collections[index]!,
      childCollectionId,
    }));

    await expect(writeGraphRecords(graphRecords({ folders, collections, collectionEdges }))).resolves.toBeUndefined();
  });

  it(
    'matches fixed macOS and Windows semantic bytes and restores both through the production reader',
    CROSS_PLATFORM_SEMANTIC_MULTIPHASE_TEST_OPTIONS,
    async () => {
      const fixed = JSON.parse(readFileSync(CROSS_PLATFORM_FIXTURE_PATH, 'utf8')) as CrossPlatformFixture;
      expect(fixed.schema).toBe('SAPPA01_CROSS_PLATFORM_FIXTURES_V1');
      expect(fixed.fixtures.map(({ producer }) => producer)).toEqual([
        { platform: 'darwin', arch: 'arm64' },
        { platform: 'win32', arch: 'x64' },
      ]);
      const source = await minimalSemanticArchive(undefined, 31);
      for (const fixture of fixed.fixtures) {
        const generated = await encodeProducerFixture(source, fixture.producer);
        expect(generated.toString('base64')).toBe(fixture.archiveBase64);
        expect(createHash('sha256').update(generated).digest('hex')).toBe(fixture.archiveSha256);

        const targets = (['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const).map((ownerId) => new MemoryRestoreTarget(ownerId));
        const receipt = await readPortableArchive({
          chunks: [Buffer.from(fixture.archiveBase64, 'base64')],
          passphrase: CROSS_PLATFORM_PASSPHRASE,
          inventory: new MemoryInventoryJournal(),
          relationships: new MemoryRelationshipIndex(),
          restore: { codecs: createPortableOwnerCodecs(), targets, contentTarget: new MemoryContentTarget() },
        });
        expect(receipt.producer).toEqual(fixture.producer);
        expect(receipt).toMatchObject({ databaseSchemaVersion: 31, restoreEpoch: 7, ownerRecordCount: 2 });
        expect(targets.flatMap((target) => target.records.map(({ ownerId, recordType }) => `${ownerId}/${recordType}`))).toEqual([
          'user-control/USER',
          'data-lifecycle/RESTORE_EPOCH',
        ]);
      }
      expect(fixed.fixtures[0]!.archiveSha256).not.toBe(fixed.fixtures[1]!.archiveSha256);
    },
  );

  it('returns the inventory iterator when semantic inventory comparison fails', async () => {
    const archive = await minimalSemanticArchive();
    const inventory = new ReturningMismatchInventoryJournal();
    const relationships = new MemoryRelationshipIndex();
    try {
      await expect(
        readPortableArchive({
          chunks: [archive],
          passphrase: CROSS_PLATFORM_PASSPHRASE,
          inventory,
          relationships,
        }),
      ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
      expect(inventory.returnObserved).toBe(true);
    } finally {
      relationships.close();
    }
  });

  it('keeps exact archive bytes when Windows protects derived keys as KeyObjects', async () => {
    const baseline = await minimalSemanticArchive();
    const windows = await minimalSemanticArchive(windowsPortableArchiveCryptoPolicy);
    expect(windows).toEqual(baseline);
    expect(createHash('sha256').update(windows).digest('hex')).toBe(createHash('sha256').update(baseline).digest('hex'));
  });

  it('zeroes the transient Windows derived-key buffer after KeyObject adoption', () => {
    const derived = Buffer.alloc(32, 0x5a);
    const protectedKey = windowsPortableArchiveCryptoPolicy.protectDerivedKey(derived);
    expect(derived).toEqual(Buffer.alloc(32));
    expect(Buffer.isBuffer(protectedKey)).toBe(false);
    expect(protectedKey).toMatchObject({ type: 'secret' });
    windowsPortableArchiveCryptoPolicy.disposeKey(protectedKey);
  });

  it.each([baselinePortableArchiveCryptoPolicy, windowsPortableArchiveCryptoPolicy])(
    'reuses a native borrowed alias key without modifying caller bytes',
    (policy) => {
      const borrowed = Buffer.alloc(32, 0x5a);
      const expected = createHmac('sha256', borrowed).update('portable-origin').digest('hex');
      const protectedKey = policy.protectBorrowedKey(borrowed);
      expect(Buffer.isBuffer(protectedKey)).toBe(false);
      expect(protectedKey).toMatchObject({ type: 'secret' });
      expect(borrowed).toEqual(Buffer.alloc(32, 0x5a));
      borrowed.fill(0);
      for (let index = 0; index < 3; index += 1) {
        expect(createHmac('sha256', protectedKey).update('portable-origin').digest('hex')).toBe(expected);
      }
    },
  );

  it('continues to zero owned baseline derived-key buffers on disposal', () => {
    const derived = Buffer.alloc(32, 0x5a);
    const protectedKey = baselinePortableArchiveCryptoPolicy.protectDerivedKey(derived);
    expect(protectedKey).toBe(derived);
    baselinePortableArchiveCryptoPolicy.disposeKey(protectedKey);
    expect(derived).toEqual(Buffer.alloc(32));
  });

  it('derives destination admission from the frozen format limits without accepting an impossible bound', () => {
    expect(portableArchiveWorstCaseBytes({ logicalItems: 0, logicalBytes: 0 })).toBeGreaterThan(0);
    expect(portableArchiveWorstCaseBytes({ logicalItems: 500_000, logicalBytes: 8 * 1024 * 1024 * 1024 })).toBeLessThanOrEqual(128 * 1024 * 1024 * 1024);
    expect(() => portableArchiveWorstCaseBytes({ logicalItems: 500_001, logicalBytes: 0 })).toThrow();
    expect(() => portableArchiveWorstCaseBytes({ logicalItems: 1, logicalBytes: 128 * 1024 * 1024 * 1024 })).toThrow();
  });

  it('counts every inner fragment prefix in worst-case and exact preflight byte budgets', async () => {
    const contentId = 'c'.repeat(512);
    const contentCapacity = FRAME_MAX_BYTES - 62 - Buffer.byteLength(contentId, 'utf8');
    const payload = Buffer.alloc(contentCapacity * 2 + 17, 0x61);
    const payloadDigest = createHash('sha256').update(payload).digest('hex');
    const user = ownerRecord({
      ownerId: 'user-control',
      ownerOrdinal: 0,
      recordType: 'USER',
      ordinal: 0,
      tuple: ['fixture-user'],
      body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'fixture-user' },
    });
    const epoch = ownerRecord({
      ownerId: 'data-lifecycle',
      ownerOrdinal: 1,
      recordType: 'RESTORE_EPOCH',
      ordinal: 0,
      tuple: ['singleton'],
      body: { restoreEpoch: 7 },
    });
    const content = contentMetadata(payload.length, contentId, payloadDigest);
    const ownerRecords = [user, epoch, content];
    const ownerSegments = owners(ownerRecords);
    const ownerFrames = ownerRecords.map((record) => {
      const logicalIdBytes = Buffer.byteLength(ownerRecordLogicalId(record), 'utf8');
      return {
        count: Math.max(1, Math.ceil(record.bytes.length / (FRAME_MAX_BYTES - 62 - logicalIdBytes))),
        logicalIdBytes,
      };
    });
    const contentFrames = Math.ceil(payload.length / contentCapacity);
    const payloadPrefixBytes =
      ownerFrames.reduce((total, frame) => total + portableArchiveFragmentPrefixBytes(frame.count, frame.logicalIdBytes), 0) +
      portableArchiveFragmentPrefixBytes(contentFrames, Buffer.byteLength(contentId, 'utf8'));
    const logicalItems = ownerRecords.length + 1;
    const inventoryBytes = Math.min(MAX_INVENTORY_BYTES, logicalItems * PORTABLE_INVENTORY_ENTRY_MAX_BYTES + MAX_INVENTORY_CHUNKS * 64);
    const frameCount = ownerSegments.length + ownerFrames.reduce((total, frame) => total + frame.count, 0) + contentFrames + MAX_INVENTORY_CHUNKS + 2;
    const metadataBytes = ownerSegments.reduce(
      (total, segment) =>
        total +
        Buffer.byteLength(
          canonicalJsonScj1({
            contentRefCount: segment.estimate.contentRefCount,
            criticality: segment.criticality,
            logicalBytes: segment.estimate.logicalBytes,
            ownerId: segment.ownerId,
            ownerOrdinal: segment.ownerOrdinal,
            recordCount: segment.estimate.recordCount,
            recordsDigest: segment.estimate.recordsDigest,
            recordTypes: segment.estimate.recordTypes,
            schema: 'OWNER_METADATA_V1',
            segmentVersion: segment.segmentVersion,
          }),
          'utf8',
        ),
      0,
    );
    const logicalBytes = ownerRecords.reduce((total, record) => total + record.bytes.length, payload.length);
    const oldPreflightBytes = 12 + 16 * 1024 + metadataBytes + logicalBytes + inventoryBytes + 2 * FRAME_MAX_BYTES + frameCount * 56;
    const exactPreflightBytes = oldPreflightBytes + payloadPrefixBytes;
    expect(payloadPrefixBytes).toBe(contentFrames * (62 + 512) + ownerFrames.reduce((total, frame) => total + frame.count * (62 + frame.logicalIdBytes), 0));

    const chunks = Array.from({ length: Math.ceil(payload.length / FRAME_MAX_BYTES) }, (_, index) =>
      payload.subarray(index * FRAME_MAX_BYTES, Math.min(payload.length, (index + 1) * FRAME_MAX_BYTES)),
    );
    const plan = (): PortableArchiveWritePlan => ({
      owners: ownerSegments,
      items: () => [
        ...ownerRecords.map((record) => ({ kind: 'OWNER_RECORD' as const, record })),
        { kind: 'CONTENT' as const, contentId, byteLength: payload.length, sha256: payloadDigest, chunks },
      ],
      inventory: new MemoryInventoryJournal(),
      producer: currentProducer(),
      cut: {
        operationId: 'fragment-prefix-budget',
        cutCreatedAtMs: 1,
        snapshotSha256: 'a'.repeat(64),
        snapshotBytes: 1,
        pinCount: 1,
        pinDigest: pinDigest(contentId, payloadDigest, payload.length),
        databaseSchema: { family: 'SAPILUME_GLOBAL_V1' as const, version: 32 },
        restoreEpoch: 7,
      },
      connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    });

    const rejectedWrites: Buffer[] = [];
    await expect(
      writePortableArchive({
        platformPolicy: createPortableArchivePlatformPolicy(),
        passphrase: 'a valid portable passphrase',
        prepare: plan,
        relationships: new MemoryRelationshipIndex(),
        maximumBytes: oldPreflightBytes,
        write: async (bytes) => {
          rejectedWrites.push(Buffer.from(bytes));
        },
      }),
    ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
    expect(exactPreflightBytes).toBeGreaterThan(oldPreflightBytes);
    expect(rejectedWrites).toHaveLength(0);

    const archiveParts: Buffer[] = [];
    await writePortableArchive({
      platformPolicy: createPortableArchivePlatformPolicy(),
      passphrase: 'a valid portable passphrase',
      prepare: plan,
      relationships: new MemoryRelationshipIndex(),
      write: async (bytes) => {
        archiveParts.push(Buffer.from(bytes));
      },
    });
    const actualBytes = Buffer.concat(archiveParts).length;
    expect(exactPreflightBytes).toBeGreaterThanOrEqual(actualBytes);
    expect(portableArchiveWorstCaseBytes({ logicalItems, logicalBytes })).toBeGreaterThanOrEqual(actualBytes);
  });

  it('writes exact metadata, binary logical fragments, inventory, root and authenticated EOF', async () => {
    const user = ownerRecord({
      ownerId: 'user-control',
      ownerOrdinal: 0,
      recordType: 'USER',
      ordinal: 0,
      tuple: ['user-1'],
      body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'user-1' },
    });
    const epoch = ownerRecord({
      ownerId: 'data-lifecycle',
      ownerOrdinal: 1,
      recordType: 'RESTORE_EPOCH',
      ordinal: 0,
      tuple: ['singleton'],
      body: { restoreEpoch: 0 },
    });
    const source = sourceRecord();
    const organization = sourceOrganization();
    const revision = sourceRevision();
    const origin = portableOrigin();
    const content = contentMetadata();
    const archiveParts: Buffer[] = [];
    const inventory = new MemoryInventoryJournal();
    const writeRelationships = sqliteRelationships();
    const receipt = await writePortableArchive({
      platformPolicy: createPortableArchivePlatformPolicy(),
      passphrase: 'a valid portable passphrase',
      prepare: () => ({
        owners: owners([user, epoch, content, organization, origin, source, revision]),
        items: () =>
          [
            { kind: 'OWNER_RECORD', record: user },
            { kind: 'OWNER_RECORD', record: epoch },
            { kind: 'OWNER_RECORD', record: content },
            { kind: 'OWNER_RECORD', record: organization },
            { kind: 'OWNER_RECORD', record: origin },
            { kind: 'OWNER_RECORD', record: source },
            { kind: 'OWNER_RECORD', record: revision },
            {
              kind: 'CONTENT',
              contentId: 'content-1',
              byteLength: 7,
              sha256: createHash('sha256').update('payload').digest('hex'),
              chunks: [Buffer.from('pay'), Buffer.from('load')],
            },
          ] satisfies readonly PortableArchiveLogicalItem[],
        inventory,
        producer: currentProducer(),
        cut: {
          operationId: 'operation-1',
          cutCreatedAtMs: 1,
          snapshotSha256: 'a'.repeat(64),
          snapshotBytes: 2,
          pinCount: 1,
          pinDigest: pinDigest('content-1', createHash('sha256').update('payload').digest('hex'), 7),
          databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 },
          restoreEpoch: 0,
        },
        connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      }),
      salt: Buffer.alloc(32, 0x11),
      archiveId: Buffer.alloc(16, 0x22),
      relationships: writeRelationships,
      write: async (bytes) => {
        archiveParts.push(Buffer.from(bytes));
      },
    }).catch((error: unknown) => {
      if (process.platform === 'win32') {
        productionResourceCleanupPolicy.rethrow(error, 'portable archive write and relationship cleanup failed', [() => writeRelationships.close()]);
      }
      throw error;
    });
    writeRelationships.close();
    const readRelationships = sqliteRelationships();
    const restoreTargets = (['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const).map((ownerId) => new MemoryRestoreTarget(ownerId));
    const contentTarget = new MemoryContentTarget();
    try {
      await readPortableArchive({
        chunks: [Buffer.concat(archiveParts)],
        passphrase: 'a valid portable passphrase',
        inventory: new MemoryInventoryJournal(),
        relationships: readRelationships,
        restore: { codecs: createPortableOwnerCodecs(), targets: restoreTargets, contentTarget },
      });
    } finally {
      readRelationships.close();
    }
    expect(receipt.publicHeader.archiveId).toBe(Buffer.alloc(16, 0x22).toString('base64url'));
    expect(restoreTargets.flatMap((target) => target.records.map((record) => `${record.ownerId}/${record.recordType}`))).toEqual([
      'user-control/USER',
      'data-lifecycle/RESTORE_EPOCH',
      'source-evidence/CONTENT_META',
      'source-evidence/ORGANIZATION',
      'source-evidence/PORTABLE_ORIGIN',
      'source-evidence/SOURCE',
      'source-evidence/SOURCE_REVISION',
    ]);
    expect(contentTarget.values.get('content-1')?.toString('utf8')).toBe('payload');
  });

  it('rejects a content stream that is not exactly represented by CONTENT_META', async () => {
    const source = sourceRecord();
    await expect(
      writePortableArchive({
        platformPolicy: createPortableArchivePlatformPolicy(),
        passphrase: 'a valid portable passphrase',
        prepare: () => ({
          owners: owners([source]),
          items: () => [
            {
              kind: 'OWNER_RECORD',
              record: source,
            },
            {
              kind: 'CONTENT',
              contentId: 'content-1',
              byteLength: 7,
              sha256: createHash('sha256').update('payload').digest('hex'),
              chunks: [Buffer.from('payload')],
            },
          ],
          inventory: new MemoryInventoryJournal(),
          producer: currentProducer(),
          cut: {
            operationId: 'operation-1',
            cutCreatedAtMs: 1,
            snapshotSha256: 'a'.repeat(64),
            snapshotBytes: 2,
            pinCount: 1,
            pinDigest: 'b'.repeat(64),
            databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 },
            restoreEpoch: 0,
          },
          connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
        }),
        relationships: new MemoryRelationshipIndex(),
        write: async () => {},
      }),
    ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
  });

  it('rejects an over-budget declared stream before writing a public archive prefix', async () => {
    const bytes = 128 * 1024 * 1024 * 1024;
    const content = contentMetadata(bytes);
    const writes: Buffer[] = [];
    await expect(
      writePortableArchive({
        platformPolicy: createPortableArchivePlatformPolicy(),
        passphrase: 'a valid portable passphrase',
        prepare: () => ({
          owners: owners([content]),
          items: () => [
            {
              kind: 'OWNER_RECORD',
              record: content,
            },
            {
              kind: 'CONTENT',
              contentId: 'content-1',
              byteLength: bytes,
              sha256: createHash('sha256').update('payload').digest('hex'),
              chunks: [],
            },
          ],
          inventory: new MemoryInventoryJournal(),
          producer: currentProducer(),
          cut: {
            operationId: 'operation-1',
            cutCreatedAtMs: 1,
            snapshotSha256: 'a'.repeat(64),
            snapshotBytes: 2,
            pinCount: 1,
            pinDigest: pinDigest('content-1', createHash('sha256').update('payload').digest('hex'), bytes),
            databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 },
            restoreEpoch: 0,
          },
          connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
        }),
        relationships: new MemoryRelationshipIndex(),
        write: async (value) => {
          writes.push(Buffer.from(value));
        },
      }),
    ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
    expect(writes).toEqual([]);
  });

  it('accepts a newly admitted Source before optional organization and revision records arrive', async () => {
    const user = ownerRecord({
      ownerId: 'user-control',
      ownerOrdinal: 0,
      recordType: 'USER',
      ordinal: 0,
      tuple: ['user-1'],
      body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'user-1' },
    });
    const epoch = ownerRecord({
      ownerId: 'data-lifecycle',
      ownerOrdinal: 1,
      recordType: 'RESTORE_EPOCH',
      ordinal: 0,
      tuple: ['singleton'],
      body: { restoreEpoch: 0 },
    });
    const origin = ownerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'PORTABLE_ORIGIN',
      ordinal: 0,
      tuple: ['a'.repeat(43)],
      body: portableOrigin().body,
    });
    const source = ownerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'SOURCE',
      ordinal: 1,
      tuple: ['source-1'],
      body: sourceRecord().body,
    });
    const records = [user, epoch, origin, source];
    const writes: Buffer[] = [];
    await expect(
      writePortableArchive({
        platformPolicy: createPortableArchivePlatformPolicy(),
        passphrase: 'a valid portable passphrase',
        prepare: () => ({
          owners: owners(records),
          items: () => records.map((record) => ({ kind: 'OWNER_RECORD' as const, record })),
          inventory: new MemoryInventoryJournal(),
          producer: currentProducer(),
          cut: {
            operationId: 'operation-1',
            cutCreatedAtMs: 1,
            snapshotSha256: 'a'.repeat(64),
            snapshotBytes: 2,
            pinCount: 0,
            pinDigest: createHash('sha256').digest('hex'),
            databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 32 },
            restoreEpoch: 0,
          },
          connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
        }),
        relationships: new MemoryRelationshipIndex(),
        write: async (value) => {
          writes.push(Buffer.from(value));
        },
      }),
    ).resolves.toMatchObject({ bytesWritten: expect.any(Number) });
    expect(writes.length).toBeGreaterThan(0);
  });

  it('rejects a non-contiguous source revision before writing a public prefix', async () => {
    const user = ownerRecord({
      ownerId: 'user-control',
      ownerOrdinal: 0,
      recordType: 'USER',
      ordinal: 0,
      tuple: ['user-1'],
      body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'user-1' },
    });
    const epoch = ownerRecord({
      ownerId: 'data-lifecycle',
      ownerOrdinal: 1,
      recordType: 'RESTORE_EPOCH',
      ordinal: 0,
      tuple: ['singleton'],
      body: { restoreEpoch: 0 },
    });
    const content = contentMetadata();
    const origin = portableOrigin();
    const source = sourceRecord();
    const invalidRevision = ownerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'SOURCE_REVISION',
      ordinal: 4,
      tuple: ['source-revision-2'],
      body: {
        ...sourceRevision().body,
        parentSourceRevisionId: null,
        revisionSeq: 2,
        sourceRevisionId: 'source-revision-2',
      },
      contentRefs: ['content-1'],
    });
    const records = [user, epoch, content, sourceOrganization(), origin, source, invalidRevision];
    const writes: Buffer[] = [];
    const relationships = sqliteRelationships();
    try {
      await expect(
        writePortableArchive({
          platformPolicy: createPortableArchivePlatformPolicy(),
          passphrase: 'a valid portable passphrase',
          prepare: () => ({
            owners: owners(records),
            items: () => [
              ...records.map((record) => ({ kind: 'OWNER_RECORD' as const, record })),
              {
                kind: 'CONTENT' as const,
                contentId: 'content-1',
                byteLength: 7,
                sha256: createHash('sha256').update('payload').digest('hex'),
                chunks: [Buffer.from('payload')],
              },
            ],
            inventory: new MemoryInventoryJournal(),
            producer: currentProducer(),
            cut: {
              operationId: 'operation-1',
              cutCreatedAtMs: 1,
              snapshotSha256: 'a'.repeat(64),
              snapshotBytes: 2,
              pinCount: 1,
              pinDigest: pinDigest('content-1', createHash('sha256').update('payload').digest('hex'), 7),
              databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 },
              restoreEpoch: 0,
            },
            connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
          }),
          relationships,
          write: async (value) => {
            writes.push(Buffer.from(value));
          },
        }),
      ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
    } finally {
      relationships.close();
    }
    expect(writes).toEqual([]);
  });
});
