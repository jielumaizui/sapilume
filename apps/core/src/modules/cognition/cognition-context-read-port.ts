import type { SourceDeletionTarget } from '../data-lifecycle/data-lifecycle.js';
import type { EvidenceBundle, EvidenceReadRequest } from '../source-evidence/source-evidence-contract.js';
import type { AllowedInfluence, CognitionType, TemporalValidity } from './cognition-model-port.js';
import type { EffectiveCognitionScope } from './cognition-scope-contract.js';

/** The head facts required by Context candidate re-verification. */
export interface CognitionContextHeadRecord {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly revisionCreatedAtMs: number;
  readonly lifecycle: 'ACTIVE' | 'WITHDRAWN';
  readonly isCurrentHead: boolean;
  readonly deleted: boolean;
}

export interface CognitionContextEvidenceRef {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
}

/** Read-only subset of cg_* persistence used by Context. */
export interface CognitionContextRepository {
  getRevisionHead(revisionId: string): CognitionContextHeadRecord | null;
  listRevisionHeads(revisionIds: readonly string[]): readonly CognitionContextHeadRecord[];
  listRevisionEvidenceRefs(revisionId: string): readonly CognitionContextEvidenceRef[];
  listRevisionEvidenceRefsForRevisions(revisionIds: readonly string[]): readonly (
    CognitionContextEvidenceRef & { readonly revisionId: string }
  )[];
  isSourceChangeSuspended(cognitionId: string): boolean;
  suspendedCognitionIds(cognitionIds: readonly string[]): readonly string[];
}

/** Source owner reads required to prove Context provenance. */
export interface CognitionContextEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
  findSourceDeletionTarget(sourceId: string): SourceDeletionTarget | null;
}

/** DataLifecycle deletion barrier read required by Context. */
export interface CognitionContextEligibilityPort {
  deletionBarrierFor(
    targetType: string,
    targetKey: string,
  ): { generation: number; sourceGeneration: number } | null;
}
