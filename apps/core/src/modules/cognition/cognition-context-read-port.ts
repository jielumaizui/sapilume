import type { CurrentCognitionRevision } from './cognition-contract.js';
import type { EvidenceBundle, EvidenceReadRequest, EvidenceSpanView } from '../source-evidence/source-evidence-contract.js';
import type { AllowedInfluence, ApplicabilityProfile, CognitionType, TemporalValidity } from './cognition-domain-contract.js';

export interface CognitionContextHeadRecord {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly statement: string;
  readonly type: CognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly revisionCreatedAtMs: number;
  readonly lifecycle: 'ACTIVE' | 'WITHDRAWN';
  readonly isCurrentHead: boolean;
  readonly deleted: boolean;
}

export interface CognitionContextEvidenceRef {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly linkRole: 'BASIS' | 'COMMENT' | 'CONTEXT' | 'RELATION';
  readonly ordinal: number;
}

export interface CognitionContextRepository {
  listRevisionHeads(revisionIds: readonly string[]): readonly CognitionContextHeadRecord[];
  listRevisionEvidenceRefsForRevisions(revisionIds: readonly string[]): readonly (CognitionContextEvidenceRef & { readonly revisionId: string })[];
  listConflictedRevisionIds(revisionIds: readonly string[]): readonly string[];
}

export interface CognitionContextEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
}

/** The exact current heads and Source-verified evidence from one synchronous read. */
export interface CognitionContextPackagingPort {
  readCurrentWithEvidence(revisionIds: readonly string[]): {
    readonly revisions: readonly CurrentCognitionRevision[];
    readonly spans: readonly EvidenceSpanView[];
  };
}
