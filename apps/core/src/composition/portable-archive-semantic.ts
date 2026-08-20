import { createHash } from 'node:crypto';

import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  CognitionTypeSchema,
  TemporalValiditySchema,
} from '../modules/cognition/cognition-domain-contract.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { PORTABLE_RECORD_TYPES, type PortableOwnerEstimate, type PortableOwnerRecord } from './portable-owner-records.js';

export const FRAME_MAX_BYTES = 1024 * 1024;
export const MAX_CONTENT_BYTES = 8 * 1024 * 1024 * 1024;
export const MAX_INVENTORY_CHUNKS = 2_048;
export const MAX_INVENTORY_BYTES = 2 * 1024 * 1024 * 1024;
export const PORTABLE_INVENTORY_ENTRY_MAX_BYTES = 4 * 1024;
export const INVENTORY_CHUNK_SCHEMA = 'INVENTORY_CHUNK_V1';
export const OWNER_IDS = ['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const;

export const RECORD_BODY_FIELDS: Readonly<Record<PortableArchiveOwnerId, Readonly<Record<string, readonly string[]>>>> = Object.freeze({
  'user-control': Object.freeze({
    MODEL_PROFILE_CANDIDATE: ['adapterKind', 'createdAtMs', 'destinationJsonUtf8', 'endpointUrl', 'limitsJsonUtf8', 'modelId', 'modelRole', 'profileId', 'updatedAtMs'],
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
    REPRESENTATION: ['createdAtMs', 'inputByteLength', 'inputSha256', 'outputContentId', 'outputSha256', 'parserId', 'parserVersion', 'representationId', 'sourceRevisionId', 'warningsJsonUtf8'],
    SOURCE: ['createdAtMs', 'lifecycleState', 'originAlias', 'sourceGeneration', 'sourceId', 'sourceKind', 'userId'],
    SOURCE_REVISION: ['capturedAtMs', 'committedAtMs', 'completeness', 'contentId', 'deletionGenerationObserved', 'occurredAtMs', 'originAlias', 'parentSourceRevisionId', 'revisionKind', 'revisionSeq', 'sourceId', 'sourceRevisionId'],
  }),
  cognition: Object.freeze({
    COGNITION: ['cognitionId', 'createdAtMs', 'currentRevisionId', 'currentStatementUtf8Bytes', 'lifecycleState'],
    COLLECTION: ['authorizedByUserId', 'collectionId', 'createdAtMs', 'displayName', 'updatedAtMs'],
    COLLECTION_EDGE: ['childCollectionId', 'createdAtMs', 'parentCollectionId'],
    COLLECTION_ITEM: ['cognitionId', 'collectionId', 'createdAtMs', 'itemSeq'],
    RELATION: ['createdAtMs', 'explanation', 'fromRevisionId', 'lifecycleState', 'originAlias', 'relationId', 'relationType', 'toRevisionId'],
    REVISION: ['allowedInfluenceJsonUtf8', 'applicabilityJsonUtf8', 'assertionStatus', 'cognitionId', 'cognitionType', 'createdAtMs', 'effectiveFromMs', 'expiresAtMs', 'lifecycleState', 'originAlias', 'revisionId', 'revisionNo', 'statement', 'temporalValidity', 'uncertaintyF64Be'],
    REVISION_EVIDENCE: ['evidenceSpanId', 'linkRole', 'ordinal', 'revisionId', 'sourceRevisionId'],
    REVISION_PARENT: ['createdAtMs', 'parentRevisionId', 'relation', 'revisionId'],
    TOPIC: ['authorizedByUserId', 'createdAtMs', 'displayName', 'originAlias', 'state', 'topicId', 'updatedAtMs'],
    TOPIC_MEMBERSHIP: ['cognitionId', 'createdAtMs', 'membershipSeq', 'topicId'],
  }),
});

const RECORD_PRIMARY_FIELDS: Readonly<Record<PortableArchiveOwnerId, Readonly<Record<string, readonly string[] | 'SINGLETON'>>>> = Object.freeze({
  'user-control': Object.freeze({ MODEL_PROFILE_CANDIDATE: ['profileId'], USER: ['userId'] }),
  'data-lifecycle': Object.freeze({ DELETION_GENERATION: ['targetType', 'targetKey'], DELETION_TOMBSTONE: ['tombstoneId'], RESTORE_EPOCH: 'SINGLETON' }),
  'source-evidence': Object.freeze({
    CONTENT_META: ['contentId'], EVIDENCE: ['evidenceId'], EVIDENCE_SPAN: ['evidenceSpanId'], FOLDER: ['folderId'],
    ORGANIZATION: ['sourceId'], PORTABLE_ORIGIN: ['originAlias'], REPRESENTATION: ['representationId'], SOURCE: ['sourceId'],
    SOURCE_REVISION: ['sourceRevisionId'],
  }),
  cognition: Object.freeze({
    COGNITION: ['cognitionId'], COLLECTION: ['collectionId'], COLLECTION_EDGE: ['parentCollectionId', 'childCollectionId'],
    COLLECTION_ITEM: ['itemSeq'], RELATION: ['relationId'], REVISION: ['revisionId'],
    REVISION_EVIDENCE: ['revisionId', 'evidenceSpanId', 'linkRole'], REVISION_PARENT: ['revisionId', 'parentRevisionId', 'relation'],
    TOPIC: ['topicId'], TOPIC_MEMBERSHIP: ['membershipSeq'],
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
  readonly connectorVersion: 14;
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
  domain.copy(bytes, offset); offset += domain.length;
  bytes.writeUInt32BE(ownerBytes.length, offset); offset += 4;
  ownerBytes.copy(bytes, offset); offset += ownerBytes.length;
  bytes.writeUInt32BE(typeBytes.length, offset); offset += 4;
  typeBytes.copy(bytes, offset); offset += typeBytes.length;
  bytes.writeUInt32BE(primaryBytes.length, offset); offset += 4;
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

export function decodeOwnerRecord(bytes: Buffer, ownerOrdinal: number): {
  readonly recordId: string;
  readonly recordType: string;
  readonly ordinal: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly primaryKeyScj1: Buffer;
  readonly contentRefs: readonly string[];
  readonly contentMeta: { readonly contentId: string; readonly sha256: string; readonly byteLength: number; readonly hasPayload: boolean } | null;
} {
  let parsed: unknown;
  try {
    parsed = parseCanonicalJsonScj1(
      bytes,
      () => new PortableArchiveSemanticError(),
      { maximumBytes: 16 * 1024 * 1024 },
    );
  } catch {
    invalid();
  }
  const object = exactObject(parsed, ['body', 'ordinal', 'ownerId', 'recordId', 'recordType', 'schema', 'segmentVersion']);
  const id = ownerId(ownerOrdinal);
  if (object.schema !== 'OWNER_RECORD_V1' || object.ownerId !== id || object.segmentVersion !== 1
    || typeof object.recordType !== 'string' || !PORTABLE_RECORD_TYPES[id].includes(object.recordType)
    || typeof object.recordId !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(object.recordId)) invalid();
  const fields = RECORD_BODY_FIELDS[id][object.recordType];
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
    if (typeof body.hasPayload !== 'boolean' || !validSha256(body.sha256) || !validNonnegative(body.byteLength)
      || (body.hasPayload !== (body.removedAtMs === null))) invalid();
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

function nullableText(value: unknown, maximum: number): string | null {
  return value === null ? null : stringValue(value, maximum);
}

function nullableNumber(value: unknown): number | null {
  return value === null ? null : numberValue(value);
}

function oneOf(value: unknown, choices: readonly string[]): string {
  if (typeof value !== 'string' || !choices.includes(value)) invalid();
  return value;
}

function aliasValue(value: unknown): string {
  const alias = stringValue(value, 43);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(alias)) invalid();
  return alias;
}

function jsonText(value: unknown): string {
  const text = stringValue(value, 16 * 1024 * 1024);
  try {
    JSON.parse(text);
  } catch {
    invalid();
  }
  return text;
}

type OriginClass = 'AGENT' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'COGNITION_DERIVATION';
type SourceKind = 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND';

interface PortableOriginRelation {
  readonly originClass: OriginClass;
  readonly sourceKind: SourceKind | null;
}

interface PortableSourceRelation {
  readonly userId: string;
  readonly sourceGeneration: number;
  readonly originAlias: string;
  readonly sourceKind: SourceKind;
}

interface PortableSourceRevisionRelation {
  readonly sourceId: string;
  readonly parentSourceRevisionId: string | null;
  readonly contentId: string | null;
  readonly originAlias: string;
  readonly revisionSeq: number;
}

class PortableArchiveRelationshipMap<T> {
  constructor(
    private readonly index: PortableArchiveRelationshipIndex,
    private readonly kind: string,
  ) {}

  has(key: string): boolean {
    return this.index.get(this.kind, key) !== undefined;
  }

  get(key: string): T | undefined {
    return this.index.get(this.kind, key) as T | undefined;
  }

  set(key: string, value: T): void {
    this.index.put(this.kind, key, value);
  }

  replace(key: string, value: T): void {
    this.index.replace(this.kind, key, value);
  }

  *values(): IterableIterator<T> {
    for (const [, value] of this.index.entries(this.kind)) yield value as T;
  }

  *entries(): IterableIterator<[string, T]> {
    for (const [key, value] of this.index.entries(this.kind)) yield [key, value as T];
  }

  *[Symbol.iterator](): IterableIterator<[string, T]> {
    yield* this.entries();
  }
}

class PortableArchiveRelationshipList<T> {
  private count = 0;

  constructor(
    private readonly index: PortableArchiveRelationshipIndex,
    private readonly kind: string,
  ) {}

  push(value: T): void {
    const key = String(this.count).padStart(9, '0');
    this.index.put(this.kind, key, value);
    this.count += 1;
  }

  *values(): IterableIterator<T> {
    for (const [, value] of this.index.entries(this.kind)) yield value as T;
  }

  *[Symbol.iterator](): IterableIterator<T> {
    yield* this.values();
  }
}

/**
 * Cross-owner archive facts. It is rebuilt from encrypted records by both
 * writer and reader; it never owns product state or persists outside one run.
 */
export class PortableArchiveRelationships {
  private userId: string | null = null;
  private restoreEpochValue: number | null = null;
  private readonly deletionGenerations: PortableArchiveRelationshipMap<number>;
  private readonly tombstones: PortableArchiveRelationshipList<{ readonly sourceId: string; readonly sourceGeneration: number; readonly generation: number }>;
  private readonly origins: PortableArchiveRelationshipMap<PortableOriginRelation>;
  private readonly sources: PortableArchiveRelationshipMap<PortableSourceRelation>;
  private readonly sourceRevisions: PortableArchiveRelationshipMap<PortableSourceRevisionRelation>;
  private readonly sourceRevisionSequences: PortableArchiveRelationshipMap<true>;
  private readonly sourceRevisionSummaries: PortableArchiveRelationshipMap<{ readonly count: number; readonly maximum: number }>;
  private readonly representations: PortableArchiveRelationshipMap<{ readonly sourceRevisionId: string; readonly outputContentId: string }>;
  private readonly evidence: PortableArchiveRelationshipMap<{ readonly sourceRevisionId: string; readonly originAlias: string }>;
  private readonly evidenceSpans: PortableArchiveRelationshipMap<string>;
  private readonly folders: PortableArchiveRelationshipMap<string | null>;
  private readonly organizations: PortableArchiveRelationshipMap<string | null>;
  private readonly cognitions: PortableArchiveRelationshipMap<string | null>;
  private readonly revisions: PortableArchiveRelationshipMap<{ readonly cognitionId: string; readonly originAlias: string }>;
  private readonly revisionParents: PortableArchiveRelationshipList<{ readonly revisionId: string; readonly parentRevisionId: string }>;
  private readonly revisionEvidence: PortableArchiveRelationshipList<{ readonly revisionId: string; readonly evidenceSpanId: string; readonly sourceRevisionId: string }>;
  private readonly relations: PortableArchiveRelationshipList<{ readonly fromRevisionId: string; readonly toRevisionId: string; readonly originAlias: string }>;
  private readonly topics: PortableArchiveRelationshipMap<{ readonly authorizedByUserId: string | null; readonly originAlias: string | null }>;
  private readonly topicMemberships: PortableArchiveRelationshipList<{ readonly topicId: string; readonly cognitionId: string }>;
  private readonly collections: PortableArchiveRelationshipMap<string>;
  private readonly collectionItems: PortableArchiveRelationshipList<{ readonly collectionId: string; readonly cognitionId: string }>;
  private readonly collectionEdges: PortableArchiveRelationshipList<{ readonly parentCollectionId: string; readonly childCollectionId: string }>;
  private readonly contentMetadata: PortableArchiveRelationshipMap<{ readonly sha256: string; readonly byteLength: number; readonly hasPayload: boolean; readonly seen: boolean }>;

  constructor(index: PortableArchiveRelationshipIndex) {
    this.deletionGenerations = new PortableArchiveRelationshipMap(index, 'deletion-generations');
    this.tombstones = new PortableArchiveRelationshipList(index, 'tombstones');
    this.origins = new PortableArchiveRelationshipMap(index, 'origins');
    this.sources = new PortableArchiveRelationshipMap(index, 'sources');
    this.sourceRevisions = new PortableArchiveRelationshipMap(index, 'source-revisions');
    this.sourceRevisionSequences = new PortableArchiveRelationshipMap(index, 'source-revision-sequences');
    this.sourceRevisionSummaries = new PortableArchiveRelationshipMap(index, 'source-revision-summaries');
    this.representations = new PortableArchiveRelationshipMap(index, 'representations');
    this.evidence = new PortableArchiveRelationshipMap(index, 'evidence');
    this.evidenceSpans = new PortableArchiveRelationshipMap(index, 'evidence-spans');
    this.folders = new PortableArchiveRelationshipMap(index, 'folders');
    this.organizations = new PortableArchiveRelationshipMap(index, 'organizations');
    this.cognitions = new PortableArchiveRelationshipMap(index, 'cognitions');
    this.revisions = new PortableArchiveRelationshipMap(index, 'revisions');
    this.revisionParents = new PortableArchiveRelationshipList(index, 'revision-parents');
    this.revisionEvidence = new PortableArchiveRelationshipList(index, 'revision-evidence');
    this.relations = new PortableArchiveRelationshipList(index, 'relations');
    this.topics = new PortableArchiveRelationshipMap(index, 'topics');
    this.topicMemberships = new PortableArchiveRelationshipList(index, 'topic-memberships');
    this.collections = new PortableArchiveRelationshipMap(index, 'collections');
    this.collectionItems = new PortableArchiveRelationshipList(index, 'collection-items');
    this.collectionEdges = new PortableArchiveRelationshipList(index, 'collection-edges');
    this.contentMetadata = new PortableArchiveRelationshipMap(index, 'content-metadata');
  }

  observe(owner: PortableArchiveOwnerId, recordType: string, body: Readonly<Record<string, unknown>>): void {
    if (owner === 'user-control') {
      if (recordType === 'USER') {
        const userId = stringValue(body.userId, 512);
        const locale = body.locale;
        const onboardingStep = oneOf(body.onboardingStep, ['bookmark', 'language', 'done']);
        if ((locale !== null && locale !== 'zh' && locale !== 'en') || !validNonnegative(numberValue(body.createdAtMs))
          || !validNonnegative(numberValue(body.updatedAtMs)) || (onboardingStep === 'done') !== (locale !== null)
          || this.userId !== null) invalid();
        this.userId = userId;
        return;
      }
      if (recordType === 'MODEL_PROFILE_CANDIDATE') {
        stringValue(body.profileId, 512);
        oneOf(body.modelRole, ['LLM', 'EMBEDDING', 'RERANKER']);
        if (body.adapterKind !== 'OPENAI_COMPATIBLE') invalid();
        stringValue(body.endpointUrl, 4096); stringValue(body.modelId, 4096);
        jsonText(body.destinationJsonUtf8); jsonText(body.limitsJsonUtf8);
        numberValue(body.createdAtMs); numberValue(body.updatedAtMs);
        return;
      }
      invalid();
    }
    if (owner === 'data-lifecycle') {
      if (recordType === 'RESTORE_EPOCH') {
        if (this.restoreEpochValue !== null) invalid();
        this.restoreEpochValue = numberValue(body.restoreEpoch);
        return;
      }
      if (recordType === 'DELETION_GENERATION') {
        const targetType = oneOf(body.targetType, ['source', 'USER']);
        const targetKey = stringValue(body.targetKey, 512);
        const generation = numberValue(body.generation);
        numberValue(body.updatedAtMs);
        const key = `${targetType}\0${targetKey}`;
        if (this.deletionGenerations.has(key)) invalid();
        this.deletionGenerations.set(key, generation);
        return;
      }
      if (recordType === 'DELETION_TOMBSTONE') {
        if (body.targetType !== 'source') invalid();
        const sourceId = stringValue(body.sourceId, 512);
        if (body.targetKey !== sourceId) invalid();
        this.tombstones.push({ sourceId, sourceGeneration: numberValue(body.sourceGeneration), generation: numberValue(body.generation) });
        stringValue(body.tombstoneId, 512); numberValue(body.createdAtMs);
        return;
      }
      invalid();
    }
    if (owner === 'source-evidence') {
      if (recordType === 'PORTABLE_ORIGIN') {
        const alias = aliasValue(body.originAlias);
        const originClass = oneOf(body.originClass, ['AGENT', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'COGNITION_DERIVATION']) as OriginClass;
        const sourceKind = body.sourceKind === null ? null : oneOf(body.sourceKind, ['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND']) as SourceKind;
        const agentType = nullableText(body.agentType, 128);
        const surface = nullableText(body.surface, 200);
        const readerVersion = nullableNumber(body.readerVersion);
        const captureOrigin = body.captureOrigin === null ? null : oneOf(body.captureOrigin, ['LIVE', 'HISTORY_BACKFILL', 'MIXED']);
        const fidelity = oneOf(body.fidelity, ['LIVE_CAPTURE', 'UNMAPPED_CURRENT_SCHEMA', 'CANONICAL']);
        if (this.origins.has(alias)) invalid();
        if (originClass === 'AGENT') {
          if (sourceKind !== 'AGENT_CONVERSATION' || agentType === null || captureOrigin === null
            || (captureOrigin === 'LIVE' && (surface !== null || readerVersion !== null || fidelity !== 'LIVE_CAPTURE'))
            || (captureOrigin !== 'LIVE' && (surface === null || readerVersion === null || readerVersion < 1 || fidelity !== 'UNMAPPED_CURRENT_SCHEMA'))) invalid();
        } else if (originClass === 'COGNITION_DERIVATION') {
          if (sourceKind !== null || agentType !== null || surface !== null || readerVersion !== null || captureOrigin !== null || fidelity !== 'CANONICAL') invalid();
        } else if (sourceKind !== originClass || agentType !== null || surface !== null || readerVersion !== null || captureOrigin !== null || fidelity !== 'CANONICAL') {
          invalid();
        }
        this.origins.set(alias, { originClass, sourceKind });
        return;
      }
      if (recordType === 'CONTENT_META') {
        stringValue(body.contentId, 512); if (typeof body.hasPayload !== 'boolean' || !validSha256(body.sha256) || !validNonnegative(numberValue(body.byteLength))
          || !validNonnegative(numberValue(body.createdAtMs)) || nullableNumber(body.removedAtMs) === null !== (body.hasPayload === true)) invalid();
        return;
      }
      if (recordType === 'SOURCE') {
        const sourceId = stringValue(body.sourceId, 512);
        const relation: PortableSourceRelation = {
          userId: stringValue(body.userId, 512),
          sourceGeneration: numberValue(body.sourceGeneration),
          originAlias: aliasValue(body.originAlias),
          sourceKind: oneOf(body.sourceKind, ['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND']) as SourceKind,
        };
        if (relation.sourceGeneration < 1 || !['ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED'].includes(String(body.lifecycleState))
          || !validNonnegative(numberValue(body.createdAtMs)) || this.sources.has(sourceId)) invalid();
        this.sources.set(sourceId, relation);
        return;
      }
      if (recordType === 'SOURCE_REVISION') {
        const id = stringValue(body.sourceRevisionId, 512);
        const sourceId = stringValue(body.sourceId, 512);
        const revisionSeq = numberValue(body.revisionSeq);
        const sequenceKey = canonicalJsonScj1([sourceId, revisionSeq]);
        if (this.sourceRevisions.has(id) || this.sourceRevisionSequences.has(sequenceKey) || revisionSeq < 1
          || !['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED', 'FILE_IMPORTED', 'VERIFIED_OBSERVATION_RECORDED', 'USER_COMMAND_RECORDED'].includes(String(body.revisionKind))
          || !['COMPLETE', 'PARTIAL'].includes(String(body.completeness)) || !validNonnegative(numberValue(body.deletionGenerationObserved))
          || nullableNumber(body.occurredAtMs) === undefined || nullableNumber(body.capturedAtMs) === undefined || !validNonnegative(numberValue(body.committedAtMs))) invalid();
        this.sourceRevisions.set(id, {
          sourceId, parentSourceRevisionId: nullableText(body.parentSourceRevisionId, 512), contentId: nullableText(body.contentId, 512),
          originAlias: aliasValue(body.originAlias), revisionSeq,
        });
        this.sourceRevisionSequences.set(sequenceKey, true);
        const summary = this.sourceRevisionSummaries.get(sourceId) ?? { count: 0, maximum: 0 };
        const next = { count: summary.count + 1, maximum: Math.max(summary.maximum, revisionSeq) };
        if (summary.count === 0) this.sourceRevisionSummaries.set(sourceId, next);
        else this.sourceRevisionSummaries.replace(sourceId, next);
        return;
      }
      if (recordType === 'REPRESENTATION') {
        const id = stringValue(body.representationId, 512);
        if (this.representations.has(id) || numberValue(body.parserVersion) < 1 || !validNonnegative(numberValue(body.inputByteLength))
          || !validSha256(body.inputSha256) || !validSha256(body.outputSha256) || !validNonnegative(numberValue(body.createdAtMs))) invalid();
        stringValue(body.parserId, 512); jsonText(body.warningsJsonUtf8);
        this.representations.set(id, { sourceRevisionId: stringValue(body.sourceRevisionId, 512), outputContentId: stringValue(body.outputContentId, 512) });
        return;
      }
      if (recordType === 'EVIDENCE') {
        const id = stringValue(body.evidenceId, 512);
        if (this.evidence.has(id) || !['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND'].includes(String(body.role))
          || !validNonnegative(numberValue(body.fragmentOrdinal)) || !validNonnegative(numberValue(body.createdAtMs))) invalid();
        this.evidence.set(id, { sourceRevisionId: stringValue(body.sourceRevisionId, 512), originAlias: aliasValue(body.originAlias) });
        return;
      }
      if (recordType === 'EVIDENCE_SPAN') {
        const id = stringValue(body.evidenceSpanId, 512);
        const start = numberValue(body.startUtf8Byte); const end = numberValue(body.endUtf8Byte);
        const lineStart = nullableNumber(body.lineStart); const lineEnd = nullableNumber(body.lineEnd);
        if (this.evidenceSpans.has(id) || end <= start || !validSha256(body.quoteSha256) || !validNonnegative(numberValue(body.createdAtMs))
          || (lineStart === null) !== (lineEnd === null) || (lineStart !== null && (lineStart < 1 || lineEnd! < lineStart))) invalid();
        this.evidenceSpans.set(id, stringValue(body.evidenceId, 512));
        return;
      }
      if (recordType === 'FOLDER') {
        const id = stringValue(body.folderId, 512);
        if (this.folders.has(id) || nullableText(body.parentFolderId, 512) === id || !validText(stringValue(body.displayName, 512), 512)
          || numberValue(body.folderRevision) < 1 || !validNonnegative(numberValue(body.createdAtMs)) || !validNonnegative(numberValue(body.updatedAtMs))) invalid();
        this.folders.set(id, nullableText(body.parentFolderId, 512));
        return;
      }
      if (recordType === 'ORGANIZATION') {
        const sourceId = stringValue(body.sourceId, 512);
        if (this.organizations.has(sourceId) || nullableText(body.displayName, 512) === '' || numberValue(body.organizationRevision) < 1 || !validNonnegative(numberValue(body.updatedAtMs))) invalid();
        this.organizations.set(sourceId, nullableText(body.folderId, 512));
        return;
      }
      invalid();
    }
    if (owner === 'cognition') {
      if (recordType === 'COGNITION') {
        const id = stringValue(body.cognitionId, 512);
        const currentRevisionId = nullableText(body.currentRevisionId, 512);
        const bytes = nullableNumber(body.currentStatementUtf8Bytes);
        if (this.cognitions.has(id) || !['ACTIVE', 'WITHDRAWN'].includes(String(body.lifecycleState)) || !validNonnegative(numberValue(body.createdAtMs))
          || (currentRevisionId === null) !== (bytes === null) || (bytes !== null && bytes < 1)) invalid();
        this.cognitions.set(id, currentRevisionId);
        return;
      }
      if (recordType === 'REVISION') {
        const id = stringValue(body.revisionId, 512);
        if (this.revisions.has(id) || numberValue(body.revisionNo) < 1 || !validText(stringValue(body.statement, 16 * 1024 * 1024), 16 * 1024 * 1024)
          || !['ACTIVE', 'RETRACTED'].includes(String(body.lifecycleState)) || !['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED'].includes(String(body.assertionStatus))
          || nullableNumber(body.effectiveFromMs) === undefined || nullableNumber(body.expiresAtMs) === undefined || !validNonnegative(numberValue(body.createdAtMs))) invalid();
        if (!CognitionTypeSchema.safeParse(body.cognitionType).success) invalid();
        const applicability = JSON.parse(jsonText(body.applicabilityJsonUtf8));
        const allowedInfluence = JSON.parse(jsonText(body.allowedInfluenceJsonUtf8));
        if (!ApplicabilityProfileSchema.safeParse(applicability).success
          || !AllowedInfluenceSchema.array().min(1).safeParse(allowedInfluence).success) invalid();
        const temporalKind = oneOf(body.temporalValidity, ['STANDING', 'EFFECTIVE_FROM', 'EXPIRES_AT', 'EFFECTIVE_DURING']);
        const effectiveFromMs = nullableNumber(body.effectiveFromMs);
        const expiresAtMs = nullableNumber(body.expiresAtMs);
        const temporalValidity = temporalKind === 'STANDING' ? { kind: temporalKind }
          : temporalKind === 'EFFECTIVE_FROM' ? { kind: temporalKind, effectiveFromMs }
          : temporalKind === 'EXPIRES_AT' ? { kind: temporalKind, expiresAtMs }
          : { kind: temporalKind, effectiveFromMs, expiresAtMs };
        if (!TemporalValiditySchema.safeParse(temporalValidity).success) invalid();
        const uncertainty = Buffer.from(stringValue(body.uncertaintyF64Be, 11), 'base64url');
        if (uncertainty.length !== 8 || !Number.isFinite(uncertainty.readDoubleBE(0)) || uncertainty.readDoubleBE(0) < 0 || uncertainty.readDoubleBE(0) > 1) invalid();
        this.revisions.set(id, { cognitionId: stringValue(body.cognitionId, 512), originAlias: aliasValue(body.originAlias) });
        return;
      }
      if (recordType === 'REVISION_PARENT') {
        this.revisionParents.push({ revisionId: stringValue(body.revisionId, 512), parentRevisionId: stringValue(body.parentRevisionId, 512) });
        oneOf(body.relation, ['REVISES', 'MERGES', 'RETRACTS']); numberValue(body.createdAtMs); return;
      }
      if (recordType === 'REVISION_EVIDENCE') {
        this.revisionEvidence.push({ revisionId: stringValue(body.revisionId, 512), evidenceSpanId: stringValue(body.evidenceSpanId, 512), sourceRevisionId: stringValue(body.sourceRevisionId, 512) });
        oneOf(body.linkRole, ['BASIS', 'COMMENT', 'CONTEXT', 'RELATION']); numberValue(body.ordinal); return;
      }
      if (recordType === 'RELATION') {
        stringValue(body.relationId, 512); oneOf(body.relationType, ['SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED']);
        const fromRevisionId = stringValue(body.fromRevisionId, 512);
        const toRevisionId = stringValue(body.toRevisionId, 512);
        if (!['ACTIVE', 'HISTORICAL'].includes(String(body.lifecycleState)) || !validNonnegative(numberValue(body.createdAtMs))) invalid();
        if (fromRevisionId === toRevisionId) invalid();
        nullableText(body.explanation, 16 * 1024 * 1024);
        this.relations.push({ fromRevisionId, toRevisionId, originAlias: aliasValue(body.originAlias) });
        return;
      }
      if (recordType === 'TOPIC') {
        const id = stringValue(body.topicId, 512);
        if (this.topics.has(id) || !['SUGGESTED', 'CONFIRMED', 'CORRECTED'].includes(String(body.state)) || !validNonnegative(numberValue(body.createdAtMs)) || !validNonnegative(numberValue(body.updatedAtMs))) invalid();
        this.topics.set(id, { authorizedByUserId: nullableText(body.authorizedByUserId, 512), originAlias: body.originAlias === null ? null : aliasValue(body.originAlias) });
        stringValue(body.displayName, 512); return;
      }
      if (recordType === 'TOPIC_MEMBERSHIP') {
        this.topicMemberships.push({ topicId: stringValue(body.topicId, 512), cognitionId: stringValue(body.cognitionId, 512) }); numberValue(body.membershipSeq); numberValue(body.createdAtMs); return;
      }
      if (recordType === 'COLLECTION') {
        const id = stringValue(body.collectionId, 512);
        if (this.collections.has(id)) invalid();
        this.collections.set(id, stringValue(body.authorizedByUserId, 512)); stringValue(body.displayName, 512); numberValue(body.createdAtMs); numberValue(body.updatedAtMs); return;
      }
      if (recordType === 'COLLECTION_ITEM') {
        this.collectionItems.push({ collectionId: stringValue(body.collectionId, 512), cognitionId: stringValue(body.cognitionId, 512) }); numberValue(body.itemSeq); numberValue(body.createdAtMs); return;
      }
      if (recordType === 'COLLECTION_EDGE') {
        this.collectionEdges.push({ parentCollectionId: stringValue(body.parentCollectionId, 512), childCollectionId: stringValue(body.childCollectionId, 512) }); numberValue(body.createdAtMs); return;
      }
      invalid();
    }
    invalid();
  }

  restoreEpoch(): number {
    if (this.restoreEpochValue === null) invalid();
    return this.restoreEpochValue;
  }

  observeContentMetadata(content: { readonly contentId: string; readonly sha256: string; readonly byteLength: number; readonly hasPayload: boolean } | null): void {
    if (content === null) return;
    if (this.contentMetadata.has(content.contentId)) invalid();
    this.contentMetadata.set(content.contentId, { ...content, seen: false });
  }

  hasContentMetadata(contentId: string): boolean {
    return this.contentMetadata.has(contentId);
  }

  assertContent(contentId: string, sha256: string, byteLength: number): void {
    const metadata = this.contentMetadata.get(contentId);
    if (metadata === undefined || !metadata.hasPayload || metadata.seen || metadata.sha256 !== sha256 || metadata.byteLength !== byteLength) invalid();
  }

  markContentSeen(contentId: string): void {
    const metadata = this.contentMetadata.get(contentId);
    if (metadata === undefined || metadata.seen) invalid();
    this.contentMetadata.replace(contentId, { ...metadata, seen: true });
  }

  finish(): void {
    if (this.userId === null || this.restoreEpochValue === null) invalid();
    for (const [target, generation] of this.deletionGenerations) {
      if (!validNonnegative(generation)) invalid();
      const [targetType, targetKey] = target.split('\0');
      if (targetKey === undefined || (targetType === 'USER' && targetKey !== this.userId) || (targetType === 'source' && !this.sources.has(targetKey))) invalid();
    }
    for (const tombstone of this.tombstones) {
      const source = this.sources.get(tombstone.sourceId);
      if (source === undefined || source.sourceGeneration !== tombstone.sourceGeneration || this.deletionGenerations.get(`source\0${tombstone.sourceId}`) !== tombstone.generation) invalid();
    }
    for (const [sourceId, source] of this.sources) {
      const origin = this.origins.get(source.originAlias);
      const revisionSummary = this.sourceRevisionSummaries.get(sourceId);
      if (source.userId !== this.userId || origin === undefined || origin.sourceKind !== source.sourceKind
        || (source.sourceKind === 'AGENT_CONVERSATION' ? origin.originClass !== 'AGENT' : origin.originClass !== source.sourceKind)
        || (revisionSummary !== undefined && revisionSummary.count !== revisionSummary.maximum)) invalid();
    }
    for (const revision of this.sourceRevisions.values()) {
      const source = this.sources.get(revision.sourceId);
      const parent = revision.parentSourceRevisionId === null ? null : this.sourceRevisions.get(revision.parentSourceRevisionId);
      if (source === undefined || (parent !== null && (parent === undefined || parent.sourceId !== revision.sourceId
          || parent.revisionSeq >= revision.revisionSeq))
        || (revision.revisionSeq === 1) !== (revision.parentSourceRevisionId === null)
        || revision.originAlias !== source?.originAlias || (revision.contentId !== null && !this.contentMetadata.has(revision.contentId))) invalid();
    }
    for (const representation of this.representations.values()) if (!this.sourceRevisions.has(representation.sourceRevisionId) || !this.contentMetadata.has(representation.outputContentId)) invalid();
    for (const evidence of this.evidence.values()) {
      const revision = this.sourceRevisions.get(evidence.sourceRevisionId);
      if (revision === undefined || evidence.originAlias !== this.sources.get(revision.sourceId)?.originAlias) invalid();
    }
    for (const evidenceId of this.evidenceSpans.values()) if (!this.evidence.has(evidenceId)) invalid();
    for (const parent of this.folders.values()) if (parent !== null && !this.folders.has(parent)) invalid();
    for (const [sourceId, folderId] of this.organizations) if (!this.sources.has(sourceId) || (folderId !== null && !this.folders.has(folderId))) invalid();
    for (const [cognitionId, currentRevisionId] of this.cognitions) if (currentRevisionId !== null && this.revisions.get(currentRevisionId)?.cognitionId !== cognitionId) invalid();
    for (const revision of this.revisions.values()) if (!this.cognitions.has(revision.cognitionId) || this.origins.get(revision.originAlias)?.originClass !== 'COGNITION_DERIVATION') invalid();
    for (const parent of this.revisionParents) if (!this.revisions.has(parent.revisionId) || !this.revisions.has(parent.parentRevisionId)) invalid();
    for (const link of this.revisionEvidence) {
      const evidenceId = this.evidenceSpans.get(link.evidenceSpanId);
      if (!this.revisions.has(link.revisionId) || !this.sourceRevisions.has(link.sourceRevisionId)
        || evidenceId === undefined || this.evidence.get(evidenceId)?.sourceRevisionId !== link.sourceRevisionId) invalid();
    }
    for (const relation of this.relations) if (!this.revisions.has(relation.fromRevisionId) || !this.revisions.has(relation.toRevisionId) || this.origins.get(relation.originAlias)?.originClass !== 'COGNITION_DERIVATION') invalid();
    for (const topic of this.topics.values()) if ((topic.authorizedByUserId !== null && topic.authorizedByUserId !== this.userId) || (topic.originAlias !== null && this.origins.get(topic.originAlias)?.originClass !== 'COGNITION_DERIVATION')) invalid();
    for (const member of this.topicMemberships) if (!this.topics.has(member.topicId) || !this.cognitions.has(member.cognitionId)) invalid();
    for (const ownerId of this.collections.values()) if (ownerId !== this.userId) invalid();
    for (const item of this.collectionItems) if (!this.collections.has(item.collectionId) || !this.cognitions.has(item.cognitionId)) invalid();
    for (const edge of this.collectionEdges) if (edge.parentCollectionId === edge.childCollectionId || !this.collections.has(edge.parentCollectionId) || !this.collections.has(edge.childCollectionId)) invalid();
    for (const metadata of this.contentMetadata.values()) if (metadata.hasPayload !== metadata.seen) invalid();
  }
}
