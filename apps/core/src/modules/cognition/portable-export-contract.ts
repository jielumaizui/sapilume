/** Coordinator-only provenance fact. Native operation IDs and prior archive aliases never enter owner records. */
export type PortableCognitionOriginFact = {
  readonly originKind: 'REVISION' | 'RELATION' | 'TOPIC';
  readonly primaryId: string;
} & (
  | {
      readonly provenance: 'NATIVE';
      readonly operationId: string;
      readonly admissionDecisionId: string | null;
    }
  | {
      readonly provenance: 'PORTABLE_REEXPORT';
      readonly previousOriginAlias: string;
    }
);

export interface PortableCognitionRecord {
  readonly cognitionId: string;
  readonly currentRevisionId: string | null;
  readonly lifecycleState: 'ACTIVE' | 'WITHDRAWN';
  readonly createdAtMs: number;
  readonly currentStatementUtf8Bytes: number | null;
}

export interface PortableCognitionRevisionRecord {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly revisionNo: number;
  readonly statement: string;
  readonly cognitionType: string;
  readonly applicabilityJsonUtf8: string;
  readonly allowedInfluenceJsonUtf8: string;
  readonly temporalValidity: string;
  readonly effectiveFromMs: number | null;
  readonly expiresAtMs: number | null;
  readonly uncertainty: number;
  readonly assertionStatus: string;
  readonly lifecycleState: 'ACTIVE' | 'RETRACTED';
  readonly createdAtMs: number;
}

export interface PortableCognitionRevisionParentRecord {
  readonly revisionId: string;
  readonly parentRevisionId: string;
  readonly relation: 'REVISES' | 'MERGES' | 'RETRACTS';
  readonly createdAtMs: number;
}

export interface PortableCognitionRevisionEvidenceRecord {
  readonly revisionId: string;
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly linkRole: 'BASIS' | 'COMMENT' | 'CONTEXT' | 'RELATION';
  readonly ordinal: number;
}

export interface PortableCognitionRelationRecord {
  readonly relationId: string;
  readonly fromRevisionId: string;
  readonly toRevisionId: string;
  readonly relationType: string;
  readonly explanation: string | null;
  readonly lifecycleState: 'ACTIVE' | 'HISTORICAL';
  readonly createdAtMs: number;
}

export interface PortableCognitionTopicRecord {
  readonly topicId: string;
  readonly displayName: string;
  readonly state: 'SUGGESTED' | 'CONFIRMED' | 'CORRECTED';
  /** Internal join fact only; archive body omits the operation identifier. */
  readonly requiresOriginAlias: boolean;
  readonly authorizedByUserId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface PortableCognitionTopicMembershipRecord {
  readonly membershipSeq: number;
  readonly topicId: string;
  readonly cognitionId: string;
  readonly createdAtMs: number;
}

export interface PortableCognitionCollectionRecord {
  readonly collectionId: string;
  readonly displayName: string;
  readonly authorizedByUserId: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface PortableCognitionCollectionItemRecord {
  readonly itemSeq: number;
  readonly collectionId: string;
  readonly cognitionId: string;
  readonly createdAtMs: number;
}

export interface PortableCognitionCollectionEdgeRecord {
  readonly parentCollectionId: string;
  readonly childCollectionId: string;
  readonly createdAtMs: number;
}

/** Current structured standard exported as an untrusted, readmission-only proposal. */
export interface PortableJudgmentStandardProposalRecord {
  readonly portableStandardId: string;
  readonly canonicalStatement: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadDigest: string;
  readonly temporalValidity: Readonly<Record<string, unknown>>;
  readonly basisRefs: readonly {
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
  }[];
  readonly authorEvidenceSpanId: string | null;
  readonly applicabilityEvidenceSpanIds: readonly string[];
  readonly createdAtMs: number;
}

/** Snapshot-only Cognition seam; work, admission, quality and projection tables never cross it. */
export interface CognitionPortableExportReadPort {
  originFacts(): Iterable<PortableCognitionOriginFact>;
  cognitions(): Iterable<PortableCognitionRecord>;
  revisions(): Iterable<PortableCognitionRevisionRecord>;
  revisionParents(): Iterable<PortableCognitionRevisionParentRecord>;
  revisionEvidence(): Iterable<PortableCognitionRevisionEvidenceRecord>;
  relations(): Iterable<PortableCognitionRelationRecord>;
  topics(): Iterable<PortableCognitionTopicRecord>;
  topicMemberships(): Iterable<PortableCognitionTopicMembershipRecord>;
  collections(): Iterable<PortableCognitionCollectionRecord>;
  collectionItems(): Iterable<PortableCognitionCollectionItemRecord>;
  collectionEdges(): Iterable<PortableCognitionCollectionEdgeRecord>;
  judgmentStandardProposals(): Iterable<PortableJudgmentStandardProposalRecord>;
}
