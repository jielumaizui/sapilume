import { createHash } from 'node:crypto';
import type { CognitionPortableExportReadPort } from '../modules/cognition/portable-export-contract.js';
import type { DataLifecyclePortableExportReadPort } from '../modules/data-lifecycle/portable-export-contract.js';
import type { SourceEvidencePortableExportReadPort } from '../modules/source-evidence/portable-export-contract.js';
import type { UserControlPortableExportReadPort } from '../modules/user-control/portable-export-contract.js';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../modules/data-lifecycle/portable-archive-limits.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { PortableExportOriginFact, PortableExportOrigins } from './portable-export-origins.js';

export const PORTABLE_OWNER_IDS = ['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const;
const PORTABLE_OWNER_RECORD_MAX_BYTES = 16 * 1024 * 1024;

export type PortableOwnerId = (typeof PORTABLE_OWNER_IDS)[number];

export const PORTABLE_RECORD_TYPES: Readonly<Record<PortableOwnerId, readonly string[]>> = Object.freeze({
  'user-control': Object.freeze(['MODEL_PROFILE_CANDIDATE', 'USER']),
  'data-lifecycle': Object.freeze(['DELETION_GENERATION', 'DELETION_TOMBSTONE', 'RESTORE_EPOCH']),
  'source-evidence': Object.freeze([
    'CONTENT_META',
    'EVIDENCE',
    'EVIDENCE_SPAN',
    'FOLDER',
    'ORGANIZATION',
    'PORTABLE_ORIGIN',
    'REPRESENTATION',
    'SOURCE',
    'SOURCE_REVISION',
  ]),
  cognition: Object.freeze([
    'COGNITION',
    'COLLECTION',
    'COLLECTION_EDGE',
    'COLLECTION_ITEM',
    'JUDGMENT_STANDARD_PROPOSAL',
    'RELATION',
    'REVISION',
    'REVISION_EVIDENCE',
    'REVISION_PARENT',
    'TOPIC',
    'TOPIC_MEMBERSHIP',
  ]),
});

export interface PortableOwnerRecord {
  readonly ownerId: PortableOwnerId;
  readonly ownerOrdinal: number;
  readonly recordType: string;
  readonly recordId: string;
  readonly ordinal: number;
  readonly primaryKeyScj1: Buffer;
  readonly body: Readonly<Record<string, unknown>>;
  readonly bytes: Buffer;
  readonly contentRefs: readonly string[];
}

export interface PortableOwnerEstimate {
  readonly recordCount: number;
  readonly contentRefCount: number;
  readonly logicalBytes: number;
  readonly recordsDigest: string;
  readonly recordTypes: readonly string[];
}

export class PortableOwnerRecordError extends Error {
  constructor() {
    super('PORTABLE_OWNER_RECORD_INVALID');
    this.name = 'PortableOwnerRecordError';
  }
}

function invalid(): never {
  throw new PortableOwnerRecordError();
}

function ownerOrdinal(ownerId: PortableOwnerId): number {
  const ordinal = PORTABLE_OWNER_IDS.indexOf(ownerId);
  if (ordinal < 0) invalid();
  return ordinal;
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function digestRecordId(ownerId: PortableOwnerId, recordType: string, primaryKeyScj1: Buffer): string {
  const domain = Buffer.from('sapilume-owner-record-id/v1\0', 'ascii');
  const owner = Buffer.from(ownerId, 'utf8');
  const type = Buffer.from(recordType, 'utf8');
  if (owner.length === 0 || owner.length > 128 || type.length === 0 || type.length > 128) invalid();
  const bytes = Buffer.allocUnsafe(domain.length + 4 + owner.length + 4 + type.length + 4 + primaryKeyScj1.length);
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
  bytes.writeUInt32BE(primaryKeyScj1.length, offset);
  offset += 4;
  primaryKeyScj1.copy(bytes, offset);
  return createHash('sha256').update(bytes).digest('base64url');
}

interface PortableRecordDefinition {
  readonly recordType: string;
  readonly primaryKey: unknown;
  readonly body: Readonly<Record<string, unknown>>;
  readonly contentRefs: readonly string[];
}

function definition(
  recordType: string,
  primaryKey: unknown,
  body: Readonly<Record<string, unknown>>,
  contentRefs: readonly string[] = [],
): PortableRecordDefinition {
  return { recordType, primaryKey, body, contentRefs };
}

function ownerRecordJson(record: Pick<PortableOwnerRecord, 'body' | 'ordinal' | 'ownerId' | 'recordId' | 'recordType'>): string {
  // The envelope has one fixed SCJ1 key order; only the arbitrary body needs key sorting.
  const body = canonicalJsonScj1({ body: record.body });
  return (
    `${body.slice(0, -1)},"ordinal":${canonicalJsonScj1(record.ordinal)},` +
    `"ownerId":${canonicalJsonScj1(record.ownerId)},"recordId":${canonicalJsonScj1(record.recordId)},` +
    `"recordType":${canonicalJsonScj1(record.recordType)},"schema":"OWNER_RECORD_V1","segmentVersion":1}`
  );
}

function serializeRecord(
  ownerId: PortableOwnerId,
  ordinal: number,
  value: PortableRecordDefinition,
  primaryKeyScj1: Buffer,
): {
  readonly recordId: string;
  readonly json: string;
} {
  try {
    const recordId = digestRecordId(ownerId, value.recordType, primaryKeyScj1);
    const json = ownerRecordJson({ body: value.body, ordinal, ownerId, recordId, recordType: value.recordType });
    if (recordId.length !== 43) invalid();
    return { recordId, json };
  } catch (error) {
    if (error instanceof PortableOwnerRecordError) throw error;
    return invalid();
  }
}

function materialize(ownerId: PortableOwnerId, ordinal: number, value: PortableRecordDefinition, primaryKeyScj1: Buffer): PortableOwnerRecord {
  const { recordId, json } = serializeRecord(ownerId, ordinal, value, primaryKeyScj1);
  try {
    const bytes = Buffer.from(json, 'utf8');
    if (bytes.length === 0 || bytes.length > PORTABLE_OWNER_RECORD_MAX_BYTES) invalid();
    return Object.freeze({
      ownerId,
      ownerOrdinal: ownerOrdinal(ownerId),
      recordType: value.recordType,
      recordId,
      ordinal,
      primaryKeyScj1,
      body: value.body,
      bytes,
      contentRefs: Object.freeze([...value.contentRefs]),
    });
  } catch (error) {
    if (error instanceof PortableOwnerRecordError) throw error;
    return invalid();
  }
}

function* orderedDefinitions(
  ownerId: PortableOwnerId,
  definitions: Iterable<PortableRecordDefinition>,
): Iterable<{
  readonly value: PortableRecordDefinition;
  readonly primaryKeyScj1: Buffer;
  readonly ordinal: number;
}> {
  let ordinal = 0;
  let previousType: string | null = null;
  let previousPrimaryKey: Buffer | null = null;
  for (const value of definitions) {
    if (!PORTABLE_RECORD_TYPES[ownerId].includes(value.recordType)) invalid();
    const primaryKeyScj1 = Buffer.from(canonicalJsonScj1(value.primaryKey), 'utf8');
    if (
      (previousType !== null && compareUtf8(value.recordType, previousType) < 0) ||
      (previousType === value.recordType && previousPrimaryKey !== null && Buffer.compare(primaryKeyScj1, previousPrimaryKey) <= 0)
    )
      invalid();
    previousType = value.recordType;
    previousPrimaryKey = primaryKeyScj1;
    if (!Number.isSafeInteger(ordinal + 1) || ordinal + 1 > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) invalid();
    yield { value, primaryKeyScj1, ordinal };
    ordinal += 1;
  }
}

function* ordered(ownerId: PortableOwnerId, definitions: Iterable<PortableRecordDefinition>): Iterable<PortableOwnerRecord> {
  for (const { value, primaryKeyScj1, ordinal } of orderedDefinitions(ownerId, definitions)) {
    yield materialize(ownerId, ordinal, value, primaryKeyScj1);
  }
}

function requireSourceAlias(origins: PortableExportOrigins, sourceId: string): string {
  try {
    return origins.sourceAlias(sourceId);
  } catch {
    return invalid();
  }
}

function requireCognitionAlias(origins: PortableExportOrigins, kind: 'REVISION' | 'RELATION' | 'TOPIC', primaryId: string): string {
  const alias = origins.cognitionAlias(kind, primaryId);
  return alias ?? invalid();
}

function uncertaintyF64Be(value: number): string {
  if (!Number.isFinite(value) || value < 0 || value > 1) invalid();
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeDoubleBE(value, 0);
  return bytes.toString('base64url');
}

function* userControlDefinitions(port: UserControlPortableExportReadPort): Iterable<PortableRecordDefinition> {
  for (const profile of port.modelProfileCandidates()) {
    yield definition('MODEL_PROFILE_CANDIDATE', [profile.profileId], {
      adapterKind: profile.adapterKind,
      createdAtMs: profile.createdAtMs,
      destinationJsonUtf8: profile.destinationJsonUtf8,
      endpointUrl: profile.endpointUrl,
      limitsJsonUtf8: profile.limitsJsonUtf8,
      modelId: profile.modelId,
      modelRole: profile.modelRole,
      profileId: profile.profileId,
      updatedAtMs: profile.updatedAtMs,
    });
  }
  const user = port.user();
  yield definition('USER', [user.userId], {
    createdAtMs: user.createdAtMs,
    locale: user.locale,
    onboardingStep: user.onboardingStep,
    updatedAtMs: user.updatedAtMs,
    userId: user.userId,
  });
}

function* userControlOriginFacts(port: UserControlPortableExportReadPort): Iterable<PortableExportOriginFact> {
  for (const registration of port.agentRegistrationFacts()) {
    yield {
      ownerId: 'user-control',
      key: `AGENT_REGISTRATION\0${registration.agentRegistrationId}`,
      kind: 'AGENT_REGISTRATION',
      agentRegistrationId: registration.agentRegistrationId,
      agentType: registration.agentType,
    };
  }
  const user = port.user();
  yield { ownerId: 'user-control', key: `USER\0${user.userId}`, kind: 'USER', userId: user.userId };
}

function* dataLifecycleDefinitions(port: DataLifecyclePortableExportReadPort): Iterable<PortableRecordDefinition> {
  for (const generation of port.deletionGenerations('record')) {
    yield definition('DELETION_GENERATION', [generation.targetType, generation.targetKey], {
      generation: generation.generation,
      targetKey: generation.targetKey,
      targetType: generation.targetType,
      updatedAtMs: generation.updatedAtMs,
    });
  }
  for (const tombstone of port.deletionTombstones('record')) {
    yield definition('DELETION_TOMBSTONE', [tombstone.tombstoneId], {
      createdAtMs: tombstone.createdAtMs,
      generation: tombstone.generation,
      sourceGeneration: tombstone.sourceGeneration,
      sourceId: tombstone.sourceId,
      targetKey: tombstone.targetKey,
      targetType: tombstone.targetType,
      tombstoneId: tombstone.tombstoneId,
    });
  }
  const epoch = port.restoreEpoch();
  yield definition('RESTORE_EPOCH', ['singleton'], { restoreEpoch: epoch.restoreEpoch });
}

function* dataLifecycleOriginFacts(port: DataLifecyclePortableExportReadPort): Iterable<PortableExportOriginFact> {
  for (const generation of port.deletionGenerations('key')) {
    yield {
      ownerId: 'data-lifecycle',
      key: `DELETION_GENERATION\0${generation.targetType}\0${generation.targetKey}`,
      kind: 'DELETION_GENERATION',
      generation,
    };
  }
  for (const tombstone of port.deletionTombstones('key')) {
    yield {
      ownerId: 'data-lifecycle',
      key: `DELETION_TOMBSTONE\0${tombstone.tombstoneId}`,
      kind: 'DELETION_TOMBSTONE',
      tombstone,
    };
  }
}

function* sourceEvidenceDefinitions(port: SourceEvidencePortableExportReadPort, origins: PortableExportOrigins): Iterable<PortableRecordDefinition> {
  for (const content of port.contentMetadata('record')) {
    yield definition('CONTENT_META', [content.contentId], {
      byteLength: content.byteLength,
      contentId: content.contentId,
      createdAtMs: content.createdAtMs,
      hasPayload: content.hasPayload,
      removedAtMs: content.removedAtMs,
      sha256: content.sha256,
    });
  }
  for (const evidence of port.evidence()) {
    yield definition('EVIDENCE', [evidence.evidenceId], {
      createdAtMs: evidence.createdAtMs,
      evidenceId: evidence.evidenceId,
      fragmentOrdinal: evidence.fragmentOrdinal,
      originAlias: requireSourceAlias(origins, evidence.sourceId),
      role: evidence.role,
      sourceRevisionId: evidence.sourceRevisionId,
    });
  }
  for (const span of port.evidenceSpans()) {
    yield definition('EVIDENCE_SPAN', [span.evidenceSpanId], {
      createdAtMs: span.createdAtMs,
      endUtf8Byte: span.endUtf8Byte,
      evidenceId: span.evidenceId,
      evidenceSpanId: span.evidenceSpanId,
      lineEnd: span.lineEnd,
      lineStart: span.lineStart,
      quoteSha256: span.quoteSha256,
      startUtf8Byte: span.startUtf8Byte,
    });
  }
  for (const folder of port.folders()) {
    yield definition('FOLDER', [folder.folderId], {
      createdAtMs: folder.createdAtMs,
      displayName: folder.displayName,
      folderId: folder.folderId,
      folderRevision: folder.folderRevision,
      parentFolderId: folder.parentFolderId,
      updatedAtMs: folder.updatedAtMs,
    });
  }
  for (const organization of port.organizations()) {
    yield definition('ORGANIZATION', [organization.sourceId], {
      displayName: organization.displayName,
      folderId: organization.folderId,
      organizationRevision: organization.organizationRevision,
      sourceId: organization.sourceId,
      updatedAtMs: organization.updatedAtMs,
    });
  }
  for (const descriptor of origins.descriptors()) {
    yield definition('PORTABLE_ORIGIN', [descriptor.originAlias], {
      agentType: descriptor.agentType,
      captureOrigin: descriptor.captureOrigin,
      fidelity: descriptor.fidelity,
      originAlias: descriptor.originAlias,
      originClass: descriptor.originClass,
      readerVersion: descriptor.readerVersion,
      sourceKind: descriptor.sourceKind,
      surface: descriptor.surface,
    });
  }
  for (const representation of port.representations()) {
    yield definition(
      'REPRESENTATION',
      [representation.representationId],
      {
        createdAtMs: representation.createdAtMs,
        inputByteLength: representation.inputByteLength,
        inputSha256: representation.inputSha256,
        outputContentId: representation.outputContentId,
        outputSha256: representation.outputSha256,
        parserId: representation.parserId,
        parserVersion: representation.parserVersion,
        representationId: representation.representationId,
        sourceRevisionId: representation.sourceRevisionId,
        warningsJsonUtf8: representation.warningsJsonUtf8,
      },
      [representation.outputContentId],
    );
  }
  for (const source of port.sources()) {
    if (source.sourceKind === 'WEB' && source.webProvenance === undefined) invalid();
    if (source.sourceKind === 'CAPABILITY_OUTPUT' && source.capabilityProvenance === undefined) invalid();
    yield definition('SOURCE', [source.sourceId], {
      createdAtMs: source.createdAtMs,
      lifecycleState: source.lifecycleState,
      originAlias: requireSourceAlias(origins, source.sourceId),
      sourceGeneration: source.sourceGeneration,
      sourceId: source.sourceId,
      sourceKind: source.sourceKind,
      userId: source.userId,
      ...(source.sourceKind === 'WEB' ? { webProvenance: source.webProvenance } : {}),
      ...(source.sourceKind === 'CAPABILITY_OUTPUT' ? { capabilityProvenance: source.capabilityProvenance } : {}),
    });
  }
  for (const revision of port.revisions()) {
    yield definition(
      'SOURCE_REVISION',
      [revision.sourceRevisionId],
      {
        capturedAtMs: revision.capturedAtMs,
        committedAtMs: revision.committedAtMs,
        completeness: revision.completeness,
        contentId: revision.contentId,
        deletionGenerationObserved: revision.deletionGenerationObserved,
        occurredAtMs: revision.occurredAtMs,
        originAlias: requireSourceAlias(origins, revision.sourceId),
        parentSourceRevisionId: revision.parentSourceRevisionId,
        revisionKind: revision.revisionKind,
        revisionSeq: revision.revisionSeq,
        sourceId: revision.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
      },
      revision.contentId === null ? [] : [revision.contentId],
    );
  }
}

function* sourceEvidenceOriginFacts(port: SourceEvidencePortableExportReadPort): Iterable<PortableExportOriginFact> {
  for (const source of port.originFacts()) {
    yield { ownerId: 'source-evidence', key: `SOURCE\0${source.sourceId}`, kind: 'SOURCE', source };
  }
}

function* cognitionDefinitions(port: CognitionPortableExportReadPort, origins: PortableExportOrigins): Iterable<PortableRecordDefinition> {
  for (const cognition of port.cognitions()) {
    yield definition('COGNITION', [cognition.cognitionId], {
      cognitionId: cognition.cognitionId,
      createdAtMs: cognition.createdAtMs,
      currentRevisionId: cognition.currentRevisionId,
      currentStatementUtf8Bytes: cognition.currentStatementUtf8Bytes,
      lifecycleState: cognition.lifecycleState,
    });
  }
  for (const collection of port.collections()) {
    yield definition('COLLECTION', [collection.collectionId], {
      authorizedByUserId: collection.authorizedByUserId,
      collectionId: collection.collectionId,
      createdAtMs: collection.createdAtMs,
      displayName: collection.displayName,
      updatedAtMs: collection.updatedAtMs,
    });
  }
  for (const edge of port.collectionEdges()) {
    yield definition('COLLECTION_EDGE', [edge.parentCollectionId, edge.childCollectionId], {
      childCollectionId: edge.childCollectionId,
      createdAtMs: edge.createdAtMs,
      parentCollectionId: edge.parentCollectionId,
    });
  }
  for (const item of port.collectionItems()) {
    yield definition('COLLECTION_ITEM', [item.itemSeq], {
      cognitionId: item.cognitionId,
      collectionId: item.collectionId,
      createdAtMs: item.createdAtMs,
      itemSeq: item.itemSeq,
    });
  }
  for (const proposal of port.judgmentStandardProposals()) {
    yield definition('JUDGMENT_STANDARD_PROPOSAL', [proposal.portableStandardId], {
      applicabilityEvidenceSpanIds: proposal.applicabilityEvidenceSpanIds,
      authorEvidenceSpanId: proposal.authorEvidenceSpanId,
      basisRefs: proposal.basisRefs,
      canonicalStatement: proposal.canonicalStatement,
      createdAtMs: proposal.createdAtMs,
      payload: proposal.payload,
      payloadDigest: proposal.payloadDigest,
      portableStandardId: proposal.portableStandardId,
      recordVersion: 2,
      temporalValidity: proposal.temporalValidity,
    });
  }
  for (const relation of port.relations()) {
    yield definition('RELATION', [relation.relationId], {
      createdAtMs: relation.createdAtMs,
      explanation: relation.explanation,
      fromRevisionId: relation.fromRevisionId,
      lifecycleState: relation.lifecycleState,
      originAlias: requireCognitionAlias(origins, 'RELATION', relation.relationId),
      relationId: relation.relationId,
      relationType: relation.relationType,
      toRevisionId: relation.toRevisionId,
    });
  }
  for (const revision of port.revisions()) {
    yield definition('REVISION', [revision.revisionId], {
      allowedInfluenceJsonUtf8: revision.allowedInfluenceJsonUtf8,
      applicabilityJsonUtf8: revision.applicabilityJsonUtf8,
      assertionStatus: revision.assertionStatus,
      cognitionId: revision.cognitionId,
      cognitionType: revision.cognitionType,
      createdAtMs: revision.createdAtMs,
      effectiveFromMs: revision.effectiveFromMs,
      expiresAtMs: revision.expiresAtMs,
      lifecycleState: revision.lifecycleState,
      originAlias: requireCognitionAlias(origins, 'REVISION', revision.revisionId),
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      statement: revision.statement,
      temporalValidity: revision.temporalValidity,
      uncertaintyF64Be: uncertaintyF64Be(revision.uncertainty),
    });
  }
  for (const evidence of port.revisionEvidence()) {
    yield definition('REVISION_EVIDENCE', [evidence.revisionId, evidence.evidenceSpanId, evidence.linkRole], {
      evidenceSpanId: evidence.evidenceSpanId,
      linkRole: evidence.linkRole,
      ordinal: evidence.ordinal,
      revisionId: evidence.revisionId,
      sourceRevisionId: evidence.sourceRevisionId,
    });
  }
  for (const parent of port.revisionParents()) {
    yield definition('REVISION_PARENT', [parent.revisionId, parent.parentRevisionId, parent.relation], {
      createdAtMs: parent.createdAtMs,
      parentRevisionId: parent.parentRevisionId,
      relation: parent.relation,
      revisionId: parent.revisionId,
    });
  }
  for (const topic of port.topics()) {
    const originAlias = origins.cognitionAlias('TOPIC', topic.topicId);
    if ((originAlias !== null) !== topic.requiresOriginAlias) invalid();
    yield definition('TOPIC', [topic.topicId], {
      authorizedByUserId: topic.authorizedByUserId,
      createdAtMs: topic.createdAtMs,
      displayName: topic.displayName,
      originAlias,
      state: topic.state,
      topicId: topic.topicId,
      updatedAtMs: topic.updatedAtMs,
    });
  }
  for (const membership of port.topicMemberships()) {
    yield definition('TOPIC_MEMBERSHIP', [membership.membershipSeq], {
      cognitionId: membership.cognitionId,
      createdAtMs: membership.createdAtMs,
      membershipSeq: membership.membershipSeq,
      topicId: membership.topicId,
    });
  }
}

function* cognitionOriginFacts(port: CognitionPortableExportReadPort): Iterable<PortableExportOriginFact> {
  for (const cognition of port.originFacts()) {
    yield {
      ownerId: 'cognition',
      key: `${cognition.originKind}\0${cognition.primaryId}`,
      kind: 'COGNITION',
      cognition,
    };
  }
}

export interface PortableOwnerExportSources {
  readonly userControl: UserControlPortableExportReadPort;
  readonly dataLifecycle: DataLifecyclePortableExportReadPort;
  readonly sourceEvidence: SourceEvidencePortableExportReadPort;
  readonly cognition: CognitionPortableExportReadPort;
}

export interface PortableOwnerRestoreRecord {
  readonly ownerId: PortableOwnerId;
  readonly ownerOrdinal: number;
  readonly recordId: string;
  readonly recordType: string;
  readonly ordinal: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly primaryKeyScj1: Buffer;
  readonly contentRefs: readonly string[];
}

export interface PortableOwnerRestoreWritePort {
  readonly ownerId: PortableOwnerId;
  writeRecord(record: PortableOwnerRestoreRecord): void | Promise<void>;
}

export interface PortableContentRestoreWritePort {
  readonly ownerId: 'source-evidence';
  beginContent(contentId: string, byteLength: number, sha256: string): void | Promise<void>;
  writeContent(chunk: Uint8Array): void | Promise<void>;
  finishContent(): void | Promise<void>;
}

export interface PortableOwnerCodec {
  readonly ownerId: PortableOwnerId;
  readonly ownerOrdinal: number;
  readonly segmentVersion: 1;
  readonly criticality: 'CANONICAL_CRITICAL';
  readonly writeCompatibility: 1;
  readonly readCompatibility: readonly [1];
  collectOriginFacts(sources: PortableOwnerExportSources): Iterable<PortableExportOriginFact>;
  estimate(sources: PortableOwnerExportSources, origins: PortableExportOrigins): PortableOwnerEstimate;
  roundTripEstimate(sources: PortableOwnerExportSources, origins: PortableExportOrigins): PortableOwnerEstimate;
  records(sources: PortableOwnerExportSources, origins: PortableExportOrigins): Iterable<PortableOwnerRecord>;
  restore(target: PortableOwnerRestoreWritePort, record: PortableOwnerRestoreRecord): void | Promise<void>;
}

/**
 * Canonical restore-equivalence projection. A restore advances its local epoch,
 * so the protocol-local RESTORE_EPOCH value is normalized without changing the
 * persisted record or any other owner field.
 */
export function portableRoundTripRecordBytes(record: Pick<PortableOwnerRecord, 'body' | 'ordinal' | 'ownerId' | 'recordId' | 'recordType'>): Buffer {
  const body = record.ownerId === 'data-lifecycle' && record.recordType === 'RESTORE_EPOCH' ? Object.freeze({ ...record.body, restoreEpoch: 0 }) : record.body;
  try {
    return Buffer.from(
      ownerRecordJson({ body, ordinal: record.ordinal, ownerId: record.ownerId, recordId: record.recordId, recordType: record.recordType }),
      'utf8',
    );
  } catch {
    return invalid();
  }
}

function estimateRoundTripRecords(ownerId: PortableOwnerId, records: Iterable<PortableOwnerRecord>): PortableOwnerEstimate {
  const hash = createHash('sha256');
  let recordCount = 0;
  let contentRefCount = 0;
  let logicalBytes = 0;
  for (const record of records) {
    const bytes = portableRoundTripRecordBytes(record);
    const length = Buffer.allocUnsafe(4);
    try {
      length.writeUInt32BE(bytes.length, 0);
      hash.update(length);
      hash.update(bytes);
      recordCount += 1;
      contentRefCount += record.contentRefs.length;
      logicalBytes += bytes.length;
      if (!Number.isSafeInteger(recordCount) || !Number.isSafeInteger(contentRefCount) || !Number.isSafeInteger(logicalBytes)) invalid();
    } finally {
      length.fill(0);
      bytes.fill(0);
    }
  }
  return Object.freeze({
    recordCount,
    contentRefCount,
    logicalBytes,
    recordsDigest: hash.digest('hex'),
    recordTypes: PORTABLE_RECORD_TYPES[ownerId],
  });
}

function estimateDefinitions(ownerId: PortableOwnerId, definitions: Iterable<PortableRecordDefinition>): PortableOwnerEstimate {
  const hash = createHash('sha256');
  const length = Buffer.allocUnsafe(4);
  let recordCount = 0;
  let contentRefCount = 0;
  let logicalBytes = 0;
  for (const { value, primaryKeyScj1, ordinal } of orderedDefinitions(ownerId, definitions)) {
    const { json } = serializeRecord(ownerId, ordinal, value, primaryKeyScj1);
    const byteLength = Buffer.byteLength(json, 'utf8');
    if (byteLength === 0 || byteLength > PORTABLE_OWNER_RECORD_MAX_BYTES) invalid();
    length.writeUInt32BE(byteLength, 0);
    hash.update(length);
    hash.update(json, 'utf8');
    recordCount += 1;
    contentRefCount += value.contentRefs.length;
    logicalBytes += byteLength;
    if (!Number.isSafeInteger(recordCount) || !Number.isSafeInteger(contentRefCount) || !Number.isSafeInteger(logicalBytes)) invalid();
  }
  length.fill(0);
  return Object.freeze({
    recordCount,
    contentRefCount,
    logicalBytes,
    recordsDigest: hash.digest('hex'),
    recordTypes: PORTABLE_RECORD_TYPES[ownerId],
  });
}

function codec(input: {
  readonly ownerId: PortableOwnerId;
  readonly definitions: (sources: PortableOwnerExportSources, origins: PortableExportOrigins) => Iterable<PortableRecordDefinition>;
  readonly originFacts: (sources: PortableOwnerExportSources) => Iterable<PortableExportOriginFact>;
}): PortableOwnerCodec {
  const { ownerId } = input;
  return Object.freeze({
    ownerId,
    ownerOrdinal: ownerOrdinal(ownerId),
    segmentVersion: 1 as const,
    criticality: 'CANONICAL_CRITICAL' as const,
    writeCompatibility: 1 as const,
    readCompatibility: Object.freeze([1] as const),
    collectOriginFacts(sources: PortableOwnerExportSources): Iterable<PortableExportOriginFact> {
      return input.originFacts(sources);
    },
    estimate(sources: PortableOwnerExportSources, origins: PortableExportOrigins): PortableOwnerEstimate {
      return estimateDefinitions(ownerId, input.definitions(sources, origins));
    },
    roundTripEstimate(sources: PortableOwnerExportSources, origins: PortableExportOrigins): PortableOwnerEstimate {
      return estimateRoundTripRecords(ownerId, ordered(ownerId, input.definitions(sources, origins)));
    },
    records(sources: PortableOwnerExportSources, origins: PortableExportOrigins): Iterable<PortableOwnerRecord> {
      return ordered(ownerId, input.definitions(sources, origins));
    },
    restore(target: PortableOwnerRestoreWritePort, record: PortableOwnerRestoreRecord): void | Promise<void> {
      if (
        target.ownerId !== ownerId ||
        record.ownerId !== ownerId ||
        record.ownerOrdinal !== ownerOrdinal(ownerId) ||
        !PORTABLE_RECORD_TYPES[ownerId].includes(record.recordType)
      )
        invalid();
      return target.writeRecord(record);
    },
  });
}

/** The one four-owner round-trip registry; no export-only or restore-only registry exists. */
export function createPortableOwnerCodecs(): readonly PortableOwnerCodec[] {
  const codecs = [
    codec({
      ownerId: 'user-control',
      definitions: (sources) => userControlDefinitions(sources.userControl),
      originFacts: (sources) => userControlOriginFacts(sources.userControl),
    }),
    codec({
      ownerId: 'data-lifecycle',
      definitions: (sources) => dataLifecycleDefinitions(sources.dataLifecycle),
      originFacts: (sources) => dataLifecycleOriginFacts(sources.dataLifecycle),
    }),
    codec({
      ownerId: 'source-evidence',
      definitions: (sources, origins) => sourceEvidenceDefinitions(sources.sourceEvidence, origins),
      originFacts: (sources) => sourceEvidenceOriginFacts(sources.sourceEvidence),
    }),
    codec({
      ownerId: 'cognition',
      definitions: (sources, origins) => cognitionDefinitions(sources.cognition, origins),
      originFacts: (sources) => cognitionOriginFacts(sources.cognition),
    }),
  ] as const;
  const seen = new Set<string>();
  for (const entry of codecs) {
    const key = `${entry.ownerId}\0${entry.segmentVersion}`;
    if (seen.has(key) || entry.ownerOrdinal !== seen.size) invalid();
    seen.add(key);
  }
  return Object.freeze([...codecs]);
}
