import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { createHash } from 'node:crypto';
import { createPortableArchivePlatformPolicy } from '../composition/portable-archive-platform-policy.js';
import {
  comparePortableArchiveInventoryEntries,
  type PortableArchiveInventoryEntry,
  type PortableArchiveInventoryJournal,
  type PortableArchiveLogicalItem,
  type PortableArchiveOwnerSegment,
  type PortableArchiveRelationshipIndex,
} from '../composition/portable-archive-semantic.js';
import { writePortableArchive } from '../composition/portable-archive-writer.js';
import { PORTABLE_RECORD_TYPES, type PortableOwnerRecord } from '../composition/portable-owner-records.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';

export class MemoryPortableInventoryJournal implements PortableArchiveInventoryJournal {
  private readonly values: PortableArchiveInventoryEntry[] = [];
  async append(entry: PortableArchiveInventoryEntry): Promise<void> {
    this.values.push({ ...entry });
  }
  async *entries(): AsyncIterable<PortableArchiveInventoryEntry> {
    yield* [...this.values].sort(comparePortableArchiveInventoryEntries);
  }
}

export class MemoryPortableRelationshipIndex implements PortableArchiveRelationshipIndex {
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

export function portableOwnerRecord(input: {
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

export function portableOwnerSegments(records: readonly PortableOwnerRecord[]): readonly PortableArchiveOwnerSegment[] {
  return (['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const).map((ownerId, ownerOrdinal) => {
    const ownerRecords = records.filter((record) => record.ownerId === ownerId);
    const digest = createHash('sha256');
    let logicalBytes = 0;
    let contentRefCount = 0;
    for (const record of ownerRecords) {
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(record.bytes.length, 0);
      digest.update(length).update(record.bytes);
      length.fill(0);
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

export function portablePinDigest(contentId: string, sha256: string, byteLength: number): string {
  const tuple = Buffer.from(canonicalJsonScj1([contentId, sha256, byteLength]), 'utf8');
  const prefix = Buffer.allocUnsafe(4);
  prefix.writeUInt32BE(tuple.length, 0);
  return createHash('sha256').update(prefix).update(tuple).digest('hex');
}

export function portableTestProducer(): { readonly platform: 'darwin' | 'win32'; readonly arch: 'x64' | 'arm64' } {
  if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    throw new Error('unsupported SAPPA01 test runtime');
  }
  return { platform: process.platform, arch: process.arch };
}

/** One valid archive shared by staging, coordinator and HTTP restore tests. */
async function buildPortableTestArchive(
  passphrase = 'portable restore passphrase',
  options: {
    readonly boundedContentBytes?: number;
    readonly relationExplanation?: string | null;
    readonly relationTargetRevisionId?: string;
    readonly restoreEpoch?: number;
    readonly sourceCount?: number;
  } = {},
): Promise<Buffer> {
  const sourceCount = options.sourceCount ?? 1;
  const restoreEpoch = options.restoreEpoch ?? 4;
  const boundedContentBytes = options.boundedContentBytes ?? Buffer.byteLength('portable content');
  if (
    !Number.isSafeInteger(sourceCount) ||
    sourceCount < 1 ||
    sourceCount > 1_000 ||
    !Number.isSafeInteger(restoreEpoch) ||
    restoreEpoch < 0 ||
    !Number.isSafeInteger(boundedContentBytes) ||
    boundedContentBytes < 1 ||
    boundedContentBytes > 64 * 1024
  ) {
    throw new Error('portable archive test corpus is outside its frozen bound');
  }
  const contentBytes = options.boundedContentBytes === undefined ? Buffer.from('portable content') : Buffer.alloc(boundedContentBytes, 0x5a);
  const contentSha256 = createHash('sha256').update(contentBytes).digest('hex');
  const sourceOriginAlias = 'a'.repeat(43);
  const cognitionOriginAlias = 'b'.repeat(43);
  const uncertainty = Buffer.allocUnsafe(8);
  uncertainty.writeDoubleBE(0.25, 0);
  const additionalSources = Array.from({ length: sourceCount - 1 }, (_, offset) => {
    const index = offset + 2;
    const suffix = String(index).padStart(4, '0');
    const sourceId = `source-z${suffix}`;
    return {
      organization: portableOwnerRecord({
        ownerId: 'source-evidence',
        ownerOrdinal: 2,
        recordType: 'ORGANIZATION',
        ordinal: 4 + offset,
        tuple: [sourceId],
        body: {
          displayName: `Portable source ${suffix}`,
          folderId: null,
          organizationRevision: 1,
          sourceId,
          updatedAtMs: 2,
        },
      }),
      source: portableOwnerRecord({
        ownerId: 'source-evidence',
        ownerOrdinal: 2,
        recordType: 'SOURCE',
        ordinal: 6 + sourceCount + offset,
        tuple: [sourceId],
        body: {
          createdAtMs: 2,
          lifecycleState: 'ACTIVE',
          originAlias: sourceOriginAlias,
          sourceGeneration: 1,
          sourceId,
          sourceKind: 'FILE',
          userId: 'archive-user',
        },
      }),
    };
  });
  const records = [
    portableOwnerRecord({
      ownerId: 'user-control',
      ownerOrdinal: 0,
      recordType: 'USER',
      ordinal: 0,
      tuple: ['archive-user'],
      body: { createdAtMs: 1, locale: 'en', onboardingStep: 'done', updatedAtMs: 1, userId: 'archive-user' },
    }),
    portableOwnerRecord({
      ownerId: 'data-lifecycle',
      ownerOrdinal: 1,
      recordType: 'RESTORE_EPOCH',
      ordinal: 0,
      tuple: ['singleton'],
      body: { restoreEpoch },
    }),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'CONTENT_META',
      ordinal: 0,
      tuple: ['content-1'],
      body: {
        byteLength: contentBytes.length,
        contentId: 'content-1',
        createdAtMs: 2,
        hasPayload: true,
        removedAtMs: null,
        sha256: contentSha256,
      },
    }),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'EVIDENCE',
      ordinal: 1,
      tuple: ['evidence-1'],
      body: {
        createdAtMs: 2,
        evidenceId: 'evidence-1',
        fragmentOrdinal: 0,
        originAlias: sourceOriginAlias,
        role: 'DOCUMENT',
        sourceRevisionId: 'revision-1',
      },
    }),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'EVIDENCE_SPAN',
      ordinal: 2,
      tuple: ['span-1'],
      body: {
        createdAtMs: 2,
        endUtf8Byte: contentBytes.length,
        evidenceId: 'evidence-1',
        evidenceSpanId: 'span-1',
        lineEnd: null,
        lineStart: null,
        quoteSha256: contentSha256,
        startUtf8Byte: 0,
      },
    }),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'ORGANIZATION',
      ordinal: 3,
      tuple: ['source-1'],
      body: {
        displayName: 'Portable source',
        folderId: null,
        organizationRevision: 1,
        sourceId: 'source-1',
        updatedAtMs: 2,
      },
    }),
    ...additionalSources.map(({ organization }) => organization),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'PORTABLE_ORIGIN',
      ordinal: 3 + sourceCount,
      tuple: [sourceOriginAlias],
      body: {
        agentType: null,
        captureOrigin: null,
        fidelity: 'CANONICAL',
        originAlias: sourceOriginAlias,
        originClass: 'FILE',
        readerVersion: null,
        sourceKind: 'FILE',
        surface: null,
      },
    }),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'PORTABLE_ORIGIN',
      ordinal: 4 + sourceCount,
      tuple: [cognitionOriginAlias],
      body: {
        agentType: null,
        captureOrigin: null,
        fidelity: 'CANONICAL',
        originAlias: cognitionOriginAlias,
        originClass: 'COGNITION_DERIVATION',
        readerVersion: null,
        sourceKind: null,
        surface: null,
      },
    }),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'SOURCE',
      ordinal: 5 + sourceCount,
      tuple: ['source-1'],
      body: {
        createdAtMs: 2,
        lifecycleState: 'ACTIVE',
        originAlias: sourceOriginAlias,
        sourceGeneration: 1,
        sourceId: 'source-1',
        sourceKind: 'FILE',
        userId: 'archive-user',
      },
    }),
    ...additionalSources.map(({ source }) => source),
    portableOwnerRecord({
      ownerId: 'source-evidence',
      ownerOrdinal: 2,
      recordType: 'SOURCE_REVISION',
      ordinal: 5 + sourceCount * 2,
      tuple: ['revision-1'],
      body: {
        capturedAtMs: 2,
        committedAtMs: 2,
        completeness: 'COMPLETE',
        contentId: 'content-1',
        deletionGenerationObserved: 0,
        occurredAtMs: 2,
        originAlias: sourceOriginAlias,
        parentSourceRevisionId: null,
        revisionKind: 'FILE_IMPORTED',
        revisionSeq: 1,
        sourceId: 'source-1',
        sourceRevisionId: 'revision-1',
      },
      contentRefs: ['content-1'],
    }),
    portableOwnerRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordType: 'COGNITION',
      ordinal: 0,
      tuple: ['cognition-1'],
      body: {
        cognitionId: 'cognition-1',
        createdAtMs: 3,
        currentRevisionId: 'cognitive-revision-2',
        currentStatementUtf8Bytes: Buffer.byteLength('Portable cognition refined', 'utf8'),
        lifecycleState: 'ACTIVE',
      },
    }),
    portableOwnerRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordType: 'RELATION',
      ordinal: 1,
      tuple: ['relation-1'],
      body: {
        createdAtMs: 4,
        explanation: options.relationExplanation === undefined ? 'Portable revision relation' : options.relationExplanation,
        fromRevisionId: 'cognitive-revision-1',
        lifecycleState: 'ACTIVE',
        originAlias: cognitionOriginAlias,
        relationId: 'relation-1',
        relationType: 'RELATED',
        toRevisionId: options.relationTargetRevisionId ?? 'cognitive-revision-2',
      },
    }),
    portableOwnerRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordType: 'REVISION',
      ordinal: 2,
      tuple: ['cognitive-revision-1'],
      body: {
        allowedInfluenceJsonUtf8: '["RETRIEVAL"]',
        applicabilityJsonUtf8: '{"activities":[],"audiences":[],"environments":[],"objects":[],"summary":"Portable","toolsTechnologies":[]}',
        assertionStatus: 'SOURCE_ASSERTED_UNVERIFIED',
        cognitionId: 'cognition-1',
        cognitionType: 'WorldClaim',
        createdAtMs: 3,
        effectiveFromMs: null,
        expiresAtMs: null,
        lifecycleState: 'ACTIVE',
        originAlias: cognitionOriginAlias,
        revisionId: 'cognitive-revision-1',
        revisionNo: 1,
        statement: 'Portable cognition',
        temporalValidity: 'STANDING',
        uncertaintyF64Be: uncertainty.toString('base64url'),
      },
    }),
    portableOwnerRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordType: 'REVISION',
      ordinal: 3,
      tuple: ['cognitive-revision-2'],
      body: {
        allowedInfluenceJsonUtf8: '["RETRIEVAL"]',
        applicabilityJsonUtf8: '{"activities":[],"audiences":[],"environments":[],"objects":[],"summary":"Portable","toolsTechnologies":[]}',
        assertionStatus: 'SOURCE_ASSERTED_UNVERIFIED',
        cognitionId: 'cognition-1',
        cognitionType: 'WorldClaim',
        createdAtMs: 4,
        effectiveFromMs: null,
        expiresAtMs: null,
        lifecycleState: 'ACTIVE',
        originAlias: cognitionOriginAlias,
        revisionId: 'cognitive-revision-2',
        revisionNo: 2,
        statement: 'Portable cognition refined',
        temporalValidity: 'STANDING',
        uncertaintyF64Be: uncertainty.toString('base64url'),
      },
    }),
    portableOwnerRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordType: 'REVISION_EVIDENCE',
      ordinal: 4,
      tuple: ['cognitive-revision-1', 'span-1', 'BASIS'],
      body: {
        evidenceSpanId: 'span-1',
        linkRole: 'BASIS',
        ordinal: 0,
        revisionId: 'cognitive-revision-1',
        sourceRevisionId: 'revision-1',
      },
    }),
    portableOwnerRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordType: 'TOPIC',
      ordinal: 5,
      tuple: ['topic-1'],
      body: {
        authorizedByUserId: 'archive-user',
        createdAtMs: 4,
        displayName: 'Portable topic',
        originAlias: cognitionOriginAlias,
        state: 'SUGGESTED',
        topicId: 'topic-1',
        updatedAtMs: 4,
      },
    }),
    portableOwnerRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordType: 'TOPIC_MEMBERSHIP',
      ordinal: 6,
      tuple: [1],
      body: {
        cognitionId: 'cognition-1',
        createdAtMs: 4,
        membershipSeq: 1,
        topicId: 'topic-1',
      },
    }),
  ];
  uncertainty.fill(0);
  const parts: Buffer[] = [];
  await writePortableArchive({
    platformPolicy: createPortableArchivePlatformPolicy(),
    passphrase,
    relationships: new MemoryPortableRelationshipIndex(),
    write: async (bytes) => {
      parts.push(Buffer.from(bytes));
    },
    prepare: () => ({
      owners: portableOwnerSegments(records),
      items: () =>
        [
          ...records.map((record) => ({ kind: 'OWNER_RECORD' as const, record })),
          {
            kind: 'CONTENT' as const,
            contentId: 'content-1',
            byteLength: contentBytes.length,
            sha256: contentSha256,
            chunks: [contentBytes],
          },
        ] satisfies readonly PortableArchiveLogicalItem[],
      inventory: new MemoryPortableInventoryJournal(),
      producer: portableTestProducer(),
      cut: {
        operationId: 'restore-test',
        cutCreatedAtMs: 2,
        snapshotSha256: 'b'.repeat(64),
        snapshotBytes: 1,
        pinCount: 1,
        pinDigest: portablePinDigest('content-1', contentSha256, contentBytes.length),
        databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 32 },
        restoreEpoch,
      },
      connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    }),
  });
  return Buffer.concat(parts);
}

let defaultArchive: Promise<Buffer> | undefined;

/** Reuses the immutable default corpus while returning caller-owned bytes. */
export async function portableTestArchive(
  passphrase = 'portable restore passphrase',
  options: {
    readonly boundedContentBytes?: number;
    readonly relationExplanation?: string | null;
    readonly relationTargetRevisionId?: string;
    readonly restoreEpoch?: number;
    readonly sourceCount?: number;
  } = {},
): Promise<Buffer> {
  if (
    passphrase !== 'portable restore passphrase' ||
    options.boundedContentBytes !== undefined ||
    options.relationExplanation !== undefined ||
    options.relationTargetRevisionId !== undefined ||
    options.restoreEpoch !== undefined ||
    options.sourceCount !== undefined
  ) {
    return buildPortableTestArchive(passphrase, options);
  }
  defaultArchive ??= buildPortableTestArchive(passphrase, options);
  return Buffer.from(await defaultArchive);
}
