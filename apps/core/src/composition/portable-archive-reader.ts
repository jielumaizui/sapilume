import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { createHash } from 'node:crypto';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../modules/data-lifecycle/portable-archive-limits.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { settleAsyncIterators } from './async-iterator-settlement.js';
import { type PortableArchiveCryptoPolicy, type PortableArchiveReadReceipt, readPortableArchiveFrames } from './portable-archive-format.js';
import {
  assertRecordOrder,
  comparePortableArchiveInventoryEntries,
  decodeOwnerRecord,
  exactObject,
  FRAME_MAX_BYTES,
  INVENTORY_CHUNK_SCHEMA,
  invalid,
  MAX_CONTENT_BYTES,
  MAX_INVENTORY_BYTES,
  MAX_INVENTORY_CHUNKS,
  numberValue,
  OWNER_IDS,
  ownerId,
  ownerRecordLogicalId,
  PORTABLE_INVENTORY_ENTRY_MAX_BYTES,
  type PortableArchiveInventoryEntry,
  type PortableArchiveInventoryJournal,
  type PortableArchiveOwnerId,
  type PortableArchiveOwnerSegment,
  type PortableArchiveRelationshipIndex,
  PortableArchiveRelationships,
  parseScj1,
  type RecordOrder,
  sha256,
  validNonnegative,
  validSha256,
  validText,
} from './portable-archive-semantic.js';
import {
  PORTABLE_RECORD_TYPES,
  type PortableContentRestoreWritePort,
  type PortableOwnerCodec,
  type PortableOwnerEstimate,
  type PortableOwnerRecord,
  type PortableOwnerRestoreWritePort,
  portableRoundTripRecordBytes,
} from './portable-owner-records.js';
import { restorePortableOwnerRecord } from './portable-owner-registry.js';

export interface PortableArchiveSemanticReadReceipt extends PortableArchiveReadReceipt {
  readonly producer: { readonly platform: 'darwin' | 'win32'; readonly arch: 'x64' | 'arm64' };
  readonly exclusions: {
    readonly agentNativeState: 'EXCLUDED';
    readonly credentials: 'EXCLUDED';
    readonly derivedState: 'REBUILD';
    readonly deviceLocalState: 'EXCLUDED';
    readonly localModelArtifacts: 'ABSENT_BY_DESIGN';
  };
  readonly cutCreatedAtMs: number;
  readonly databaseSchemaVersion: number;
  readonly restoreEpoch: number;
  readonly ownerRecordCount: number;
  readonly ownerRecordBytes: number;
  readonly contentCount: number;
  readonly contentBytes: number;
  readonly owners: readonly PortableArchiveOwnerSegment[];
  readonly roundTripEstimates: readonly PortableOwnerEstimate[];
}

interface DecodedFragment {
  readonly logicalId: string;
  readonly partIndex: number;
  readonly partCount: number;
  readonly totalLength: number;
  readonly fullDigest: string;
  readonly fragmentOffset: number;
  readonly bytes: Buffer;
}

function decodeFragment(bytes: Buffer): DecodedFragment {
  if (bytes.length < 62) invalid();
  const logicalIdLength = bytes.readUInt16BE(0);
  if (logicalIdLength === 0 || bytes.length < 62 + logicalIdLength) invalid();
  const logicalId = Buffer.from(bytes.subarray(2, 2 + logicalIdLength)).toString('utf8');
  if (!validText(logicalId, 512) || Buffer.byteLength(logicalId, 'utf8') !== logicalIdLength) invalid();
  const partIndex = bytes.readUInt32BE(2 + logicalIdLength);
  const partCount = bytes.readUInt32BE(6 + logicalIdLength);
  const total = bytes.readBigUInt64BE(10 + logicalIdLength);
  const fullDigest = bytes.subarray(18 + logicalIdLength, 50 + logicalIdLength);
  const offset = bytes.readBigUInt64BE(50 + logicalIdLength);
  const length = bytes.readUInt32BE(58 + logicalIdLength);
  const fragment = bytes.subarray(62 + logicalIdLength);
  if (
    total > BigInt(MAX_CONTENT_BYTES) ||
    offset > BigInt(MAX_CONTENT_BYTES) ||
    partCount < 1 ||
    partIndex >= partCount ||
    length !== fragment.length ||
    offset + BigInt(length) > total ||
    fullDigest.length !== 32
  )
    invalid();
  return {
    logicalId,
    partIndex,
    partCount,
    totalLength: Number(total),
    fullDigest: fullDigest.toString('hex'),
    fragmentOffset: Number(offset),
    bytes: fragment,
  };
}

interface ReadOwnerProgress {
  recordCount: number;
  contentRefCount: number;
  logicalBytes: number;
  readonly digest: ReturnType<typeof createHash>;
}

interface ActiveLogical {
  readonly kind: 'OWNER_DATA' | 'CONTENT';
  readonly ownerOrdinal: number;
  readonly fragment: DecodedFragment;
  readonly digest: ReturnType<typeof createHash>;
  readonly recordBuffers: Buffer[] | null;
  nextPart: number;
  nextOffset: number;
}

interface PortableArchiveReadInput {
  readonly chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly passphrase: string;
  readonly inventory: PortableArchiveInventoryJournal;
  readonly relationships: PortableArchiveRelationshipIndex;
  readonly restore?:
    | {
        readonly codecs: readonly PortableOwnerCodec[];
        readonly targets: readonly PortableOwnerRestoreWritePort[];
        readonly contentTarget: PortableContentRestoreWritePort;
      }
    | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
}

type PortableArchiveOwnerMetadata = { readonly segment: PortableArchiveOwnerSegment; readonly digest: string };

function createReadOwnerProgress(): ReadOwnerProgress[] {
  return OWNER_IDS.map(() => ({
    recordCount: 0,
    contentRefCount: 0,
    logicalBytes: 0,
    digest: createHash('sha256'),
  }));
}

function verifyReadOwnerProgress(progress: readonly ReadOwnerProgress[], metadata: readonly (PortableArchiveOwnerMetadata | null)[]): void {
  for (const [ordinal, state] of progress.entries()) {
    const expected = metadata[ordinal]!.segment.estimate;
    if (
      state.recordCount !== expected.recordCount ||
      state.contentRefCount !== expected.contentRefCount ||
      state.logicalBytes !== expected.logicalBytes ||
      state.digest.digest('hex') !== expected.recordsDigest
    )
      invalid();
  }
}

function sameInventory(left: PortableArchiveInventoryEntry, right: PortableArchiveInventoryEntry): boolean {
  return (
    left.kind === right.kind &&
    left.ownerId === right.ownerId &&
    left.id === right.id &&
    left.totalBytes === right.totalBytes &&
    left.fullDigest === right.fullDigest &&
    left.firstGlobalSequence === right.firstGlobalSequence &&
    left.partCount === right.partCount
  );
}

function metadataFromBytes(bytes: Buffer, ordinal: number): { readonly segment: PortableArchiveOwnerSegment; readonly digest: string } {
  const object = exactObject(parseScj1(bytes), [
    'contentRefCount',
    'criticality',
    'logicalBytes',
    'ownerId',
    'ownerOrdinal',
    'recordCount',
    'recordsDigest',
    'recordTypes',
    'schema',
    'segmentVersion',
  ]);
  const id = ownerId(ordinal);
  if (
    object.schema !== 'OWNER_METADATA_V1' ||
    object.ownerId !== id ||
    object.ownerOrdinal !== ordinal ||
    object.segmentVersion !== 1 ||
    object.criticality !== 'CANONICAL_CRITICAL' ||
    !validSha256(object.recordsDigest) ||
    !Array.isArray(object.recordTypes) ||
    object.recordTypes.some((value) => typeof value !== 'string') ||
    object.recordTypes.join('\0') !== PORTABLE_RECORD_TYPES[id].join('\0')
  )
    invalid();
  return {
    segment: {
      ownerId: id,
      ownerOrdinal: ordinal,
      segmentVersion: 1,
      criticality: 'CANONICAL_CRITICAL',
      estimate: {
        recordCount: numberValue(object.recordCount),
        contentRefCount: numberValue(object.contentRefCount),
        logicalBytes: numberValue(object.logicalBytes),
        recordsDigest: object.recordsDigest,
        recordTypes: PORTABLE_RECORD_TYPES[id],
      },
    },
    digest: sha256(bytes),
  };
}

/**
 * Independent SAPPA01 verifier. It never trusts writer memory: decrypted
 * frames rebuild a fresh operation-owned inventory journal, then root and EOF
 * must agree with that rebuilt sequence and physical ciphertext stream.
 */
export async function readPortableArchive(input: PortableArchiveReadInput): Promise<PortableArchiveSemanticReadReceipt> {
  const metadata: (PortableArchiveOwnerMetadata | null)[] = [null, null, null, null];
  const progress = createReadOwnerProgress();
  const roundTripProgress = createReadOwnerProgress();
  const recordOrder: (RecordOrder | null)[] = [null, null, null, null];
  const relationships = new PortableArchiveRelationships(input.relationships);
  let active: ActiveLogical | null = null;
  let metadataOrdinal = 0;
  let enteredContent = false;
  let lastContentId: string | null = null;
  let logicalItems = 0;
  let ownerRecordBytes = 0;
  let contentBytes = 0;
  let restoreEpochCount = 0;
  let restoreEpoch: number | null = null;
  let pinCount = 0;
  const pins = createHash('sha256');
  let root: Record<string, unknown> | null = null;
  let rootBytes: Buffer | null = null;
  let eof: Record<string, unknown> | null = null;
  let inventoryIterator: AsyncIterator<PortableArchiveInventoryEntry> | null = null;
  let inventoryChunkIndex = 0;
  let inventoryBytes = 0;
  let previousInventoryEntry: PortableArchiveInventoryEntry | null = null;
  let previousInventoryChunkBytes: number | null = null;
  const inventoryDigests: string[] = [];
  const inventorySummaries: { chunkIndex: number; entryCount: number; plaintextDigest: string }[] = [];
  const rolling = createHash('sha256');
  let preRootFrames = 0;
  let preRootBytes = 0;
  let preEofFrames = 0;
  let preEofBytes = 0;
  let currentPhysicalGlobalSequence = -1;

  const complete = async (value: ActiveLogical, globalSequence: number): Promise<void> => {
    if (
      value.nextPart !== value.fragment.partCount ||
      value.nextOffset !== value.fragment.totalLength ||
      value.digest.digest('hex') !== value.fragment.fullDigest ||
      logicalItems >= PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS
    )
      invalid();
    if (value.kind === 'OWNER_DATA') {
      const bytes = Buffer.concat(value.recordBuffers!);
      try {
        const record = decodeOwnerRecord(bytes, value.ownerOrdinal);
        if (value.ownerOrdinal === 1 && record.recordType === 'RESTORE_EPOCH') {
          restoreEpochCount += 1;
          restoreEpoch = numberValue(record.body.restoreEpoch);
        }
        relationships.observe(ownerId(value.ownerOrdinal), record.recordType, record.body);
        const state = progress[value.ownerOrdinal]!;
        if (
          record.ordinal !== state.recordCount ||
          ownerRecordLogicalId({
            ownerId: ownerId(value.ownerOrdinal),
            recordType: record.recordType,
            recordId: record.recordId,
          } as PortableOwnerRecord) !== value.fragment.logicalId
        )
          invalid();
        recordOrder[value.ownerOrdinal] = assertRecordOrder(recordOrder[value.ownerOrdinal]!, record.recordType, record.primaryKeyScj1);
        const length = Buffer.allocUnsafe(4);
        length.writeUInt32BE(bytes.length, 0);
        state.digest.update(length);
        state.digest.update(bytes);
        length.fill(0);
        state.recordCount += 1;
        state.contentRefCount += record.contentRefs.length;
        state.logicalBytes += bytes.length;
        const roundTripBytes = portableRoundTripRecordBytes({
          body: record.body,
          ordinal: record.ordinal,
          ownerId: ownerId(value.ownerOrdinal),
          recordId: record.recordId,
          recordType: record.recordType,
        });
        try {
          const roundTripState = roundTripProgress[value.ownerOrdinal]!;
          const roundTripLength = Buffer.allocUnsafe(4);
          try {
            roundTripLength.writeUInt32BE(roundTripBytes.length, 0);
            roundTripState.digest.update(roundTripLength);
            roundTripState.digest.update(roundTripBytes);
          } finally {
            roundTripLength.fill(0);
          }
          roundTripState.recordCount += 1;
          roundTripState.contentRefCount += record.contentRefs.length;
          roundTripState.logicalBytes += roundTripBytes.length;
        } finally {
          roundTripBytes.fill(0);
        }
        relationships.observeContentMetadata(record.contentMeta);
        for (const contentId of record.contentRefs) if (!relationships.hasContentMetadata(contentId)) invalid();
        if (input.restore !== undefined) {
          await restorePortableOwnerRecord(input.restore.codecs, input.restore.targets, {
            ownerId: ownerId(value.ownerOrdinal),
            ownerOrdinal: value.ownerOrdinal,
            recordId: record.recordId,
            recordType: record.recordType,
            ordinal: record.ordinal,
            body: record.body,
            primaryKeyScj1: record.primaryKeyScj1,
            contentRefs: record.contentRefs,
          });
        }
        await input.inventory.append({
          kind: 'OWNER_RECORD',
          ownerId: ownerId(value.ownerOrdinal),
          id: record.recordId,
          totalBytes: bytes.length,
          fullDigest: value.fragment.fullDigest,
          firstGlobalSequence: globalSequence - value.fragment.partCount + 1,
          partCount: value.fragment.partCount,
        });
        ownerRecordBytes += bytes.length;
      } finally {
        bytes.fill(0);
      }
    } else {
      if (value.ownerOrdinal !== 2 || (lastContentId !== null && Buffer.compare(Buffer.from(value.fragment.logicalId), Buffer.from(lastContentId)) <= 0))
        invalid();
      relationships.assertContent(value.fragment.logicalId, value.fragment.fullDigest, value.fragment.totalLength);
      relationships.markContentSeen(value.fragment.logicalId);
      if (input.restore !== undefined) await input.restore.contentTarget.finishContent();
      await input.inventory.append({
        kind: 'CONTENT',
        ownerId: 'source-evidence',
        id: value.fragment.logicalId,
        totalBytes: value.fragment.totalLength,
        fullDigest: value.fragment.fullDigest,
        firstGlobalSequence: globalSequence - value.fragment.partCount + 1,
        partCount: value.fragment.partCount,
      });
      contentBytes += value.fragment.totalLength;
      lastContentId = value.fragment.logicalId;
      const tuple = Buffer.from(canonicalJsonScj1([value.fragment.logicalId, value.fragment.fullDigest, value.fragment.totalLength]), 'utf8');
      const tupleLength = Buffer.allocUnsafe(4);
      tupleLength.writeUInt32BE(tuple.length, 0);
      pins.update(tupleLength);
      pins.update(tuple);
      tupleLength.fill(0);
      tuple.fill(0);
      pinCount += 1;
    }
    logicalItems += 1;
  };

  const primaryFailures: unknown[] = [];
  try {
    const receipt = await readPortableArchiveFrames({
      chunks: input.chunks,
      passphrase: input.passphrase,
      signal: input.signal,
      cryptoPolicy: input.cryptoPolicy,
      onPhysicalFrame: async (physical) => {
        currentPhysicalGlobalSequence = physical.globalSequence;
        const bytes = physical.header.length + physical.ciphertext.length + physical.tag.length;
        if (physical.frame.kind !== 'EOF') {
          rolling.update(physical.header);
          rolling.update(physical.ciphertext);
          rolling.update(physical.tag);
          preEofFrames += 1;
          preEofBytes += bytes;
          if (physical.frame.kind !== 'ROOT_INDEX') {
            preRootFrames += 1;
            preRootBytes += bytes;
          }
        }
      },
      onFrame: async (frame) => {
        if (frame.kind === 'OWNER_METADATA') {
          if (active !== null || metadataOrdinal !== frame.ownerOrdinal || metadataOrdinal >= OWNER_IDS.length) invalid();
          metadata[metadataOrdinal] = metadataFromBytes(Buffer.from(frame.plaintext), metadataOrdinal);
          metadataOrdinal += 1;
          return;
        }
        if (frame.kind === 'OWNER_DATA' || frame.kind === 'CONTENT') {
          if (metadataOrdinal !== OWNER_IDS.length || root !== null || eof !== null) invalid();
          if (frame.kind === 'CONTENT') enteredContent = true;
          if (frame.kind === 'OWNER_DATA' && enteredContent) invalid();
          const fragment = decodeFragment(Buffer.from(frame.plaintext));
          if (frame.kind === 'OWNER_DATA' && fragment.totalLength > 16 * 1024 * 1024) invalid();
          const capacity = FRAME_MAX_BYTES - 62 - Buffer.byteLength(fragment.logicalId, 'utf8');
          if (
            (fragment.partIndex + 1 < fragment.partCount && fragment.bytes.length !== capacity) ||
            (fragment.partIndex + 1 === fragment.partCount && fragment.fragmentOffset + fragment.bytes.length !== fragment.totalLength)
          )
            invalid();
          if (active === null) {
            if (fragment.partIndex !== 0 || fragment.fragmentOffset !== 0) invalid();
            if (frame.kind === 'CONTENT' && input.restore !== undefined) {
              if (input.restore.contentTarget.ownerId !== 'source-evidence') invalid();
              await input.restore.contentTarget.beginContent(fragment.logicalId, fragment.totalLength, fragment.fullDigest);
            }
            active = {
              kind: frame.kind,
              ownerOrdinal: frame.ownerOrdinal,
              fragment,
              digest: createHash('sha256'),
              recordBuffers: frame.kind === 'OWNER_DATA' ? [] : null,
              nextPart: 0,
              nextOffset: 0,
            };
          }
          const current = active;
          if (
            current.kind !== frame.kind ||
            current.ownerOrdinal !== frame.ownerOrdinal ||
            current.fragment.logicalId !== fragment.logicalId ||
            current.fragment.partCount !== fragment.partCount ||
            current.fragment.totalLength !== fragment.totalLength ||
            current.fragment.fullDigest !== fragment.fullDigest ||
            current.nextPart !== fragment.partIndex ||
            current.nextOffset !== fragment.fragmentOffset
          )
            invalid();
          current.digest.update(fragment.bytes);
          if (frame.kind === 'CONTENT' && input.restore !== undefined) {
            await input.restore.contentTarget.writeContent(fragment.bytes);
          }
          if (current.recordBuffers !== null) current.recordBuffers.push(Buffer.from(fragment.bytes));
          current.nextPart += 1;
          current.nextOffset += fragment.bytes.length;
          if (current.nextPart === current.fragment.partCount) {
            await complete(current, currentPhysicalGlobalSequence);
            active = null;
          }
          return;
        }
        if (frame.kind === 'INVENTORY_CHUNK') {
          if (active !== null || root !== null || eof !== null) invalid();
          const plaintext = Buffer.from(frame.plaintext);
          const object = exactObject(parseScj1(plaintext), ['chunkIndex', 'entries', 'schema']);
          if (
            object.schema !== INVENTORY_CHUNK_SCHEMA ||
            object.chunkIndex !== inventoryChunkIndex ||
            !Array.isArray(object.entries) ||
            inventoryChunkIndex >= MAX_INVENTORY_CHUNKS ||
            inventoryBytes > MAX_INVENTORY_BYTES - plaintext.length ||
            (object.entries.length === 0 && (inventoryChunkIndex !== 0 || logicalItems !== 0))
          )
            invalid();
          const entries = object.entries.map((raw) =>
            exactObject(raw, ['firstGlobalSequence', 'fullDigest', 'id', 'kind', 'ownerId', 'partCount', 'totalBytes']),
          );
          if (
            previousInventoryChunkBytes !== null &&
            entries.length > 0 &&
            previousInventoryChunkBytes + 1 + Buffer.byteLength(canonicalJsonScj1(entries[0]!), 'utf8') <= FRAME_MAX_BYTES
          )
            invalid();
          if (inventoryIterator === null) inventoryIterator = input.inventory.entries()[Symbol.asyncIterator]();
          for (const entry of entries) {
            const expected = await inventoryIterator.next();
            if (expected.done) invalid();
            const expectedEntry = expected.value;
            if (
              (entry.kind !== 'OWNER_RECORD' && entry.kind !== 'CONTENT') ||
              typeof entry.ownerId !== 'string' ||
              !OWNER_IDS.includes(entry.ownerId as PortableArchiveOwnerId) ||
              typeof entry.id !== 'string' ||
              !validText(entry.id, 512) ||
              !validSha256(entry.fullDigest) ||
              !validNonnegative(entry.totalBytes) ||
              !validNonnegative(entry.firstGlobalSequence) ||
              !validNonnegative(entry.partCount) ||
              entry.partCount < 1 ||
              Buffer.byteLength(canonicalJsonScj1(entry), 'utf8') > PORTABLE_INVENTORY_ENTRY_MAX_BYTES
            )
              invalid();
            const actualEntry: PortableArchiveInventoryEntry = {
              kind: entry.kind,
              ownerId: entry.ownerId as PortableArchiveOwnerId,
              id: entry.id,
              totalBytes: entry.totalBytes,
              fullDigest: entry.fullDigest,
              firstGlobalSequence: entry.firstGlobalSequence,
              partCount: entry.partCount,
            };
            if (
              (actualEntry.kind === 'CONTENT' && actualEntry.ownerId !== 'source-evidence') ||
              (previousInventoryEntry !== null && comparePortableArchiveInventoryEntries(previousInventoryEntry, actualEntry) >= 0) ||
              !sameInventory(expectedEntry, {
                kind: entry.kind,
                ownerId: entry.ownerId as PortableArchiveOwnerId,
                id: entry.id,
                totalBytes: entry.totalBytes,
                fullDigest: entry.fullDigest,
                firstGlobalSequence: entry.firstGlobalSequence,
                partCount: entry.partCount,
              })
            )
              invalid();
            previousInventoryEntry = actualEntry;
          }
          const digest = sha256(plaintext);
          inventoryBytes += plaintext.length;
          inventoryDigests.push(digest);
          inventorySummaries.push({
            chunkIndex: inventoryChunkIndex,
            entryCount: object.entries.length,
            plaintextDigest: digest,
          });
          previousInventoryChunkBytes = plaintext.length;
          inventoryChunkIndex += 1;
          return;
        }
        if (frame.kind === 'ROOT_INDEX') {
          if (active !== null || root !== null || eof !== null || inventoryIterator === null) invalid();
          const remaining = await inventoryIterator.next();
          if (!remaining.done) invalid();
          root = exactObject(parseScj1(Buffer.from(frame.plaintext)), [
            'archiveId',
            'compatibility',
            'cut',
            'exclusions',
            'inventoryChunks',
            'owners',
            'producer',
            'schema',
            'totals',
          ]);
          rootBytes = Buffer.from(frame.plaintext);
          return;
        }
        if (frame.kind === 'EOF') {
          if (active !== null || root === null || eof !== null) invalid();
          eof = exactObject(parseScj1(Buffer.from(frame.plaintext)), [
            'inventoryChunkDigests',
            'preEofBytes',
            'preEofFrameCount',
            'preEofRollingDigest',
            'publicHeaderDigest',
            'rootIndexDigest',
            'schema',
          ]);
          return;
        }
        invalid();
      },
    });

    if (metadata.some((value) => value === null) || active !== null) invalid();
    if (root === null || rootBytes === null || eof === null) invalid();
    const verifiedRoot = root as Record<string, unknown>;
    const verifiedRootBytes = rootBytes as Buffer;
    const verifiedEof = eof as Record<string, unknown>;
    verifyReadOwnerProgress(progress, metadata);
    relationships.finish();
    const pinDigest = pins.digest('hex');
    if (
      verifiedRoot.schema !== 'ROOT_INDEX_V1' ||
      verifiedRoot.archiveId !== receipt.publicHeader.archiveId ||
      !Array.isArray(verifiedRoot.owners) ||
      !Array.isArray(verifiedRoot.inventoryChunks)
    )
      invalid();
    const totals = exactObject(verifiedRoot.totals, ['bytesBeforeRoot', 'contentBytes', 'framesBeforeRoot', 'logicalItemCount', 'ownerRecordBytes']);
    const producer = exactObject(verifiedRoot.producer, ['arch', 'platform']);
    const compatibility = exactObject(verifiedRoot.compatibility, ['archiveFormatVersion', 'connectorVersion', 'databaseSchema', 'ownerSegmentVersions']);
    const compatibilitySchema = exactObject(compatibility.databaseSchema, ['family', 'version']);
    const ownerSegmentVersions = exactObject(compatibility.ownerSegmentVersions, ['cognition', 'data-lifecycle', 'source-evidence', 'user-control']);
    const cut = exactObject(verifiedRoot.cut, [
      'cutCreatedAtMs',
      'databaseSchema',
      'operationId',
      'pinCount',
      'pinDigest',
      'restoreEpoch',
      'snapshotBytes',
      'snapshotSha256',
    ]);
    const cutSchema = exactObject(cut.databaseSchema, ['family', 'version']);
    const exclusions = exactObject(verifiedRoot.exclusions, ['agentNativeState', 'credentials', 'derivedState', 'deviceLocalState', 'localModelArtifacts']);
    if (
      (producer.platform !== 'darwin' && producer.platform !== 'win32') ||
      (producer.arch !== 'x64' && producer.arch !== 'arm64') ||
      compatibility.archiveFormatVersion !== 1 ||
      (compatibility.connectorVersion !== 14 && compatibility.connectorVersion !== 15 && compatibility.connectorVersion !== AGENT_CONNECTOR_CONTRACT_VERSION) ||
      compatibilitySchema.family !== 'SAPILUME_GLOBAL_V1' ||
      !validNonnegative(compatibilitySchema.version) ||
      cutSchema.family !== compatibilitySchema.family ||
      cutSchema.version !== compatibilitySchema.version ||
      ownerSegmentVersions.cognition !== 1 ||
      ownerSegmentVersions['data-lifecycle'] !== 1 ||
      ownerSegmentVersions['source-evidence'] !== 1 ||
      ownerSegmentVersions['user-control'] !== 1 ||
      typeof cut.operationId !== 'string' ||
      !validText(cut.operationId, 128) ||
      !validNonnegative(cut.cutCreatedAtMs) ||
      !validSha256(cut.snapshotSha256) ||
      !validNonnegative(cut.snapshotBytes) ||
      !validNonnegative(cut.pinCount) ||
      !validSha256(cut.pinDigest) ||
      !validNonnegative(cut.restoreEpoch) ||
      cut.pinCount !== pinCount ||
      cut.pinDigest !== pinDigest ||
      restoreEpochCount !== 1 ||
      cut.restoreEpoch !== restoreEpoch ||
      exclusions.agentNativeState !== 'EXCLUDED' ||
      exclusions.credentials !== 'EXCLUDED' ||
      exclusions.derivedState !== 'REBUILD' ||
      exclusions.deviceLocalState !== 'EXCLUDED' ||
      exclusions.localModelArtifacts !== 'ABSENT_BY_DESIGN'
    )
      invalid();
    if (
      numberValue(totals.logicalItemCount) !== logicalItems ||
      numberValue(totals.contentBytes) !== contentBytes ||
      numberValue(totals.ownerRecordBytes) !== ownerRecordBytes ||
      numberValue(totals.framesBeforeRoot) !== preRootFrames ||
      numberValue(totals.bytesBeforeRoot) !== preRootBytes ||
      verifiedRoot.owners.length !== OWNER_IDS.length ||
      verifiedRoot.inventoryChunks.length !== inventorySummaries.length
    )
      invalid();
    for (const [ordinal, owner] of verifiedRoot.owners.entries()) {
      const object = exactObject(owner, [
        'contentRefCount',
        'logicalBytes',
        'metadataGlobalSequence',
        'metadataPlaintextDigest',
        'ownerId',
        'ownerOrdinal',
        'recordCount',
        'segmentVersion',
      ]);
      const expected = metadata[ordinal]!;
      if (
        object.ownerId !== expected.segment.ownerId ||
        object.ownerOrdinal !== ordinal ||
        object.segmentVersion !== 1 ||
        object.metadataGlobalSequence !== ordinal ||
        object.metadataPlaintextDigest !== expected.digest ||
        object.recordCount !== expected.segment.estimate.recordCount ||
        object.contentRefCount !== expected.segment.estimate.contentRefCount ||
        object.logicalBytes !== expected.segment.estimate.logicalBytes
      )
        invalid();
    }
    for (const [index, chunk] of verifiedRoot.inventoryChunks.entries()) {
      const expected = inventorySummaries[index]!;
      const object = exactObject(chunk, ['chunkIndex', 'entryCount', 'plaintextDigest']);
      if (object.chunkIndex !== expected.chunkIndex || object.entryCount !== expected.entryCount || object.plaintextDigest !== expected.plaintextDigest)
        invalid();
    }
    if (
      verifiedEof.schema !== 'EOF_V1' ||
      !validSha256(verifiedEof.publicHeaderDigest) ||
      !validSha256(verifiedEof.rootIndexDigest) ||
      !validSha256(verifiedEof.preEofRollingDigest) ||
      verifiedEof.publicHeaderDigest !== receipt.publicHeaderDigest ||
      verifiedEof.rootIndexDigest !== sha256(verifiedRootBytes) ||
      !Array.isArray(verifiedEof.inventoryChunkDigests) ||
      verifiedEof.inventoryChunkDigests.join('\0') !== inventoryDigests.join('\0') ||
      numberValue(verifiedEof.preEofFrameCount) !== preEofFrames ||
      numberValue(verifiedEof.preEofBytes) !== preEofBytes ||
      verifiedEof.preEofRollingDigest !== rolling.digest('hex')
    )
      invalid();
    return Object.freeze({
      ...receipt,
      producer: Object.freeze({ platform: producer.platform, arch: producer.arch }),
      exclusions: Object.freeze({
        agentNativeState: exclusions.agentNativeState,
        credentials: exclusions.credentials,
        derivedState: exclusions.derivedState,
        deviceLocalState: exclusions.deviceLocalState,
        localModelArtifacts: exclusions.localModelArtifacts,
      }),
      cutCreatedAtMs: numberValue(cut.cutCreatedAtMs),
      databaseSchemaVersion: numberValue(compatibilitySchema.version),
      restoreEpoch: numberValue(cut.restoreEpoch),
      ownerRecordCount: progress.reduce((sum, value) => sum + value.recordCount, 0),
      ownerRecordBytes,
      contentCount: pinCount,
      contentBytes,
      owners: Object.freeze(metadata.map((value) => value!.segment)),
      roundTripEstimates: Object.freeze(
        roundTripProgress.map((value, ordinal) =>
          Object.freeze({
            recordCount: value.recordCount,
            contentRefCount: value.contentRefCount,
            logicalBytes: value.logicalBytes,
            recordsDigest: value.digest.digest('hex'),
            recordTypes: PORTABLE_RECORD_TYPES[ownerId(ordinal)],
          }),
        ),
      ),
    });
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    await settleAsyncIterators(inventoryIterator === null ? [] : [inventoryIterator], primaryFailures);
  }
}
