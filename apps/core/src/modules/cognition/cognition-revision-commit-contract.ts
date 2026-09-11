import type { AllowedInfluence, ApplicabilityProfile, CognitionType, TemporalValidity } from './cognition-domain-contract.js';

export interface CognitionRevisionEvidenceLinkInsert {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly ordinal: number;
}

/** One immutable successor revision with an explicit parent relation and lifecycle. */
export interface CognitionSuccessorInsert {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly revisionNo: number;
  readonly statement: string;
  readonly type: CognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string;
  readonly parentRevisionId: string;
  readonly parentRelation: 'REVISES' | 'MERGES' | 'RETRACTS';
  readonly revisionLifecycle: 'ACTIVE' | 'RETRACTED';
  readonly basisSpanRefs: readonly CognitionRevisionEvidenceLinkInsert[];
  readonly supportSpanRefs?: readonly CognitionRevisionEvidenceLinkInsert[];
  readonly createdAtMs: number;
}

export interface CognitionMultiHeadMergeInsert {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly revisionNo: number;
  readonly statement: string;
  readonly type: CognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string;
  readonly parents: readonly { readonly cognitionId: string; readonly revisionId: string }[];
  readonly basisSpanRefs: readonly CognitionRevisionEvidenceLinkInsert[];
  readonly createdAtMs: number;
}
