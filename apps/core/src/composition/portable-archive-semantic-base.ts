import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { createHash } from 'node:crypto';

import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { PORTABLE_RECORD_TYPES, type PortableOwnerEstimate, type PortableOwnerRecord } from './portable-owner-records.js';

export const FRAME_MAX_BYTES = 1024 * 1024;
export const MAX_CONTENT_BYTES = 8 * 1024 * 1024 * 1024;
export const MAX_INVENTORY_CHUNKS = 2_048;
export const MAX_INVENTORY_BYTES = 2 * 1024 * 1024 * 1024;
export const PORTABLE_INVENTORY_ENTRY_MAX_BYTES = 4 * 1024;
export const INVENTORY_CHUNK_SCHEMA = 'INVENTORY_CHUNK_V1';
export const OWNER_IDS = ['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const;
const JUDGMENT_STANDARD_PROPOSAL_V2_BODY_FIELDS = [
  'applicabilityEvidenceSpanIds',
  'authorEvidenceSpanId',
  'basisRefs',
  'canonicalStatement',
  'createdAtMs',
  'payload',
  'payloadDigest',
  'portableStandardId',
  'recordVersion',
  'temporalValidity',
] as const;
const SOURCE_BODY_FIELDS = ['createdAtMs', 'lifecycleState', 'originAlias', 'sourceGeneration', 'sourceId', 'sourceKind', 'userId'] as const;

export const RECORD_BODY_FIELDS: Readonly<Record<PortableArchiveOwnerId, Readonly<Record<string, readonly string[]>>>> = Object.freeze({
  'user-control': Object.freeze({
    MODEL_PROFILE_CANDIDATE: [
      'adapterKind',
      'createdAtMs',
      'destinationJsonUtf8',
      'endpointUrl',
      'limitsJsonUtf8',
      'modelId',
      'modelRole',
      'profileId',
      'updatedAtMs',
    ],
    USER: ['createdAtMs', 'locale', 'onboardingStep', 'updatedAtMs', 'userId'],
  }),
  'data-lifecycle': Object.freeze({
    DELETION_GENERATION: ['generation', 'targetKey', 'targetType', 'updatedAtMs'],
    DELETION_TOMBSTONE: ['createdAtMs', 'generation', 'sourceGeneration', 'sourceId', 'targetKey', 'targetType', 'tombstoneId'],
    RESTORE_EPOCH: ['restoreEpoch'],
  }),
  'source-evidence': Object.freeze({
    CONTENT_META: ['byteLength', 'contentId', 'createdAtMs', 'hasPayload', 'removedAtMs', 'sha256'],
    EVIDENCE: ['createdAtMs', 'evidenceId', 'fragmentOrdinal', 'originAlias', 'role', 'sourceRevisionId'],
    EVIDENCE_SPAN: ['createdAtMs', 'endUtf8Byte', 'evidenceId', 'evidenceSpanId', 'lineEnd', 'lineStart', 'quoteSha256', 'startUtf8Byte'],
    FOLDER: ['createdAtMs', 'displayName', 'folderId', 'folderRevision', 'parentFolderId', 'updatedAtMs'],
    ORGANIZATION: ['displayName', 'folderId', 'organizationRevision', 'sourceId', 'updatedAtMs'],
    PORTABLE_ORIGIN: ['agentType', 'captureOrigin', 'fidelity', 'originAlias', 'originClass', 'readerVersion', 'sourceKind', 'surface'],
    REPRESENTATION: [
      'createdAtMs',
      'inputByteLength',
      'inputSha256',
      'outputContentId',
      'outputSha256',
      'parserId',
      'parserVersion',
      'representationId',
      'sourceRevisionId',
      'warningsJsonUtf8',
    ],
    SOURCE: SOURCE_BODY_FIELDS,
    SOURCE_REVISION: [
      'capturedAtMs',
      'committedAtMs',
      'completeness',
      'contentId',
      'deletionGenerationObserved',
      'occurredAtMs',
      'originAlias',
      'parentSourceRevisionId',
      'revisionKind',
      'revisionSeq',
      'sourceId',
      'sourceRevisionId',
    ],
  }),
  cognition: Object.freeze({
    COGNITION: ['cognitionId', 'createdAtMs', 'currentRevisionId', 'currentStatementUtf8Bytes', 'lifecycleState'],
    COLLECTION: ['authorizedByUserId', 'collectionId', 'createdAtMs', 'displayName', 'updatedAtMs'],
    COLLECTION_EDGE: ['childCollectionId', 'createdAtMs', 'parentCollectionId'],
    COLLECTION_ITEM: ['cognitionId', 'collectionId', 'createdAtMs', 'itemSeq'],
    JUDGMENT_STANDARD_PROPOSAL: [
      'canonicalStatement',
      'createdAtMs',
      'evidenceSpanId',
      'payload',
      'payloadDigest',
      'portableStandardId',
      'sourceRevisionId',
      'temporalValidity',
    ],
    RELATION: ['createdAtMs', 'explanation', 'fromRevisionId', 'lifecycleState', 'originAlias', 'relationId', 'relationType', 'toRevisionId'],
    REVISION: [
      'allowedInfluenceJsonUtf8',
      'applicabilityJsonUtf8',
      'assertionStatus',
      'cognitionId',
      'cognitionType',
      'createdAtMs',
      'effectiveFromMs',
      'expiresAtMs',
      'lifecycleState',
      'originAlias',
      'revisionId',
      'revisionNo',
      'statement',
      'temporalValidity',
      'uncertaintyF64Be',
    ],
    REVISION_EVIDENCE: ['evidenceSpanId', 'linkRole', 'ordinal', 'revisionId', 'sourceRevisionId'],
    REVISION_PARENT: ['createdAtMs', 'parentRevisionId', 'relation', 'revisionId'],
    TOPIC: ['authorizedByUserId', 'createdAtMs', 'displayName', 'originAlias', 'state', 'topicId', 'updatedAtMs'],
    TOPIC_MEMBERSHIP: ['cognitionId', 'createdAtMs', 'membershipSeq', 'topicId'],
  }),
});

const RECORD_PRIMARY_FIELDS: Readonly<Record<PortableArchiveOwnerId, Readonly<Record<string, readonly string[] | 'SINGLETON'>>>> = Object.freeze({
  'user-control': Object.freeze({ MODEL_PROFILE_CANDIDATE: ['profileId'], USER: ['userId'] }),
  'data-lifecycle': Object.freeze({
    DELETION_GENERATION: ['targetType', 'targetKey'],
    DELETION_TOMBSTONE: ['tombstoneId'],
    RESTORE_EPOCH: 'SINGLETON',
  }),
  'source-evidence': Object.freeze({
    CONTENT_META: ['contentId'],
    EVIDENCE: ['evidenceId'],
    EVIDENCE_SPAN: ['evidenceSpanId'],
    FOLDER: ['folderId'],
    ORGANIZATION: ['sourceId'],
    PORTABLE_ORIGIN: ['originAlias'],
    REPRESENTATION: ['representationId'],
    SOURCE: ['sourceId'],
    SOURCE_REVISION: ['sourceRevisionId'],
  }),
  cognition: Object.freeze({
    COGNITION: ['cognitionId'],
    COLLECTION: ['collectionId'],
    COLLECTION_EDGE: ['parentCollectionId', 'childCollectionId'],
    COLLECTION_ITEM: ['itemSeq'],
    JUDGMENT_STANDARD_PROPOSAL: ['portableStandardId'],
    RELATION: ['relationId'],
    REVISION: ['revisionId'],
    REVISION_EVIDENCE: ['revisionId', 'evidenceSpanId', 'linkRole'],
    REVISION_PARENT: ['revisionId', 'parentRevisionId', 'relation'],
    TOPIC: ['topicId'],
    TOPIC_MEMBERSHIP: ['membershipSeq'],
  }),
});

export type PortableArchiveOwnerId = (typeof OWNER_IDS)[number];

export interface PortableArchiveInventoryEntry {
  readonly kind: 'OWNER_RECORD' | 'CONTENT';
  readonly ownerId: PortableArchiveOwnerId;
  readonly id: string;
  readonly totalBytes: number;
  readonly fullDigest: string;
  readonly firstGlobalSequence: number;
  readonly partCount: number;
}

/** An operation-owned scratch journal, never a persistent product truth owner. */
export interface PortableArchiveInventoryJournal {
  append(entry: PortableArchiveInventoryEntry): Promise<void>;
  entries(): AsyncIterable<PortableArchiveInventoryEntry>;
}

/**
 * Operation-owned validation storage for cross-record relationships. It is a
 * transient index rebuilt from the encrypted record stream, never a product
 * state owner or a restore input.
 */
export interface PortableArchiveRelationshipIndex {
  put(kind: string, key: string, value: unknown): void;
  get(kind: string, key: string): unknown | undefined;
  replace(kind: string, key: string, value: unknown): void;
  entries(kind: string): Iterable<readonly [key: string, value: unknown]>;
  close(): void;
}

export interface PortableArchiveOwnerSegment {
  readonly ownerId: PortableArchiveOwnerId;
  readonly ownerOrdinal: number;
  readonly segmentVersion: 1;
  readonly criticality: 'CANONICAL_CRITICAL';
  readonly estimate: PortableOwnerEstimate;
}

export type PortableArchiveLogicalItem =
  | { readonly kind: 'OWNER_RECORD'; readonly record: PortableOwnerRecord }
  | {
      readonly kind: 'CONTENT';
      readonly contentId: string;
      readonly byteLength: number;
      readonly sha256: string;
      readonly chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
    };

export interface PortableArchiveCut {
  readonly operationId: string;
  readonly cutCreatedAtMs: number;
  readonly snapshotSha256: string;
  readonly snapshotBytes: number;
  readonly pinCount: number;
  readonly pinDigest: string;
  readonly databaseSchema: { readonly family: 'SAPILUME_GLOBAL_V1'; readonly version: number };
  readonly restoreEpoch: number;
}

export interface PortableArchiveWritePlan {
  readonly owners: readonly PortableArchiveOwnerSegment[];
  /**
   * Returns a fresh, snapshot-backed logical stream for each pass. The first
   * pass is resource admission only; the second is the one stream that ever
   * reaches the encrypted writer.
   */
  readonly items: () => AsyncIterable<PortableArchiveLogicalItem> | Iterable<PortableArchiveLogicalItem>;
  readonly inventory: PortableArchiveInventoryJournal;
  readonly producer: { readonly platform: 'darwin' | 'win32'; readonly arch: 'x64' | 'arm64' };
  readonly cut: PortableArchiveCut;
  readonly connectorVersion: typeof AGENT_CONNECTOR_CONTRACT_VERSION;
}

export class PortableArchiveSemanticError extends Error {
  readonly code = 'PORTABLE_ARCHIVE_SEMANTIC_INVALID';

  constructor() {
    super('portable archive semantic contract is invalid');
    this.name = 'PortableArchiveSemanticError';
  }
}

export function invalid(): never {
  throw new PortableArchiveSemanticError();
}

export function validText(value: string, maximum: number): boolean {
  const length = Buffer.byteLength(value, 'utf8');
  return length >= 1 && length <= maximum;
}

export function validNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

export function ownerId(ordinal: number): PortableArchiveOwnerId {
  if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= OWNER_IDS.length) invalid();
  return OWNER_IDS[ordinal]!;
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export function ownerRecordLogicalId(record: PortableOwnerRecord): string {
  const owner = Buffer.from(record.ownerId, 'utf8');
  const type = Buffer.from(record.recordType, 'utf8');
  const recordId = Buffer.from(record.recordId, 'utf8');
  if (owner.length > 0xffff || type.length > 0xffff || recordId.length > 0xffff) invalid();
  const bytes = Buffer.allocUnsafe(6 + owner.length + type.length + recordId.length);
  bytes.writeUInt16BE(owner.length, 0);
  owner.copy(bytes, 2);
  bytes.writeUInt16BE(type.length, 2 + owner.length);
  type.copy(bytes, 4 + owner.length);
  bytes.writeUInt16BE(recordId.length, 4 + owner.length + type.length);
  recordId.copy(bytes, 6 + owner.length + type.length);
  return createHash('sha256').update(bytes).digest('base64url');
}

export function recordPrimaryKeyScj1(owner: PortableArchiveOwnerId, recordType: string, body: Record<string, unknown>): Buffer {
  const primary = RECORD_PRIMARY_FIELDS[owner][recordType];
  if (primary === undefined) invalid();
  const tuple = primary === 'SINGLETON' ? ['singleton'] : primary.map((field) => body[field]);
  return Buffer.from(canonicalJsonScj1(tuple), 'utf8');
}

export function recordIdFromBody(owner: PortableArchiveOwnerId, recordType: string, body: Record<string, unknown>): string {
  const primaryBytes = recordPrimaryKeyScj1(owner, recordType, body);
  const ownerBytes = Buffer.from(owner, 'utf8');
  const typeBytes = Buffer.from(recordType, 'utf8');
  const domain = Buffer.from('sapilume-owner-record-id/v1\0', 'ascii');
  const bytes = Buffer.allocUnsafe(domain.length + 4 + ownerBytes.length + 4 + typeBytes.length + 4 + primaryBytes.length);
  let offset = 0;
  domain.copy(bytes, offset);
  offset += domain.length;
  bytes.writeUInt32BE(ownerBytes.length, offset);
  offset += 4;
  ownerBytes.copy(bytes, offset);
  offset += ownerBytes.length;
  bytes.writeUInt32BE(typeBytes.length, offset);
  offset += 4;
  typeBytes.copy(bytes, offset);
  offset += typeBytes.length;
  bytes.writeUInt32BE(primaryBytes.length, offset);
  offset += 4;
  primaryBytes.copy(bytes, offset);
  return createHash('sha256').update(bytes).digest('base64url');
}

export function comparePortableArchiveInventoryEntries(left: PortableArchiveInventoryEntry, right: PortableArchiveInventoryEntry): number {
  const ownerDelta = OWNER_IDS.indexOf(left.ownerId) - OWNER_IDS.indexOf(right.ownerId);
  if (ownerDelta !== 0) return ownerDelta;
  const kindDelta = (left.kind === 'OWNER_RECORD' ? 0 : 1) - (right.kind === 'OWNER_RECORD' ? 0 : 1);
  return kindDelta !== 0 ? kindDelta : Buffer.compare(Buffer.from(left.id), Buffer.from(right.id));
}

export interface RecordOrder {
  readonly recordType: string;
  readonly primaryKeyScj1: Buffer;
}

export function assertRecordOrder(previous: RecordOrder | null, recordType: string, primaryKeyScj1: Buffer): RecordOrder {
  if (previous !== null) {
    const typeOrder = Buffer.compare(Buffer.from(recordType, 'utf8'), Buffer.from(previous.recordType, 'utf8'));
    if (typeOrder < 0 || (typeOrder === 0 && Buffer.compare(primaryKeyScj1, previous.primaryKeyScj1) <= 0)) invalid();
  }
  return { recordType, primaryKeyScj1: Buffer.from(primaryKeyScj1) };
}

export function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join('\0') !== [...keys].sort().join('\0')) invalid();
  return object;
}

export function parseScj1(bytes: Buffer): unknown {
  try {
    return parseCanonicalJsonScj1(bytes, () => new PortableArchiveSemanticError());
  } catch {
    return invalid();
  }
}

export function stringValue(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !validText(value, maximum)) invalid();
  return value;
}

export function numberValue(value: unknown): number {
  if (!validNonnegative(value)) invalid();
  return value;
}

export function decodeOwnerRecord(
  bytes: Buffer,
  ownerOrdinal: number,
): {
  readonly recordId: string;
  readonly recordType: string;
  readonly ordinal: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly primaryKeyScj1: Buffer;
  readonly contentRefs: readonly string[];
  readonly contentMeta: {
    readonly contentId: string;
    readonly sha256: string;
    readonly byteLength: number;
    readonly hasPayload: boolean;
  } | null;
} {
  let parsed: unknown;
  try {
    parsed = parseCanonicalJsonScj1(bytes, () => new PortableArchiveSemanticError(), {
      maximumBytes: 16 * 1024 * 1024,
    });
  } catch {
    invalid();
  }
  const object = exactObject(parsed, ['body', 'ordinal', 'ownerId', 'recordId', 'recordType', 'schema', 'segmentVersion']);
  const id = ownerId(ownerOrdinal);
  if (
    object.schema !== 'OWNER_RECORD_V1' ||
    object.ownerId !== id ||
    object.segmentVersion !== 1 ||
    typeof object.recordType !== 'string' ||
    !PORTABLE_RECORD_TYPES[id].includes(object.recordType) ||
    typeof object.recordId !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/u.test(object.recordId)
  )
    invalid();
  const fields =
    id === 'source-evidence' &&
    object.recordType === 'SOURCE' &&
    object.body !== null &&
    typeof object.body === 'object' &&
    !Array.isArray(object.body) &&
    (object.body as Record<string, unknown>).sourceKind === 'WEB'
      ? [...SOURCE_BODY_FIELDS, 'webProvenance']
      : id === 'source-evidence' &&
          object.recordType === 'SOURCE' &&
          object.body !== null &&
          typeof object.body === 'object' &&
          !Array.isArray(object.body) &&
          (object.body as Record<string, unknown>).sourceKind === 'CAPABILITY_OUTPUT'
        ? [...SOURCE_BODY_FIELDS, 'capabilityProvenance']
        : id === 'cognition' &&
            object.recordType === 'JUDGMENT_STANDARD_PROPOSAL' &&
            object.body !== null &&
            typeof object.body === 'object' &&
            !Array.isArray(object.body) &&
            (object.body as Record<string, unknown>).recordVersion === 2
          ? JUDGMENT_STANDARD_PROPOSAL_V2_BODY_FIELDS
          : RECORD_BODY_FIELDS[id][object.recordType];
  if (fields === undefined) invalid();
  const body = exactObject(object.body, fields);
  const primaryKeyScj1 = recordPrimaryKeyScj1(id, object.recordType, body);
  if (recordIdFromBody(id, object.recordType, body) !== object.recordId) invalid();
  let contentRefs: readonly string[] = [];
  let contentMeta: { contentId: string; sha256: string; byteLength: number; hasPayload: boolean } | null = null;
  if (id === 'source-evidence' && object.recordType === 'SOURCE_REVISION' && body.contentId !== null) {
    contentRefs = [stringValue(body.contentId, 512)];
  }
  if (id === 'source-evidence' && object.recordType === 'REPRESENTATION') {
    contentRefs = [stringValue(body.outputContentId, 512)];
  }
  if (id === 'source-evidence' && object.recordType === 'CONTENT_META') {
    const contentId = stringValue(body.contentId, 512);
    if (
      typeof body.hasPayload !== 'boolean' ||
      !validSha256(body.sha256) ||
      !validNonnegative(body.byteLength) ||
      body.hasPayload !== (body.removedAtMs === null)
    )
      invalid();
    contentMeta = { contentId, sha256: body.sha256, byteLength: body.byteLength, hasPayload: body.hasPayload };
  }
  return {
    recordId: object.recordId,
    recordType: object.recordType,
    ordinal: numberValue(object.ordinal),
    body,
    primaryKeyScj1,
    contentRefs,
    contentMeta,
  };
}

export function nullableText(value: unknown, maximum: number): string | null {
  return value === null ? null : stringValue(value, maximum);
}

export function nullableNumber(value: unknown): number | null {
  return value === null ? null : numberValue(value);
}

export function oneOf(value: unknown, choices: readonly string[]): string {
  if (typeof value !== 'string' || !choices.includes(value)) invalid();
  return value;
}

export function aliasValue(value: unknown): string {
  const alias = stringValue(value, 43);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(alias)) invalid();
  return alias;
}

export function jsonText(value: unknown): string {
  const text = stringValue(value, 16 * 1024 * 1024);
  try {
    JSON.parse(text);
  } catch {
    invalid();
  }
  return text;
}
