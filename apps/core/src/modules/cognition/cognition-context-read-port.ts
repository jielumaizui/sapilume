import type { EvidenceBundle, EvidenceReadRequest } from '../source-evidence/source-evidence-contract.js';
import type {
  AllowedInfluence,
  ApplicabilityProfile,
  CognitionType,
  TemporalValidity,
} from './cognition-domain-contract.js';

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
}

export interface CognitionContextRepository {
  getRevisionHead(revisionId: string): CognitionContextHeadRecord | null;
  listRevisionHeads(revisionIds: readonly string[]): readonly CognitionContextHeadRecord[];
  listRevisionEvidenceRefs(revisionId: string): readonly CognitionContextEvidenceRef[];
  listRevisionEvidenceRefsForRevisions(revisionIds: readonly string[]): readonly (
    CognitionContextEvidenceRef & { readonly revisionId: string }
  )[];
  listConflictedRevisionIds(revisionIds: readonly string[]): readonly string[];
}

export interface CognitionContextEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
}
