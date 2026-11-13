import type {
  OriginClass,
  SourceKind,
  GraphVisitState,
  PortableOriginRelation,
  PortableSourceRelation,
  PortableSourceRevisionRelation,
} from './portable-source-relationship-types.js';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  CognitionRelationExplanationSchema,
  CognitionTypeSchema,
  TemporalValiditySchema,
} from '../modules/cognition/cognition-domain-contract.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { ModelAdapterKindSchema } from '../modules/user-control/user-control-contract.js';
import { PortableArchiveRelationshipList, PortableArchiveRelationshipMap } from './portable-archive-relationship-index.js';
import {
  nullableText,
  nullableNumber,
  oneOf,
  aliasValue,
  jsonText,
  invalid,
  numberValue,
  type PortableArchiveOwnerId,
  type PortableArchiveRelationshipIndex,
  stringValue,
  validNonnegative,
  validSha256,
  validText,
} from './portable-archive-semantic-base.js';
import { parsePortableJudgmentStandardProposal, type PortableJudgmentStandardBasisRef } from './portable-judgment-standard-semantic.js';
import { parsePortableCapabilityProvenance, validatePortableCapabilityRelationships } from './portable-capability-source-semantic.js';
import type { PortableCapabilityProvenance } from '../modules/source-evidence/portable-export-contract.js';
import { parsePortableWebSourceProvenance } from './portable-web-source-semantic.js';

export * from './portable-archive-semantic-base.js';

/**
 * Cross-owner archive facts. It is rebuilt from encrypted records by both
 * writer and reader; it never owns product state or persists outside one run.
 */

export class PortableArchiveRelationships {
  private userId: string | null = null;
  private restoreEpochValue: number | null = null;
  private readonly deletionGenerations: PortableArchiveRelationshipMap<number>;
  private readonly tombstones: PortableArchiveRelationshipList<{
    readonly sourceId: string;
    readonly sourceGeneration: number;
    readonly generation: number;
  }>;
  private readonly origins: PortableArchiveRelationshipMap<PortableOriginRelation>;
  private readonly sources: PortableArchiveRelationshipMap<PortableSourceRelation>;
  private readonly sourceRevisions: PortableArchiveRelationshipMap<PortableSourceRevisionRelation>;
  private readonly sourceRevisionSequences: PortableArchiveRelationshipMap<true>;
  private readonly sourceRevisionSummaries: PortableArchiveRelationshipMap<{
    readonly count: number;
    readonly maximum: number;
  }>;
  private readonly webSources: PortableArchiveRelationshipMap<string>;
  private readonly capabilitySources: PortableArchiveRelationshipMap<PortableCapabilityProvenance>;
  private readonly representations: PortableArchiveRelationshipMap<{
    readonly sourceRevisionId: string;
    readonly outputContentId: string;
  }>;
  private readonly evidence: PortableArchiveRelationshipMap<{
    readonly sourceRevisionId: string;
    readonly originAlias: string;
    readonly role: string;
  }>;
  private readonly evidenceSpans: PortableArchiveRelationshipMap<string>;
  private readonly folders: PortableArchiveRelationshipMap<{
    readonly parentFolderId: string | null;
    readonly visitState: GraphVisitState;
  }>;
  private readonly organizations: PortableArchiveRelationshipMap<string | null>;
  private readonly cognitions: PortableArchiveRelationshipMap<string | null>;
  private readonly revisions: PortableArchiveRelationshipMap<{
    readonly cognitionId: string;
    readonly originAlias: string;
  }>;
  private readonly revisionParents: PortableArchiveRelationshipList<{
    readonly revisionId: string;
    readonly parentRevisionId: string;
  }>;
  private readonly revisionEvidence: PortableArchiveRelationshipList<{
    readonly revisionId: string;
    readonly evidenceSpanId: string;
    readonly sourceRevisionId: string;
  }>;
  private readonly relations: PortableArchiveRelationshipList<{
    readonly fromRevisionId: string;
    readonly toRevisionId: string;
    readonly originAlias: string;
  }>;
  private readonly topics: PortableArchiveRelationshipMap<{
    readonly authorizedByUserId: string | null;
    readonly originAlias: string | null;
  }>;
  private readonly topicMemberships: PortableArchiveRelationshipList<{
    readonly topicId: string;
    readonly cognitionId: string;
  }>;
  private readonly collections: PortableArchiveRelationshipMap<{
    readonly authorizedByUserId: string;
    readonly firstEdgeKey: string | null;
    readonly visitState: GraphVisitState;
  }>;
  private readonly collectionItems: PortableArchiveRelationshipList<{
    readonly collectionId: string;
    readonly cognitionId: string;
  }>;
  private readonly judgmentStandardProposals: PortableArchiveRelationshipMap<{
    readonly basisRefs: readonly PortableJudgmentStandardBasisRef[];
    readonly authorEvidenceSpanId: string | null;
  }>;
  private readonly collectionEdges: PortableArchiveRelationshipMap<{
    readonly parentCollectionId: string;
    readonly childCollectionId: string;
    readonly nextEdgeKey: string | null;
  }>;
  private collectionEdgeCount = 0;
  private readonly contentMetadata: PortableArchiveRelationshipMap<{
    readonly sha256: string;
    readonly byteLength: number;
    readonly hasPayload: boolean;
    readonly seen: boolean;
  }>;

  constructor(index: PortableArchiveRelationshipIndex) {
    this.deletionGenerations = new PortableArchiveRelationshipMap(index, 'deletion-generations');
    this.tombstones = new PortableArchiveRelationshipList(index, 'tombstones');
    this.origins = new PortableArchiveRelationshipMap(index, 'origins');
    this.sources = new PortableArchiveRelationshipMap(index, 'sources');
    this.sourceRevisions = new PortableArchiveRelationshipMap(index, 'source-revisions');
    this.sourceRevisionSequences = new PortableArchiveRelationshipMap(index, 'source-revision-sequences');
    this.sourceRevisionSummaries = new PortableArchiveRelationshipMap(index, 'source-revision-summaries');
    this.webSources = new PortableArchiveRelationshipMap(index, 'web-sources');
    this.capabilitySources = new PortableArchiveRelationshipMap(index, 'capability-sources');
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
    this.judgmentStandardProposals = new PortableArchiveRelationshipMap(index, 'judgment-standard-proposals');
    this.collectionEdges = new PortableArchiveRelationshipMap(index, 'collection-edges');
    this.contentMetadata = new PortableArchiveRelationshipMap(index, 'content-metadata');
  }

  observe(owner: PortableArchiveOwnerId, recordType: string, body: Readonly<Record<string, unknown>>): void {
    if (owner === 'user-control') {
      if (recordType === 'USER') {
        const userId = stringValue(body.userId, 512);
        const locale = body.locale;
        const onboardingStep = oneOf(body.onboardingStep, ['bookmark', 'language', 'done']);
        if (
          (locale !== null && locale !== 'zh' && locale !== 'en') ||
          !validNonnegative(numberValue(body.createdAtMs)) ||
          !validNonnegative(numberValue(body.updatedAtMs)) ||
          (onboardingStep === 'done') !== (locale !== null) ||
          this.userId !== null
        )
          invalid();
        this.userId = userId;
        return;
      }
      if (recordType === 'MODEL_PROFILE_CANDIDATE') {
        stringValue(body.profileId, 512);
        oneOf(body.modelRole, ['LLM', 'EMBEDDING', 'RERANKER']);
        if (!ModelAdapterKindSchema.safeParse(body.adapterKind).success || (body.modelRole !== 'LLM' && body.adapterKind !== 'OPENAI_COMPATIBLE')) invalid();
        stringValue(body.endpointUrl, 4096);
        stringValue(body.modelId, 4096);
        jsonText(body.destinationJsonUtf8);
        jsonText(body.limitsJsonUtf8);
        numberValue(body.createdAtMs);
        numberValue(body.updatedAtMs);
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
        this.tombstones.push({
          sourceId,
          sourceGeneration: numberValue(body.sourceGeneration),
          generation: numberValue(body.generation),
        });
        stringValue(body.tombstoneId, 512);
        numberValue(body.createdAtMs);
        return;
      }
      invalid();
    }
    if (owner === 'source-evidence') {
      if (recordType === 'PORTABLE_ORIGIN') {
        const alias = aliasValue(body.originAlias);
        const originClass = oneOf(body.originClass, [
          'AGENT',
          'FILE',
          'VERIFIED_OBSERVATION',
          'USER_COMMAND',
          'WEB',
          'CAPABILITY_OUTPUT',
          'COGNITION_DERIVATION',
        ]) as OriginClass;
        const sourceKind =
          body.sourceKind === null
            ? null
            : (oneOf(body.sourceKind, ['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT']) as SourceKind);
        const agentType = nullableText(body.agentType, 128);
        const surface = nullableText(body.surface, 200);
        const readerVersion = nullableNumber(body.readerVersion);
        const captureOrigin = body.captureOrigin === null ? null : oneOf(body.captureOrigin, ['LIVE', 'HISTORY_BACKFILL', 'MIXED']);
        const fidelity = oneOf(body.fidelity, ['LIVE_CAPTURE', 'UNMAPPED_CURRENT_SCHEMA', 'CANONICAL', 'ACCEPTED_METADATA_ONLY']);
        if (this.origins.has(alias)) invalid();
        if (originClass === 'AGENT') {
          if (
            sourceKind !== 'AGENT_CONVERSATION' ||
            agentType === null ||
            captureOrigin === null ||
            (fidelity === 'ACCEPTED_METADATA_ONLY'
              ? (surface === null) !== (readerVersion === null) ||
                (captureOrigin === 'LIVE' && surface !== null) ||
                (readerVersion !== null && readerVersion < 1)
              : (captureOrigin === 'LIVE' && (surface !== null || readerVersion !== null || fidelity !== 'LIVE_CAPTURE')) ||
                (captureOrigin !== 'LIVE' && (surface === null || readerVersion === null || readerVersion < 1 || fidelity !== 'UNMAPPED_CURRENT_SCHEMA')))
          )
            invalid();
        } else if (originClass === 'COGNITION_DERIVATION') {
          if (sourceKind !== null || agentType !== null || surface !== null || readerVersion !== null || captureOrigin !== null || fidelity !== 'CANONICAL')
            invalid();
        } else if (
          sourceKind !== originClass ||
          agentType !== null ||
          surface !== null ||
          readerVersion !== null ||
          captureOrigin !== null ||
          fidelity !== 'CANONICAL'
        ) {
          invalid();
        }
        this.origins.set(alias, { originClass, sourceKind, fidelity });
        return;
      }
      if (recordType === 'CONTENT_META') {
        stringValue(body.contentId, 512);
        if (
          typeof body.hasPayload !== 'boolean' ||
          !validSha256(body.sha256) ||
          !validNonnegative(numberValue(body.byteLength)) ||
          !validNonnegative(numberValue(body.createdAtMs)) ||
          (nullableNumber(body.removedAtMs) === null) !== (body.hasPayload === true)
        )
          invalid();
        return;
      }
      if (recordType === 'SOURCE') {
        const sourceId = stringValue(body.sourceId, 512);
        const relation: PortableSourceRelation = {
          userId: stringValue(body.userId, 512),
          sourceGeneration: numberValue(body.sourceGeneration),
          originAlias: aliasValue(body.originAlias),
          sourceKind: oneOf(body.sourceKind, ['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT']) as SourceKind,
          lifecycleState: oneOf(body.lifecycleState, ['ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED']) as PortableSourceRelation['lifecycleState'],
        };
        if (relation.sourceGeneration < 1 || !validNonnegative(numberValue(body.createdAtMs)) || this.sources.has(sourceId)) invalid();
        if (relation.sourceKind === 'WEB') {
          const { contentSha256 } = parsePortableWebSourceProvenance(body.webProvenance);
          this.webSources.set(sourceId, contentSha256);
        }
        if (relation.sourceKind === 'CAPABILITY_OUTPUT') this.capabilitySources.set(sourceId, parsePortableCapabilityProvenance(body.capabilityProvenance));
        this.sources.set(sourceId, relation);
        return;
      }
      if (recordType === 'SOURCE_REVISION') {
        const id = stringValue(body.sourceRevisionId, 512);
        const sourceId = stringValue(body.sourceId, 512);
        const revisionSeq = numberValue(body.revisionSeq);
        const sequenceKey = canonicalJsonScj1([sourceId, revisionSeq]);
        if (
          this.sourceRevisions.has(id) ||
          this.sourceRevisionSequences.has(sequenceKey) ||
          revisionSeq < 1 ||
          ![
            'USER_PROMPT_SUBMITTED',
            'ASSISTANT_STOP_OBSERVED',
            'FILE_IMPORTED',
            'VERIFIED_OBSERVATION_RECORDED',
            'USER_COMMAND_RECORDED',
            'WEB_FETCH_V1',
            'CAPABILITY_OUTPUT_V1',
          ].includes(String(body.revisionKind)) ||
          !['COMPLETE', 'PARTIAL'].includes(String(body.completeness)) ||
          !validNonnegative(numberValue(body.deletionGenerationObserved)) ||
          nullableNumber(body.occurredAtMs) === undefined ||
          nullableNumber(body.capturedAtMs) === undefined ||
          !validNonnegative(numberValue(body.committedAtMs))
        )
          invalid();
        this.sourceRevisions.set(id, {
          sourceId,
          parentSourceRevisionId: nullableText(body.parentSourceRevisionId, 512),
          contentId: nullableText(body.contentId, 512),
          originAlias: aliasValue(body.originAlias),
          revisionSeq,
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
        if (
          this.representations.has(id) ||
          numberValue(body.parserVersion) < 1 ||
          !validNonnegative(numberValue(body.inputByteLength)) ||
          !validSha256(body.inputSha256) ||
          !validSha256(body.outputSha256) ||
          !validNonnegative(numberValue(body.createdAtMs))
        )
          invalid();
        stringValue(body.parserId, 512);
        jsonText(body.warningsJsonUtf8);
        this.representations.set(id, {
          sourceRevisionId: stringValue(body.sourceRevisionId, 512),
          outputContentId: stringValue(body.outputContentId, 512),
        });
        return;
      }
      if (recordType === 'EVIDENCE') {
        const id = stringValue(body.evidenceId, 512);
        if (
          this.evidence.has(id) ||
          !['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND'].includes(String(body.role)) ||
          !validNonnegative(numberValue(body.fragmentOrdinal)) ||
          !validNonnegative(numberValue(body.createdAtMs))
        )
          invalid();
        this.evidence.set(id, {
          sourceRevisionId: stringValue(body.sourceRevisionId, 512),
          originAlias: aliasValue(body.originAlias),
          role: String(body.role),
        });
        return;
      }
      if (recordType === 'EVIDENCE_SPAN') {
        const id = stringValue(body.evidenceSpanId, 512);
        const start = numberValue(body.startUtf8Byte);
        const end = numberValue(body.endUtf8Byte);
        const lineStart = nullableNumber(body.lineStart);
        const lineEnd = nullableNumber(body.lineEnd);
        if (
          this.evidenceSpans.has(id) ||
          end <= start ||
          !validSha256(body.quoteSha256) ||
          !validNonnegative(numberValue(body.createdAtMs)) ||
          (lineStart === null) !== (lineEnd === null) ||
          (lineStart !== null && (lineStart < 1 || lineEnd! < lineStart))
        )
          invalid();
        this.evidenceSpans.set(id, stringValue(body.evidenceId, 512));
        return;
      }
      if (recordType === 'FOLDER') {
        const id = stringValue(body.folderId, 512);
        const parentFolderId = nullableText(body.parentFolderId, 512);
        if (
          this.folders.has(id) ||
          parentFolderId === id ||
          !validText(stringValue(body.displayName, 512), 512) ||
          numberValue(body.folderRevision) < 1 ||
          !validNonnegative(numberValue(body.createdAtMs)) ||
          !validNonnegative(numberValue(body.updatedAtMs))
        )
          invalid();
        this.folders.set(id, { parentFolderId, visitState: 'UNSEEN' });
        return;
      }
      if (recordType === 'ORGANIZATION') {
        const sourceId = stringValue(body.sourceId, 512);
        if (
          this.organizations.has(sourceId) ||
          nullableText(body.displayName, 512) === '' ||
          numberValue(body.organizationRevision) < 1 ||
          !validNonnegative(numberValue(body.updatedAtMs))
        )
          invalid();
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
        if (
          this.cognitions.has(id) ||
          !['ACTIVE', 'WITHDRAWN'].includes(String(body.lifecycleState)) ||
          !validNonnegative(numberValue(body.createdAtMs)) ||
          (currentRevisionId === null) !== (bytes === null) ||
          (bytes !== null && bytes < 1)
        )
          invalid();
        this.cognitions.set(id, currentRevisionId);
        return;
      }
      if (recordType === 'JUDGMENT_STANDARD_PROPOSAL') {
        const { portableStandardId, basisRefs, authorEvidenceSpanId } = parsePortableJudgmentStandardProposal(body);
        if (this.judgmentStandardProposals.has(portableStandardId)) invalid();
        this.judgmentStandardProposals.set(portableStandardId, { basisRefs, authorEvidenceSpanId });
        return;
      }
      if (recordType === 'REVISION') {
        const id = stringValue(body.revisionId, 512);
        if (
          this.revisions.has(id) ||
          numberValue(body.revisionNo) < 1 ||
          !validText(stringValue(body.statement, 16 * 1024 * 1024), 16 * 1024 * 1024) ||
          !['ACTIVE', 'RETRACTED'].includes(String(body.lifecycleState)) ||
          !['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED'].includes(String(body.assertionStatus)) ||
          nullableNumber(body.effectiveFromMs) === undefined ||
          nullableNumber(body.expiresAtMs) === undefined ||
          !validNonnegative(numberValue(body.createdAtMs))
        )
          invalid();
        if (!CognitionTypeSchema.safeParse(body.cognitionType).success) invalid();
        const applicability = JSON.parse(jsonText(body.applicabilityJsonUtf8));
        const allowedInfluence = JSON.parse(jsonText(body.allowedInfluenceJsonUtf8));
        if (!ApplicabilityProfileSchema.safeParse(applicability).success || !AllowedInfluenceSchema.array().min(1).safeParse(allowedInfluence).success)
          invalid();
        const temporalKind = oneOf(body.temporalValidity, ['STANDING', 'EFFECTIVE_FROM', 'EXPIRES_AT', 'EFFECTIVE_DURING']);
        const effectiveFromMs = nullableNumber(body.effectiveFromMs);
        const expiresAtMs = nullableNumber(body.expiresAtMs);
        const temporalValidity =
          temporalKind === 'STANDING'
            ? { kind: temporalKind }
            : temporalKind === 'EFFECTIVE_FROM'
              ? { kind: temporalKind, effectiveFromMs }
              : temporalKind === 'EXPIRES_AT'
                ? { kind: temporalKind, expiresAtMs }
                : { kind: temporalKind, effectiveFromMs, expiresAtMs };
        if (!TemporalValiditySchema.safeParse(temporalValidity).success) invalid();
        const uncertainty = Buffer.from(stringValue(body.uncertaintyF64Be, 11), 'base64url');
        if (uncertainty.length !== 8 || !Number.isFinite(uncertainty.readDoubleBE(0)) || uncertainty.readDoubleBE(0) < 0 || uncertainty.readDoubleBE(0) > 1)
          invalid();
        this.revisions.set(id, {
          cognitionId: stringValue(body.cognitionId, 512),
          originAlias: aliasValue(body.originAlias),
        });
        return;
      }
      if (recordType === 'REVISION_PARENT') {
        this.revisionParents.push({
          revisionId: stringValue(body.revisionId, 512),
          parentRevisionId: stringValue(body.parentRevisionId, 512),
        });
        oneOf(body.relation, ['REVISES', 'MERGES', 'RETRACTS']);
        numberValue(body.createdAtMs);
        return;
      }
      if (recordType === 'REVISION_EVIDENCE') {
        this.revisionEvidence.push({
          revisionId: stringValue(body.revisionId, 512),
          evidenceSpanId: stringValue(body.evidenceSpanId, 512),
          sourceRevisionId: stringValue(body.sourceRevisionId, 512),
        });
        oneOf(body.linkRole, ['BASIS', 'COMMENT', 'CONTEXT', 'RELATION']);
        numberValue(body.ordinal);
        return;
      }
      if (recordType === 'RELATION') {
        stringValue(body.relationId, 512);
        oneOf(body.relationType, ['SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED']);
        const fromRevisionId = stringValue(body.fromRevisionId, 512);
        const toRevisionId = stringValue(body.toRevisionId, 512);
        if (!['ACTIVE', 'HISTORICAL'].includes(String(body.lifecycleState)) || !validNonnegative(numberValue(body.createdAtMs))) invalid();
        if (fromRevisionId === toRevisionId) invalid();
        if (!CognitionRelationExplanationSchema.safeParse(body.explanation).success) invalid();
        this.relations.push({ fromRevisionId, toRevisionId, originAlias: aliasValue(body.originAlias) });
        return;
      }
      if (recordType === 'TOPIC') {
        const id = stringValue(body.topicId, 512);
        if (
          this.topics.has(id) ||
          !['SUGGESTED', 'CONFIRMED', 'CORRECTED'].includes(String(body.state)) ||
          !validNonnegative(numberValue(body.createdAtMs)) ||
          !validNonnegative(numberValue(body.updatedAtMs))
        )
          invalid();
        this.topics.set(id, {
          authorizedByUserId: nullableText(body.authorizedByUserId, 512),
          originAlias: body.originAlias === null ? null : aliasValue(body.originAlias),
        });
        stringValue(body.displayName, 512);
        return;
      }
      if (recordType === 'TOPIC_MEMBERSHIP') {
        this.topicMemberships.push({
          topicId: stringValue(body.topicId, 512),
          cognitionId: stringValue(body.cognitionId, 512),
        });
        numberValue(body.membershipSeq);
        numberValue(body.createdAtMs);
        return;
      }
      if (recordType === 'COLLECTION') {
        const id = stringValue(body.collectionId, 512);
        if (this.collections.has(id)) invalid();
        this.collections.set(id, {
          authorizedByUserId: stringValue(body.authorizedByUserId, 512),
          firstEdgeKey: null,
          visitState: 'UNSEEN',
        });
        stringValue(body.displayName, 512);
        numberValue(body.createdAtMs);
        numberValue(body.updatedAtMs);
        return;
      }
      if (recordType === 'COLLECTION_ITEM') {
        this.collectionItems.push({
          collectionId: stringValue(body.collectionId, 512),
          cognitionId: stringValue(body.cognitionId, 512),
        });
        numberValue(body.itemSeq);
        numberValue(body.createdAtMs);
        return;
      }
      if (recordType === 'COLLECTION_EDGE') {
        const parentCollectionId = stringValue(body.parentCollectionId, 512);
        const childCollectionId = stringValue(body.childCollectionId, 512);
        const parent = this.collections.get(parentCollectionId);
        if (parent === undefined || !this.collections.has(childCollectionId) || parentCollectionId === childCollectionId) invalid();
        const edgeKey = String(this.collectionEdgeCount).padStart(9, '0');
        this.collectionEdges.set(edgeKey, { parentCollectionId, childCollectionId, nextEdgeKey: parent.firstEdgeKey });
        this.collections.replace(parentCollectionId, { ...parent, firstEdgeKey: edgeKey });
        this.collectionEdgeCount += 1;
        numberValue(body.createdAtMs);
        return;
      }
      invalid();
    }
    invalid();
  }

  restoreEpoch(): number {
    if (this.restoreEpochValue === null) invalid();
    return this.restoreEpochValue;
  }

  observeContentMetadata(
    content: {
      readonly contentId: string;
      readonly sha256: string;
      readonly byteLength: number;
      readonly hasPayload: boolean;
    } | null,
  ): void {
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

  private assertFolderGraphAcyclic(): void {
    const rootIds = Array.from(this.folders, ([folderId]) => folderId);
    for (const rootId of rootIds) {
      const root = this.folders.get(rootId);
      if (root === undefined) invalid();
      if (root.visitState !== 'UNSEEN') continue;
      const path: string[] = [];
      let currentId: string | null = rootId;
      while (currentId !== null) {
        const current = this.folders.get(currentId);
        if (current === undefined || current.visitState === 'VISITING') invalid();
        if (current.visitState === 'VISITED') break;
        this.folders.replace(currentId, { ...current, visitState: 'VISITING' });
        path.push(currentId);
        currentId = current.parentFolderId;
      }
      for (const folderId of path) {
        const folder = this.folders.get(folderId);
        if (folder === undefined) invalid();
        this.folders.replace(folderId, { ...folder, visitState: 'VISITED' });
      }
    }
  }

  private assertCollectionGraphAcyclic(): void {
    const rootIds = Array.from(this.collections, ([collectionId]) => collectionId);
    for (const rootId of rootIds) {
      const root = this.collections.get(rootId);
      if (root === undefined) invalid();
      if (root.visitState !== 'UNSEEN') continue;
      this.collections.replace(rootId, { ...root, visitState: 'VISITING' });
      const stack: { readonly collectionId: string; nextEdgeKey: string | null }[] = [{ collectionId: rootId, nextEdgeKey: root.firstEdgeKey }];
      while (stack.length > 0) {
        const current = stack[stack.length - 1]!;
        if (current.nextEdgeKey === null) {
          const collection = this.collections.get(current.collectionId);
          if (collection === undefined) invalid();
          this.collections.replace(current.collectionId, { ...collection, visitState: 'VISITED' });
          stack.pop();
          continue;
        }
        const edge = this.collectionEdges.get(current.nextEdgeKey);
        if (edge === undefined || edge.parentCollectionId !== current.collectionId) invalid();
        current.nextEdgeKey = edge.nextEdgeKey;
        const child = this.collections.get(edge.childCollectionId);
        if (child === undefined || child.visitState === 'VISITING') invalid();
        if (child.visitState === 'UNSEEN') {
          this.collections.replace(edge.childCollectionId, { ...child, visitState: 'VISITING' });
          stack.push({ collectionId: edge.childCollectionId, nextEdgeKey: child.firstEdgeKey });
        }
      }
    }
  }

  finish(): void {
    if (this.userId === null || this.restoreEpochValue === null) invalid();
    for (const [target, generation] of this.deletionGenerations) {
      if (!validNonnegative(generation)) invalid();
      const [targetType, targetKey] = target.split('\0');
      if (targetKey === undefined || (targetType === 'USER' && targetKey !== this.userId) || (targetType === 'source' && !this.sources.has(targetKey)))
        invalid();
    }
    for (const tombstone of this.tombstones) {
      const source = this.sources.get(tombstone.sourceId);
      if (
        source === undefined ||
        source.sourceGeneration !== tombstone.sourceGeneration ||
        this.deletionGenerations.get(`source\0${tombstone.sourceId}`) !== tombstone.generation
      )
        invalid();
    }
    for (const [sourceId, source] of this.sources) {
      const origin = this.origins.get(source.originAlias);
      const revisionSummary = this.sourceRevisionSummaries.get(sourceId);
      if (
        source.userId !== this.userId ||
        origin === undefined ||
        origin.sourceKind !== source.sourceKind ||
        (origin.fidelity === 'ACCEPTED_METADATA_ONLY' && revisionSummary !== undefined) ||
        (source.sourceKind === 'AGENT_CONVERSATION' ? origin.originClass !== 'AGENT' : origin.originClass !== source.sourceKind) ||
        (source.sourceKind === 'WEB') !== this.webSources.has(sourceId) ||
        (source.sourceKind === 'CAPABILITY_OUTPUT') !== this.capabilitySources.has(sourceId) ||
        (revisionSummary !== undefined && revisionSummary.count !== revisionSummary.maximum)
      )
        invalid();
    }
    for (const revision of this.sourceRevisions.values()) {
      const source = this.sources.get(revision.sourceId);
      const parent = revision.parentSourceRevisionId === null ? null : this.sourceRevisions.get(revision.parentSourceRevisionId);
      if (
        source === undefined ||
        (parent !== null && (parent === undefined || parent.sourceId !== revision.sourceId || parent.revisionSeq >= revision.revisionSeq)) ||
        (revision.revisionSeq === 1) !== (revision.parentSourceRevisionId === null) ||
        revision.originAlias !== source?.originAlias ||
        (revision.contentId !== null && !this.contentMetadata.has(revision.contentId)) ||
        (source.sourceKind === 'WEB' &&
          (revision.contentId === null || this.contentMetadata.get(revision.contentId)?.sha256 !== this.webSources.get(revision.sourceId)))
      )
        invalid();
    }
    validatePortableCapabilityRelationships({
      capabilities: this.capabilitySources,
      sources: this.sources,
      revisions: this.sourceRevisions,
      evidenceSpans: this.evidenceSpans,
      evidence: this.evidence,
      contentMetadata: this.contentMetadata,
    });
    for (const representation of this.representations.values())
      if (!this.sourceRevisions.has(representation.sourceRevisionId) || !this.contentMetadata.has(representation.outputContentId)) invalid();
    for (const evidence of this.evidence.values()) {
      const revision = this.sourceRevisions.get(evidence.sourceRevisionId);
      if (revision === undefined || evidence.originAlias !== this.sources.get(revision.sourceId)?.originAlias) invalid();
    }
    for (const evidenceId of this.evidenceSpans.values()) if (!this.evidence.has(evidenceId)) invalid();
    for (const folder of this.folders.values()) if (folder.parentFolderId !== null && !this.folders.has(folder.parentFolderId)) invalid();
    this.assertFolderGraphAcyclic();
    for (const [sourceId, folderId] of this.organizations) if (!this.sources.has(sourceId) || (folderId !== null && !this.folders.has(folderId))) invalid();
    for (const [cognitionId, currentRevisionId] of this.cognitions)
      if (currentRevisionId !== null && this.revisions.get(currentRevisionId)?.cognitionId !== cognitionId) invalid();
    for (const revision of this.revisions.values())
      if (!this.cognitions.has(revision.cognitionId) || this.origins.get(revision.originAlias)?.originClass !== 'COGNITION_DERIVATION') invalid();
    for (const parent of this.revisionParents) if (!this.revisions.has(parent.revisionId) || !this.revisions.has(parent.parentRevisionId)) invalid();
    for (const link of this.revisionEvidence) {
      const evidenceId = this.evidenceSpans.get(link.evidenceSpanId);
      if (
        !this.revisions.has(link.revisionId) ||
        !this.sourceRevisions.has(link.sourceRevisionId) ||
        evidenceId === undefined ||
        this.evidence.get(evidenceId)?.sourceRevisionId !== link.sourceRevisionId
      )
        invalid();
    }
    for (const relation of this.relations)
      if (
        !this.revisions.has(relation.fromRevisionId) ||
        !this.revisions.has(relation.toRevisionId) ||
        this.origins.get(relation.originAlias)?.originClass !== 'COGNITION_DERIVATION'
      )
        invalid();
    for (const topic of this.topics.values())
      if (
        (topic.authorizedByUserId !== null && topic.authorizedByUserId !== this.userId) ||
        (topic.originAlias !== null && this.origins.get(topic.originAlias)?.originClass !== 'COGNITION_DERIVATION')
      )
        invalid();
    for (const member of this.topicMemberships) if (!this.topics.has(member.topicId) || !this.cognitions.has(member.cognitionId)) invalid();
    for (const collection of this.collections.values()) if (collection.authorizedByUserId !== this.userId) invalid();
    for (const item of this.collectionItems) if (!this.collections.has(item.collectionId) || !this.cognitions.has(item.cognitionId)) invalid();
    for (const proposal of this.judgmentStandardProposals.values()) {
      for (const ref of proposal.basisRefs) {
        const evidenceId = this.evidenceSpans.get(ref.evidenceSpanId);
        const revision = this.sourceRevisions.get(ref.sourceRevisionId);
        if (
          revision === undefined ||
          this.sources.get(revision.sourceId)?.lifecycleState !== 'ACTIVE' ||
          revision.contentId === null ||
          this.contentMetadata.get(revision.contentId)?.hasPayload !== true ||
          evidenceId === undefined ||
          this.evidence.get(evidenceId)?.sourceRevisionId !== ref.sourceRevisionId
        )
          invalid();
      }
      if (proposal.authorEvidenceSpanId !== null) {
        const authorEvidenceId = this.evidenceSpans.get(proposal.authorEvidenceSpanId);
        if (authorEvidenceId === undefined || this.evidence.get(authorEvidenceId)?.role !== 'USER') invalid();
      }
    }
    this.assertCollectionGraphAcyclic();
    for (const metadata of this.contentMetadata.values()) if (metadata.hasPayload !== metadata.seen) invalid();
  }
}
