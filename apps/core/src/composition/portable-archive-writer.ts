import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { createHash } from 'node:crypto';
import { PORTABLE_ARCHIVE_MAX_BYTES, PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../modules/data-lifecycle/portable-archive-limits.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import {
  type PortableArchiveCryptoPolicy,
  type PortableArchiveFrame,
  type PortableArchiveFrameContext,
  type PortableArchivePhysicalFrame,
  type PortableArchiveWriteReceipt,
  writePortableArchiveFrames,
} from './portable-archive-format.js';
import type { PortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import {
  assertRecordOrder,
  comparePortableArchiveInventoryEntries,
  decodeOwnerRecord,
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
  type PortableArchiveLogicalItem,
  type PortableArchiveOwnerSegment,
  type PortableArchiveRelationshipIndex,
  PortableArchiveRelationships,
  type PortableArchiveWritePlan,
  type RecordOrder,
  sha256,
  validNonnegative,
  validSha256,
  validText,
} from './portable-archive-semantic.js';
import { PORTABLE_RECORD_TYPES } from './portable-owner-records.js';

const FRAGMENT_PREFIX_FIXED_BYTES = 62;
const MAX_LOGICAL_ID_BYTES = 512;
const MIN_PAYLOAD_FRAME_BYTES = FRAME_MAX_BYTES - FRAGMENT_PREFIX_FIXED_BYTES - MAX_LOGICAL_ID_BYTES;

function asItems(input: AsyncIterable<PortableArchiveLogicalItem> | Iterable<PortableArchiveLogicalItem>): AsyncIterable<PortableArchiveLogicalItem> {
  return Symbol.asyncIterator in input
    ? (input as AsyncIterable<PortableArchiveLogicalItem>)
    : (async function* (): AsyncIterable<PortableArchiveLogicalItem> {
        yield* input as Iterable<PortableArchiveLogicalItem>;
      })();
}

function asChunks(input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncIterable<Uint8Array> {
  return Symbol.asyncIterator in input
    ? (input as AsyncIterable<Uint8Array>)
    : (async function* (): AsyncIterable<Uint8Array> {
        yield* input as Iterable<Uint8Array>;
      })();
}

function fragmentPrefix(input: {
  readonly logicalId: string;
  readonly partIndex: number;
  readonly partCount: number;
  readonly totalLength: number;
  readonly fullDigest: Buffer;
  readonly fragmentOffset: number;
  readonly fragment: Buffer;
}): Buffer {
  const id = Buffer.from(input.logicalId, 'utf8');
  if (
    !validText(input.logicalId, 512) ||
    !Number.isSafeInteger(input.partIndex) ||
    input.partIndex < 0 ||
    !Number.isSafeInteger(input.partCount) ||
    input.partCount < 1 ||
    input.partIndex >= input.partCount ||
    !validNonnegative(input.totalLength) ||
    input.totalLength > MAX_CONTENT_BYTES ||
    input.fullDigest.length !== 32 ||
    !validNonnegative(input.fragmentOffset) ||
    input.fragment.length > FRAME_MAX_BYTES - FRAGMENT_PREFIX_FIXED_BYTES - id.length
  )
    invalid();
  const bytes = Buffer.allocUnsafe(FRAGMENT_PREFIX_FIXED_BYTES + id.length + input.fragment.length);
  bytes.writeUInt16BE(id.length, 0);
  id.copy(bytes, 2);
  bytes.writeUInt32BE(input.partIndex, 2 + id.length);
  bytes.writeUInt32BE(input.partCount, 6 + id.length);
  bytes.writeBigUInt64BE(BigInt(input.totalLength), 10 + id.length);
  input.fullDigest.copy(bytes, 18 + id.length);
  bytes.writeBigUInt64BE(BigInt(input.fragmentOffset), 50 + id.length);
  bytes.writeUInt32BE(input.fragment.length, 58 + id.length);
  input.fragment.copy(bytes, FRAGMENT_PREFIX_FIXED_BYTES + id.length);
  return bytes;
}

function inventoryEntryScj1(entry: PortableArchiveInventoryEntry): Record<string, unknown> {
  return {
    firstGlobalSequence: entry.firstGlobalSequence,
    fullDigest: entry.fullDigest,
    id: entry.id,
    kind: entry.kind,
    ownerId: entry.ownerId,
    partCount: entry.partCount,
    totalBytes: entry.totalBytes,
  };
}

const INVENTORY_ENTRY_SEPARATOR = Buffer.from(',');

interface InventoryChunkEnvelope {
  readonly prefix: Buffer;
  readonly suffix: Buffer;
}

function inventoryChunkEnvelope(chunkIndex: number): InventoryChunkEnvelope {
  const empty = Buffer.from(canonicalJsonScj1({ chunkIndex, entries: [], schema: INVENTORY_CHUNK_SCHEMA }), 'utf8');
  const marker = empty.indexOf('[]');
  if (marker < 0 || empty.indexOf('[]', marker + 2) !== -1) invalid();
  // Preserve the array delimiters from the canonical empty envelope. The
  // entries themselves are already individually SCJ1-encoded, so inserting
  // them between these exact brackets remains the one canonical frame.
  return { prefix: empty.subarray(0, marker + 1), suffix: empty.subarray(marker + 1) };
}

function inventoryChunkBytes(envelope: InventoryChunkEnvelope, entries: readonly Buffer[]): number {
  const separators = entries.length === 0 ? 0 : entries.length - 1;
  const bytes = envelope.prefix.length + envelope.suffix.length + separators + entries.reduce((total, entry) => total + entry.length, 0);
  if (!Number.isSafeInteger(bytes)) invalid();
  return bytes;
}

function encodeInventoryChunk(envelope: InventoryChunkEnvelope, entries: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [envelope.prefix];
  for (const entry of entries) {
    if (parts.length > 1) parts.push(INVENTORY_ENTRY_SEPARATOR);
    parts.push(entry);
  }
  parts.push(envelope.suffix);
  return Buffer.concat(parts);
}

function metadata(segment: PortableArchiveOwnerSegment): Buffer {
  return Buffer.from(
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
  );
}

export interface OwnerProgress {
  recordCount: number;
  contentRefCount: number;
  logicalBytes: number;
  readonly digest: ReturnType<typeof createHash>;
}
function fragmentCount(totalBytes: number, logicalIdBytes: number): number {
  const capacity = FRAME_MAX_BYTES - FRAGMENT_PREFIX_FIXED_BYTES - logicalIdBytes;
  if (!validNonnegative(totalBytes) || !Number.isSafeInteger(logicalIdBytes) || logicalIdBytes < 1 || capacity < 1) invalid();
  return Math.max(1, Math.ceil(totalBytes / capacity));
}

export function portableArchiveFragmentPrefixBytes(frameCount: number, logicalIdBytes: number): number {
  if (
    !Number.isSafeInteger(frameCount) ||
    frameCount < 0 ||
    !Number.isSafeInteger(logicalIdBytes) ||
    logicalIdBytes < 1 ||
    logicalIdBytes > MAX_LOGICAL_ID_BYTES
  )
    invalid();
  const bytes = frameCount * (FRAGMENT_PREFIX_FIXED_BYTES + logicalIdBytes);
  if (!Number.isSafeInteger(bytes)) invalid();
  return bytes;
}

export function portableArchiveWorstCaseBytes(input: { readonly logicalItems: number; readonly logicalBytes: number }): number {
  if (!validNonnegative(input.logicalItems) || !validNonnegative(input.logicalBytes) || input.logicalItems > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) invalid();
  const payloadFrames = input.logicalItems + Math.ceil(input.logicalBytes / MIN_PAYLOAD_FRAME_BYTES);
  const inventoryBytes = Math.min(MAX_INVENTORY_BYTES, input.logicalItems * PORTABLE_INVENTORY_ENTRY_MAX_BYTES + MAX_INVENTORY_CHUNKS * 64);
  const inventoryFrames = input.logicalItems === 0 ? 1 : MAX_INVENTORY_CHUNKS;
  const frameCount = 4 + payloadFrames + inventoryFrames + 2;
  const payloadPrefixBytes = portableArchiveFragmentPrefixBytes(payloadFrames, MAX_LOGICAL_ID_BYTES);
  const bytes = 12 + 16 * 1024 + 4 * FRAME_MAX_BYTES + input.logicalBytes + payloadPrefixBytes + inventoryBytes + 2 * FRAME_MAX_BYTES + frameCount * 56;
  if (
    !Number.isSafeInteger(payloadFrames) ||
    !Number.isSafeInteger(frameCount) ||
    !Number.isSafeInteger(bytes) ||
    frameCount > 1_048_576 ||
    bytes > PORTABLE_ARCHIVE_MAX_BYTES
  )
    invalid();
  return bytes;
}

/**
 * Rejects a plan whose declared bounds cannot fit SAPPA01 before the public
 * prefix is emitted. It intentionally does not consume payload chunks: that
 * would read every content object twice and would turn admission into a
 * second content owner. The actual stream still rechecks every declaration,
 * hash and byte count while it is encrypted.
 */
async function preflightWritePlan(input: {
  readonly plan: PortableArchiveWritePlan;
  readonly owners: readonly { readonly segment: PortableArchiveOwnerSegment; readonly plaintext: Buffer }[];
  readonly relationshipIndex: PortableArchiveRelationshipIndex;
  readonly maximumBytes: number;
}): Promise<void> {
  let logicalItems = 0;
  let contentItems = 0;
  let ownerRecordBytes = 0;
  let contentBytes = 0;
  let ownerFrames = 0;
  let contentFrames = 0;
  let payloadPrefixBytes = 0;
  let enteredContent = false;
  let lastContentId: string | null = null;
  let restoreEpochCount = 0;
  let restoreEpoch: number | null = null;
  const pins = createHash('sha256');
  const recordOrder: (RecordOrder | null)[] = [null, null, null, null];
  const relationships = new PortableArchiveRelationships(input.relationshipIndex);
  const ownerProgress = input.owners.map(() => ({
    recordCount: 0,
    contentRefCount: 0,
    logicalBytes: 0,
    digest: createHash('sha256'),
  }));

  for await (const item of asItems(input.plan.items())) {
    if (logicalItems >= PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) invalid();
    if (item.kind === 'OWNER_RECORD') {
      if (enteredContent) invalid();
      const record = item.record;
      if (record.ownerId !== ownerId(record.ownerOrdinal) || record.bytes.length === 0 || record.bytes.length > 16 * 1024 * 1024) invalid();
      const decoded = decodeOwnerRecord(record.bytes, record.ownerOrdinal);
      if (
        decoded.recordId !== record.recordId ||
        decoded.recordType !== record.recordType ||
        decoded.ordinal !== record.ordinal ||
        decoded.contentRefs.join('\0') !== record.contentRefs.join('\0')
      )
        invalid();
      const state = ownerProgress[record.ownerOrdinal]!;
      const expected = input.owners[record.ownerOrdinal]!.segment.estimate;
      if (record.ordinal !== state.recordCount || state.recordCount >= expected.recordCount) invalid();
      recordOrder[record.ownerOrdinal] = assertRecordOrder(recordOrder[record.ownerOrdinal]!, decoded.recordType, decoded.primaryKeyScj1);
      relationships.observe(record.ownerId, decoded.recordType, decoded.body);
      relationships.observeContentMetadata(decoded.contentMeta);
      for (const contentId of decoded.contentRefs) if (!relationships.hasContentMetadata(contentId)) invalid();
      if (record.ownerId === 'data-lifecycle' && record.recordType === 'RESTORE_EPOCH') {
        restoreEpochCount += 1;
        restoreEpoch = numberValue(decoded.body.restoreEpoch);
      }
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(record.bytes.length, 0);
      state.digest.update(length).update(record.bytes);
      length.fill(0);
      state.recordCount += 1;
      state.contentRefCount += decoded.contentRefs.length;
      state.logicalBytes += record.bytes.length;
      ownerRecordBytes += record.bytes.length;
      const logicalIdBytes = Buffer.byteLength(ownerRecordLogicalId(record), 'utf8');
      const frames = fragmentCount(record.bytes.length, logicalIdBytes);
      ownerFrames += frames;
      payloadPrefixBytes += portableArchiveFragmentPrefixBytes(frames, logicalIdBytes);
    } else {
      enteredContent = true;
      if (
        !validText(item.contentId, 512) ||
        !validNonnegative(item.byteLength) ||
        item.byteLength > MAX_CONTENT_BYTES ||
        !validSha256(item.sha256) ||
        (lastContentId !== null && Buffer.compare(Buffer.from(item.contentId), Buffer.from(lastContentId)) <= 0)
      )
        invalid();
      contentItems += 1;
      contentBytes += item.byteLength;
      const logicalIdBytes = Buffer.byteLength(item.contentId, 'utf8');
      const frames = fragmentCount(item.byteLength, logicalIdBytes);
      contentFrames += frames;
      payloadPrefixBytes += portableArchiveFragmentPrefixBytes(frames, logicalIdBytes);
      lastContentId = item.contentId;
      relationships.assertContent(item.contentId, item.sha256, item.byteLength);
      relationships.markContentSeen(item.contentId);
      const tuple = Buffer.from(canonicalJsonScj1([item.contentId, item.sha256, item.byteLength]), 'utf8');
      const tupleLength = Buffer.allocUnsafe(4);
      tupleLength.writeUInt32BE(tuple.length, 0);
      pins.update(tupleLength).update(tuple);
      tupleLength.fill(0);
      tuple.fill(0);
    }
    logicalItems += 1;
    if (
      !Number.isSafeInteger(ownerRecordBytes) ||
      !Number.isSafeInteger(contentBytes) ||
      !Number.isSafeInteger(ownerFrames) ||
      !Number.isSafeInteger(contentFrames) ||
      !Number.isSafeInteger(payloadPrefixBytes)
    )
      invalid();
  }

  for (const [ordinal, state] of ownerProgress.entries()) {
    const expected = input.owners[ordinal]!.segment.estimate;
    if (
      state.recordCount !== expected.recordCount ||
      state.contentRefCount !== expected.contentRefCount ||
      state.logicalBytes !== expected.logicalBytes ||
      state.digest.digest('hex') !== expected.recordsDigest
    )
      invalid();
  }
  relationships.finish();
  if (
    restoreEpochCount !== 1 ||
    restoreEpoch !== input.plan.cut.restoreEpoch ||
    contentItems !== input.plan.cut.pinCount ||
    pins.digest('hex') !== input.plan.cut.pinDigest
  )
    invalid();

  // Inventory entries are deliberately written to the operation scratch
  // journal, so their exact chunking is not retained here. Reserve their
  // complete protocol budget rather than allowing a plan that can overflow
  // after public bytes are written. This is a conservative admission bound,
  // not a second inventory cache.
  const inventoryBytes = Math.min(MAX_INVENTORY_BYTES, logicalItems * PORTABLE_INVENTORY_ENTRY_MAX_BYTES + MAX_INVENTORY_CHUNKS * 64);
  const inventoryFrames = logicalItems === 0 ? 1 : MAX_INVENTORY_CHUNKS;
  const frameCount = input.owners.length + ownerFrames + contentFrames + inventoryFrames + 2;
  const metadataBytes = input.owners.reduce((total, owner) => total + owner.plaintext.length, 0);
  const archiveBytes =
    12 + 16 * 1024 + metadataBytes + ownerRecordBytes + contentBytes + payloadPrefixBytes + inventoryBytes + 2 * FRAME_MAX_BYTES + frameCount * 56;
  if (
    logicalItems > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS ||
    frameCount > 1_048_576 ||
    !Number.isSafeInteger(frameCount) ||
    !Number.isSafeInteger(metadataBytes) ||
    !Number.isSafeInteger(archiveBytes) ||
    archiveBytes > input.maximumBytes
  )
    invalid();
}

/**
 * Writes the complete SAPPA01 semantic sequence. The caller supplies an
 * operation-owned inventory journal, so record/content inventory never needs
 * to be accumulated as a second in-memory truth store.
 */
export async function writePortableArchive(input: {
  readonly passphrase: string;
  /** Runs after KDF-derived alias material exists but before any archive frame. */
  readonly prepare: (context: PortableArchiveFrameContext) => PortableArchiveWritePlan | Promise<PortableArchiveWritePlan>;
  readonly write: (bytes: Buffer) => Promise<void>;
  readonly relationships: PortableArchiveRelationshipIndex;
  readonly salt?: Uint8Array | undefined;
  readonly archiveId?: Uint8Array | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
  readonly platformPolicy: PortableArchivePlatformPolicy;
  /** Optional stricter caller budget; it can never widen the frozen format maximum. */
  readonly maximumBytes?: number | undefined;
}): Promise<PortableArchiveWriteReceipt> {
  const platformPolicy = input.platformPolicy;
  const maximumBytes = input.maximumBytes ?? PORTABLE_ARCHIVE_MAX_BYTES;
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > PORTABLE_ARCHIVE_MAX_BYTES) invalid();
  let emittedRoot: Buffer | null = null;
  let afterFrame: ((frame: PortableArchivePhysicalFrame) => Promise<void>) | null = null;
  const receipt = await writePortableArchiveFrames({
    passphrase: input.passphrase,
    salt: input.salt,
    archiveId: input.archiveId,
    write: input.write,
    signal: input.signal,
    cryptoPolicy: input.cryptoPolicy,
    afterFrame: async (frame) => {
      if (afterFrame === null) invalid();
      await afterFrame(frame);
    },
    frames: async (context) => {
      const plan = await input.prepare(context);
      if (
        plan.owners.length !== OWNER_IDS.length ||
        plan.connectorVersion !== AGENT_CONNECTOR_CONTRACT_VERSION ||
        plan.producer.platform !== platformPolicy.producer.platform ||
        plan.producer.arch !== platformPolicy.producer.arch ||
        !validSha256(plan.cut.snapshotSha256) ||
        !validSha256(plan.cut.pinDigest) ||
        !validText(plan.cut.operationId, 128) ||
        !validNonnegative(plan.cut.cutCreatedAtMs) ||
        !validNonnegative(plan.cut.snapshotBytes) ||
        !validNonnegative(plan.cut.pinCount) ||
        plan.cut.databaseSchema.family !== 'SAPILUME_GLOBAL_V1' ||
        !validNonnegative(plan.cut.databaseSchema.version) ||
        !validNonnegative(plan.cut.restoreEpoch)
      )
        invalid();
      const owners = plan.owners.map((segment, ordinal) => {
        if (
          segment.ownerId !== ownerId(ordinal) ||
          segment.ownerOrdinal !== ordinal ||
          segment.segmentVersion !== 1 ||
          segment.criticality !== 'CANONICAL_CRITICAL' ||
          !validNonnegative(segment.estimate.recordCount) ||
          !validNonnegative(segment.estimate.contentRefCount) ||
          !validNonnegative(segment.estimate.logicalBytes) ||
          !validSha256(segment.estimate.recordsDigest) ||
          segment.estimate.recordTypes.join('\0') !== PORTABLE_RECORD_TYPES[segment.ownerId].join('\0')
        )
          invalid();
        const plaintext = metadata(segment);
        if (plaintext.length > FRAME_MAX_BYTES) invalid();
        return { segment, plaintext, digest: sha256(plaintext) };
      });
      await preflightWritePlan({ plan, owners, relationshipIndex: input.relationships, maximumBytes });
      const archiveId = context.publicHeader.archiveId;
      const publicHeaderDigest = context.publicHeaderDigest;
      const progress = owners.map(
        (): OwnerProgress => ({
          recordCount: 0,
          contentRefCount: 0,
          logicalBytes: 0,
          digest: createHash('sha256'),
        }),
      );
      const inventoryChunkDigests: string[] = [];
      const inventoryChunkSummaries: { chunkIndex: number; entryCount: number; plaintextDigest: string }[] = [];
      let nextGlobalSequence = 0;
      let preRootFrames = 0;
      let preRootBytes = 0;
      const rolling = createHash('sha256');
      let ownerRecordBytes = 0;
      let contentBytes = 0;
      let logicalItemCount = 0;
      let restoreEpochCount = 0;
      let restoreEpoch: number | null = null;
      let pinCount = 0;
      const pins = createHash('sha256');
      const recordOrder: (RecordOrder | null)[] = [null, null, null, null];
      let lastContentId: string | null = null;
      let lastOwnerOrdinal = 0;
      let enteredContent = false;
      afterFrame = async (physical: PortableArchivePhysicalFrame): Promise<void> => {
        if (physical.globalSequence !== nextGlobalSequence) invalid();
        nextGlobalSequence += 1;
        if (physical.frame.kind !== 'EOF') {
          rolling.update(physical.header);
          rolling.update(physical.ciphertext);
          rolling.update(physical.tag);
          if (physical.frame.kind !== 'ROOT_INDEX') {
            preRootFrames += 1;
            preRootBytes += physical.header.length + physical.ciphertext.length + physical.tag.length;
          }
        }
      };

      const frames = (async function* (): AsyncIterable<PortableArchiveFrame> {
        for (const { segment, plaintext } of owners) yield { kind: 'OWNER_METADATA', ownerOrdinal: segment.ownerOrdinal, plaintext };
        for await (const item of asItems(plan.items())) {
          if (logicalItemCount >= PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) invalid();
          if (item.kind === 'OWNER_RECORD') {
            if (enteredContent) invalid();
            const record = item.record;
            const ordinal = record.ownerOrdinal;
            if (record.ownerId !== ownerId(ordinal) || record.bytes.length === 0 || record.bytes.length > 16 * 1024 * 1024) invalid();
            const decoded = decodeOwnerRecord(record.bytes, ordinal);
            if (
              decoded.recordId !== record.recordId ||
              decoded.recordType !== record.recordType ||
              decoded.ordinal !== record.ordinal ||
              decoded.contentRefs.join('\0') !== record.contentRefs.join('\0')
            )
              invalid();
            if (record.ownerId === 'data-lifecycle' && record.recordType === 'RESTORE_EPOCH') {
              restoreEpochCount += 1;
              restoreEpoch = numberValue(decoded.body.restoreEpoch);
            }
            const state = progress[ordinal]!;
            const expected = owners[ordinal]!.segment.estimate;
            if (record.ordinal !== state.recordCount || ordinal < lastOwnerOrdinal) {
              invalid();
            }
            for (let prior = lastOwnerOrdinal; prior < ordinal; prior += 1) {
              const priorState = progress[prior]!;
              const priorEstimate = owners[prior]!.segment.estimate;
              if (
                priorState.recordCount !== priorEstimate.recordCount ||
                priorState.contentRefCount !== priorEstimate.contentRefCount ||
                priorState.logicalBytes !== priorEstimate.logicalBytes ||
                priorState.digest.copy().digest('hex') !== priorEstimate.recordsDigest
              )
                invalid();
            }
            lastOwnerOrdinal = ordinal;
            if (state.recordCount >= expected.recordCount) invalid();
            recordOrder[ordinal] = assertRecordOrder(recordOrder[ordinal]!, decoded.recordType, decoded.primaryKeyScj1);
            const logicalId = ownerRecordLogicalId(record);
            const fullDigest = Buffer.from(sha256(record.bytes), 'hex');
            const capacity = FRAME_MAX_BYTES - FRAGMENT_PREFIX_FIXED_BYTES - Buffer.byteLength(logicalId, 'utf8');
            const partCount = Math.max(1, Math.ceil(record.bytes.length / capacity));
            const firstGlobalSequence = nextGlobalSequence;
            for (let partIndex = 0, offset = 0; partIndex < partCount; partIndex += 1) {
              const length = Math.min(capacity, record.bytes.length - offset);
              const fragment = record.bytes.subarray(offset, offset + length);
              const plaintext = fragmentPrefix({
                logicalId,
                partIndex,
                partCount,
                totalLength: record.bytes.length,
                fullDigest,
                fragmentOffset: offset,
                fragment,
              });
              yield { kind: 'OWNER_DATA', ownerOrdinal: ordinal, plaintext };
              offset += length;
            }
            const length = Buffer.allocUnsafe(4);
            length.writeUInt32BE(record.bytes.length, 0);
            state.digest.update(length);
            state.digest.update(record.bytes);
            length.fill(0);
            state.recordCount += 1;
            state.contentRefCount += decoded.contentRefs.length;
            state.logicalBytes += record.bytes.length;
            ownerRecordBytes += record.bytes.length;
            logicalItemCount += 1;
            await plan.inventory.append({
              kind: 'OWNER_RECORD',
              ownerId: record.ownerId,
              id: record.recordId,
              totalBytes: record.bytes.length,
              fullDigest: fullDigest.toString('hex'),
              firstGlobalSequence,
              partCount,
            });
            continue;
          }

          enteredContent = true;
          for (const state of progress) {
            const expected = owners[progress.indexOf(state)]!.segment.estimate;
            if (
              state.recordCount !== expected.recordCount ||
              state.contentRefCount !== expected.contentRefCount ||
              state.logicalBytes !== expected.logicalBytes ||
              state.digest.copy().digest('hex') !== expected.recordsDigest
            )
              invalid();
          }
          if (
            !validText(item.contentId, 512) ||
            !validNonnegative(item.byteLength) ||
            item.byteLength > MAX_CONTENT_BYTES ||
            !validSha256(item.sha256) ||
            (lastContentId !== null && Buffer.compare(Buffer.from(item.contentId), Buffer.from(lastContentId)) <= 0)
          )
            invalid();
          const fullDigest = Buffer.from(item.sha256, 'hex');
          const capacity = FRAME_MAX_BYTES - FRAGMENT_PREFIX_FIXED_BYTES - Buffer.byteLength(item.contentId, 'utf8');
          const partCount = Math.max(1, Math.ceil(item.byteLength / capacity));
          const firstGlobalSequence = nextGlobalSequence;
          const hasher = createHash('sha256');
          let bytesSeen = 0;
          let partIndex = 0;
          let pending = Buffer.alloc(0);
          const emit = async function* (): AsyncIterable<PortableArchiveFrame> {
            for await (const rawChunk of asChunks(item.chunks)) {
              const chunk = Buffer.from(rawChunk);
              if (chunk.length > FRAME_MAX_BYTES || bytesSeen + chunk.length > item.byteLength) invalid();
              hasher.update(chunk);
              bytesSeen += chunk.length;
              pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
              while (pending.length >= capacity) {
                const fragment = pending.subarray(0, capacity);
                pending = pending.subarray(capacity);
                const plaintext = fragmentPrefix({
                  logicalId: item.contentId,
                  partIndex,
                  partCount,
                  totalLength: item.byteLength,
                  fullDigest,
                  fragmentOffset: partIndex * capacity,
                  fragment,
                });
                yield { kind: 'CONTENT', ownerOrdinal: 2, plaintext };
                partIndex += 1;
              }
            }
            if (bytesSeen !== item.byteLength || hasher.digest('hex') !== item.sha256) invalid();
            if (partIndex === 0 || pending.length > 0) {
              const plaintext = fragmentPrefix({
                logicalId: item.contentId,
                partIndex,
                partCount,
                totalLength: item.byteLength,
                fullDigest,
                fragmentOffset: partIndex * capacity,
                fragment: pending,
              });
              yield { kind: 'CONTENT', ownerOrdinal: 2, plaintext };
              partIndex += 1;
            }
            if (partIndex !== partCount) invalid();
          };
          for await (const frame of emit()) yield frame;
          await plan.inventory.append({
            kind: 'CONTENT',
            ownerId: 'source-evidence',
            id: item.contentId,
            totalBytes: item.byteLength,
            fullDigest: item.sha256,
            firstGlobalSequence,
            partCount,
          });
          contentBytes += item.byteLength;
          logicalItemCount += 1;
          lastContentId = item.contentId;
          const tuple = Buffer.from(canonicalJsonScj1([item.contentId, item.sha256, item.byteLength]), 'utf8');
          const tupleLength = Buffer.allocUnsafe(4);
          tupleLength.writeUInt32BE(tuple.length, 0);
          pins.update(tupleLength);
          pins.update(tuple);
          tupleLength.fill(0);
          tuple.fill(0);
          pinCount += 1;
        }
        for (const [ordinal, state] of progress.entries()) {
          const expected = owners[ordinal]!.segment.estimate;
          if (
            state.recordCount !== expected.recordCount ||
            state.contentRefCount !== expected.contentRefCount ||
            state.logicalBytes !== expected.logicalBytes ||
            state.digest.digest('hex') !== expected.recordsDigest
          )
            invalid();
        }
        if (restoreEpochCount !== 1 || restoreEpoch !== plan.cut.restoreEpoch || pinCount !== plan.cut.pinCount || pins.digest('hex') !== plan.cut.pinDigest)
          invalid();

        let previousEntry: PortableArchiveInventoryEntry | null = null;
        let chunkIndex = 0;
        let inventoryBytes = 0;
        let chunkEntries: Buffer[] = [];
        let envelope = inventoryChunkEnvelope(chunkIndex);
        let chunkByteLength = inventoryChunkBytes(envelope, chunkEntries);
        const flush = async function* (): AsyncIterable<PortableArchiveFrame> {
          const plaintext = encodeInventoryChunk(envelope, chunkEntries);
          if (plaintext.length > FRAME_MAX_BYTES || chunkIndex >= MAX_INVENTORY_CHUNKS) invalid();
          const digest = sha256(plaintext);
          inventoryBytes += plaintext.length;
          if (inventoryBytes > MAX_INVENTORY_BYTES) invalid();
          inventoryChunkDigests.push(digest);
          inventoryChunkSummaries.push({ chunkIndex, entryCount: chunkEntries.length, plaintextDigest: digest });
          for (const entry of chunkEntries) entry.fill(0);
          yield { kind: 'INVENTORY_CHUNK', ownerOrdinal: 0xffff, plaintext };
          chunkIndex += 1;
          chunkEntries = [];
          envelope = inventoryChunkEnvelope(chunkIndex);
          chunkByteLength = inventoryChunkBytes(envelope, chunkEntries);
        };
        for await (const entry of plan.inventory.entries()) {
          const encodedEntry = Buffer.from(canonicalJsonScj1(inventoryEntryScj1(entry)), 'utf8');
          if (
            !validText(entry.id, 512) ||
            !validSha256(entry.fullDigest) ||
            !validNonnegative(entry.totalBytes) ||
            !validNonnegative(entry.firstGlobalSequence) ||
            !validNonnegative(entry.partCount) ||
            entry.partCount < 1 ||
            encodedEntry.length > PORTABLE_INVENTORY_ENTRY_MAX_BYTES ||
            (previousEntry !== null && comparePortableArchiveInventoryEntries(previousEntry, entry) >= 0)
          ) {
            encodedEntry.fill(0);
            invalid();
          }
          const addedBytes = encodedEntry.length + (chunkEntries.length === 0 ? 0 : 1);
          if (chunkByteLength + addedBytes > FRAME_MAX_BYTES && chunkEntries.length > 0) {
            yield* flush();
          }
          const acceptedBytes = encodedEntry.length + (chunkEntries.length === 0 ? 0 : 1);
          if (chunkByteLength + acceptedBytes > FRAME_MAX_BYTES) {
            encodedEntry.fill(0);
            invalid();
          }
          chunkEntries.push(encodedEntry);
          chunkByteLength += acceptedBytes;
          previousEntry = entry;
        }
        if (chunkEntries.length > 0 || previousEntry === null) yield* flush();

        const root = Buffer.from(
          canonicalJsonScj1({
            archiveId,
            compatibility: {
              archiveFormatVersion: 1,
              connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              databaseSchema: plan.cut.databaseSchema,
              ownerSegmentVersions: { cognition: 1, 'data-lifecycle': 1, 'source-evidence': 1, 'user-control': 1 },
            },
            cut: {
              operationId: plan.cut.operationId,
              cutCreatedAtMs: plan.cut.cutCreatedAtMs,
              snapshotSha256: plan.cut.snapshotSha256,
              snapshotBytes: plan.cut.snapshotBytes,
              pinCount: plan.cut.pinCount,
              pinDigest: plan.cut.pinDigest,
              databaseSchema: plan.cut.databaseSchema,
              restoreEpoch: plan.cut.restoreEpoch,
            },
            exclusions: {
              agentNativeState: 'EXCLUDED',
              credentials: 'EXCLUDED',
              derivedState: 'REBUILD',
              deviceLocalState: 'EXCLUDED',
              localModelArtifacts: 'ABSENT_BY_DESIGN',
            },
            inventoryChunks: inventoryChunkSummaries,
            owners: owners.map(({ segment, digest }) => ({
              ownerId: segment.ownerId,
              ownerOrdinal: segment.ownerOrdinal,
              segmentVersion: segment.segmentVersion,
              metadataGlobalSequence: segment.ownerOrdinal,
              metadataPlaintextDigest: digest,
              recordCount: segment.estimate.recordCount,
              contentRefCount: segment.estimate.contentRefCount,
              logicalBytes: segment.estimate.logicalBytes,
            })),
            producer: plan.producer,
            schema: 'ROOT_INDEX_V1',
            totals: {
              logicalItemCount,
              contentBytes,
              ownerRecordBytes,
              framesBeforeRoot: preRootFrames,
              bytesBeforeRoot: preRootBytes,
            },
          }),
          'utf8',
        );
        if (root.length > FRAME_MAX_BYTES) invalid();
        emittedRoot = root;
        yield { kind: 'ROOT_INDEX', ownerOrdinal: 0xffff, plaintext: root };
        const eof = Buffer.from(
          canonicalJsonScj1({
            inventoryChunkDigests,
            preEofBytes: preRootBytes + 56 + root.length,
            preEofFrameCount: preRootFrames + 1,
            preEofRollingDigest: rolling.digest('hex'),
            publicHeaderDigest,
            rootIndexDigest: sha256(root),
            schema: 'EOF_V1',
          }),
          'utf8',
        );
        yield { kind: 'EOF', ownerOrdinal: 0xffff, plaintext: eof };
      })();
      return frames;
    },
  });
  if (emittedRoot === null) invalid();
  return receipt;
}
