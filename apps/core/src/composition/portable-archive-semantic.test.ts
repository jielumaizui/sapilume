import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SqlitePortableArchiveRelationshipIndex } from '../adapters/sqlite/portable-archive-relationship-index.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import {
  comparePortableArchiveInventoryEntries,
  type PortableArchiveInventoryEntry,
  type PortableArchiveInventoryJournal,
  type PortableArchiveLogicalItem,
  type PortableArchiveOwnerSegment,
  type PortableArchiveRelationshipIndex,
} from './portable-archive-semantic.js';
import { portableArchiveWorstCaseBytes, writePortableArchive } from './portable-archive-writer.js';
import { readPortableArchive } from './portable-archive-reader.js';
import { PORTABLE_RECORD_TYPES, type PortableOwnerRecord } from './portable-owner-records.js';

class MemoryInventoryJournal implements PortableArchiveInventoryJournal {
  private readonly values: PortableArchiveInventoryEntry[] = [];

  async append(entry: PortableArchiveInventoryEntry): Promise<void> {
    this.values.push({ ...entry });
  }

  async *entries(): AsyncIterable<PortableArchiveInventoryEntry> {
    yield* [...this.values].sort(comparePortableArchiveInventoryEntries);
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

const relationshipRoots: string[] = [];

function sqliteRelationships(): SqlitePortableArchiveRelationshipIndex {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-semantic-relations-'));
  relationshipRoots.push(root);
  const path = join(root, 'relations.sqlite');
  writeFileSync(path, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return SqlitePortableArchiveRelationshipIndex.open({
    path,
    busyTimeoutMs: 1_000,
    fail: () => { throw new Error('portable semantic relationship index rejected'); },
  });
}

afterEach(() => {
  while (relationshipRoots.length > 0) rmSync(relationshipRoots.pop()!, { recursive: true, force: true });
});

function recordId(ownerId: string, recordType: string, tuple: unknown): string {
  const domain = Buffer.from('sapilume-owner-record-id/v1\0', 'ascii');
  const owner = Buffer.from(ownerId, 'utf8');
  const type = Buffer.from(recordType, 'utf8');
  const primary = Buffer.from(canonicalJsonScj1(tuple), 'utf8');
  const bytes = Buffer.allocUnsafe(domain.length + 4 + owner.length + 4 + type.length + 4 + primary.length);
  let offset = 0;
  domain.copy(bytes, offset); offset += domain.length;
  bytes.writeUInt32BE(owner.length, offset); offset += 4;
  owner.copy(bytes, offset); offset += owner.length;
  bytes.writeUInt32BE(type.length, offset); offset += 4;
  type.copy(bytes, offset); offset += type.length;
  bytes.writeUInt32BE(primary.length, offset); offset += 4;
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
  const bytes = Buffer.from(canonicalJsonScj1({
    body: input.body,
    ordinal: input.ordinal,
    ownerId: input.ownerId,
    recordId: id,
    recordType: input.recordType,
    schema: 'OWNER_RECORD_V1',
    segmentVersion: 1,
  }), 'utf8');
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
  return ownerRecord({ ownerId: 'source-evidence', ownerOrdinal: 2, recordType: 'SOURCE', ordinal: 2, tuple: ['source-1'], body });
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
  return ownerRecord({ ownerId: 'source-evidence', ownerOrdinal: 2, recordType: 'PORTABLE_ORIGIN', ordinal: 1, tuple: ['a'.repeat(43)], body });
}

function contentMetadata(byteLength = 7): PortableOwnerRecord {
  const body = {
    byteLength,
    contentId: 'content-1',
    createdAtMs: 1,
    hasPayload: true,
    removedAtMs: null,
    sha256: createHash('sha256').update('payload').digest('hex'),
  };
  return ownerRecord({ ownerId: 'source-evidence', ownerOrdinal: 2, recordType: 'CONTENT_META', ordinal: 0, tuple: ['content-1'], body });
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
      estimate: { recordCount: ownerRecords.length, contentRefCount, logicalBytes, recordsDigest: digest.digest('hex'), recordTypes: PORTABLE_RECORD_TYPES[ownerId] },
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

describe('SAPPA01 semantic writer', () => {
  it('derives destination admission from the frozen format limits without accepting an impossible bound', () => {
    expect(portableArchiveWorstCaseBytes({ logicalItems: 0, logicalBytes: 0 })).toBeGreaterThan(0);
    expect(portableArchiveWorstCaseBytes({ logicalItems: 500_000, logicalBytes: 8 * 1024 * 1024 * 1024 }))
      .toBeLessThanOrEqual(128 * 1024 * 1024 * 1024);
    expect(() => portableArchiveWorstCaseBytes({ logicalItems: 500_001, logicalBytes: 0 })).toThrow();
    expect(() => portableArchiveWorstCaseBytes({ logicalItems: 1, logicalBytes: 128 * 1024 * 1024 * 1024 })).toThrow();
  });

  it('writes exact metadata, binary logical fragments, inventory, root and authenticated EOF', async () => {
    const user = ownerRecord({
      ownerId: 'user-control', ownerOrdinal: 0, recordType: 'USER', ordinal: 0, tuple: ['user-1'],
      body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'user-1' },
    });
    const epoch = ownerRecord({
      ownerId: 'data-lifecycle', ownerOrdinal: 1, recordType: 'RESTORE_EPOCH', ordinal: 0, tuple: ['singleton'], body: { restoreEpoch: 0 },
    });
    const source = sourceRecord();
    const origin = portableOrigin();
    const content = contentMetadata();
    const archiveParts: Buffer[] = [];
    const inventory = new MemoryInventoryJournal();
    const writeRelationships = sqliteRelationships();
    const receipt = await writePortableArchive({
      passphrase: 'a valid portable passphrase',
      prepare: () => ({
        owners: owners([user, epoch, content, origin, source]),
        items: () => [
          { kind: 'OWNER_RECORD', record: user },
          { kind: 'OWNER_RECORD', record: epoch },
          { kind: 'OWNER_RECORD', record: content },
          { kind: 'OWNER_RECORD', record: origin },
          { kind: 'OWNER_RECORD', record: source },
          { kind: 'CONTENT', contentId: 'content-1', byteLength: 7, sha256: createHash('sha256').update('payload').digest('hex'), chunks: [Buffer.from('pay'), Buffer.from('load')] },
        ] satisfies readonly PortableArchiveLogicalItem[],
        inventory,
        producer: currentProducer(),
        cut: {
          operationId: 'operation-1', cutCreatedAtMs: 1, snapshotSha256: 'a'.repeat(64), snapshotBytes: 2,
          pinCount: 1, pinDigest: pinDigest('content-1', createHash('sha256').update('payload').digest('hex'), 7), databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 }, restoreEpoch: 0,
        },
        connectorVersion: 14,
      }),
      salt: Buffer.alloc(32, 0x11),
      archiveId: Buffer.alloc(16, 0x22),
      relationships: writeRelationships,
      write: async (bytes) => { archiveParts.push(Buffer.from(bytes)); },
    });
    writeRelationships.close();
    const readRelationships = sqliteRelationships();
    try {
      await readPortableArchive({
        chunks: [Buffer.concat(archiveParts)],
        passphrase: 'a valid portable passphrase',
        inventory: new MemoryInventoryJournal(),
        relationships: readRelationships,
      });
    } finally {
      readRelationships.close();
    }
    expect(receipt.publicHeader.archiveId).toBe(Buffer.alloc(16, 0x22).toString('base64url'));
  });

  it('rejects a content stream that is not exactly represented by CONTENT_META', async () => {
    const source = sourceRecord();
    await expect(writePortableArchive({
      passphrase: 'a valid portable passphrase',
      prepare: () => ({
        owners: owners([source]),
        items: () => [{
          kind: 'OWNER_RECORD', record: source,
        }, {
          kind: 'CONTENT', contentId: 'content-1', byteLength: 7,
          sha256: createHash('sha256').update('payload').digest('hex'), chunks: [Buffer.from('payload')],
        }],
        inventory: new MemoryInventoryJournal(),
        producer: currentProducer(),
        cut: {
          operationId: 'operation-1', cutCreatedAtMs: 1, snapshotSha256: 'a'.repeat(64), snapshotBytes: 2,
          pinCount: 1, pinDigest: 'b'.repeat(64), databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 }, restoreEpoch: 0,
        },
        connectorVersion: 14,
      }),
      relationships: new MemoryRelationshipIndex(),
      write: async () => {},
    })).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
  });

  it('rejects an over-budget declared stream before writing a public archive prefix', async () => {
    const bytes = 128 * 1024 * 1024 * 1024;
    const content = contentMetadata(bytes);
    const writes: Buffer[] = [];
    await expect(writePortableArchive({
      passphrase: 'a valid portable passphrase',
      prepare: () => ({
        owners: owners([content]),
        items: () => [{
          kind: 'OWNER_RECORD', record: content,
        }, {
          kind: 'CONTENT', contentId: 'content-1', byteLength: bytes,
          sha256: createHash('sha256').update('payload').digest('hex'), chunks: [],
        }],
        inventory: new MemoryInventoryJournal(),
        producer: currentProducer(),
        cut: {
          operationId: 'operation-1', cutCreatedAtMs: 1, snapshotSha256: 'a'.repeat(64), snapshotBytes: 2,
          pinCount: 1, pinDigest: pinDigest('content-1', createHash('sha256').update('payload').digest('hex'), bytes), databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 }, restoreEpoch: 0,
        },
        connectorVersion: 14,
      }),
      relationships: new MemoryRelationshipIndex(),
      write: async (value) => { writes.push(Buffer.from(value)); },
    })).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
    expect(writes).toEqual([]);
  });
});
