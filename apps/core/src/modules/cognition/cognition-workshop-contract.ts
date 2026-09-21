import type {
  ApplicabilityProfile,
  AllowedInfluence,
  CognitionAdmissionReasonCode,
  CognitionRelationType,
  ProposedCognitionType,
  TemporalValidity,
} from './cognition-domain-contract.js';
import type { CognitionInterpretationRecord, CognitionOperationRecord } from './cognition-persistence-contract.js';
import type { JudgmentStandardPayloadV1, JudgmentStandardProjectionV1 } from './judgment-standard-contract.js';
import type { CognitionModelPurpose } from './cognition-contract.js';

export const COGNITION_WORKSHOP_PAGE_DEFAULT = 32;
export const COGNITION_WORKSHOP_PAGE_MAX = 100;
export const COGNITION_WORKSHOP_ID_MAX_CHARS = 256;
export const COGNITION_WORKSHOP_CURSOR_MAX_CHARS = 2048;
export const COGNITION_WORKSHOP_CURSOR_MAX_DECODED_BYTES = 1536;

export const COGNITION_WORKSHOP_OPERATION_REASON_CODES = [
  'DISCARDED_DELETED_GENERATION',
  'TARGET_HINT_MISSING',
  'TARGET_EVIDENCE_REF_NOT_FOUND',
  'TARGET_EVIDENCE_INELIGIBLE',
  'TARGET_QUOTE_TOO_SHORT',
  'TARGET_QUOTE_INDEX_UPDATING',
  'TARGET_QUOTE_NOT_FOUND',
  'TARGET_QUOTE_AMBIGUOUS',
  'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
  'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
  'COGNITION_EVIDENCE_VANISHED',
  'NO_CHANGE_IDEMPOTENT',
  'PROCEDURE_HYPOTHESIS_DEFERRED_TO_WORKSHOP',
  'JUDGMENT_STANDARD_PROPOSAL_DEFERRED',
  'DISTILLATION_SUBJECT_MISSING',
  'TURN_ACCEPTANCE_ORDER_UNKNOWN',
  'COGNITION_LEXICAL_INDEX_STALE',
  'COGNITION_HEAD_UNRESOLVED',
  'COGNITION_TARGET_UNAVAILABLE',
  'COGNITION_HEAD_MOVED',
  'COGNITION_TARGET_BUSY',
  'COGNITION_ALREADY_WITHDRAWN',
  'COGNITION_TARGET_WITHDRAWN',
  'CORRECTION_MATCHES_CURRENT_HEAD',
  'COGNITION_CORRECTED',
  'COGNITION_WITHDRAWN',
  'REINFORCED_EXISTING_COGNITION',
  'MODEL_REQUEST_TIMEOUT',
  'MODEL_NETWORK_TRANSIENT',
  'MODEL_HTTP_TRANSIENT',
  'MODEL_ENDPOINT_INVALID',
  'MODEL_ENDPOINT_REDIRECT',
  'MODEL_HTTP_PERMANENT',
  'MODEL_INPUT_TOO_LARGE',
  'MODEL_RESPONSE_TOO_LARGE',
  'MODEL_OUTPUT_INVALID',
  'MODEL_CALL_ABORTED',
  'MODEL_PROFILE_SNAPSHOT_STALE',
  'MODEL_PERMISSION_SNAPSHOT_STALE',
  'CONSOLIDATION_HEAD_CUT_STALE',
  'CONSOLIDATION_EVIDENCE_CUT_STALE',
  'CONSOLIDATION_DENY_CUT_UNBOUNDED',
  'CONSOLIDATION_NO_ADMISSIBLE_JUDGMENT',
  'COGNITION_OPERATION_LEASE_EXPIRED',
  'DISCARDED_BY_RESTORE',
  'OPERATION_FAILED_UNCLASSIFIED',
] as const;
export type CognitionWorkshopOperationReasonCode = (typeof COGNITION_WORKSHOP_OPERATION_REASON_CODES)[number];

export function cognitionWorkshopOperationReasonCode(value: string | null): CognitionWorkshopOperationReasonCode | null {
  if (value === null) return null;
  return COGNITION_WORKSHOP_OPERATION_REASON_CODES.find((code) => code === value) ?? 'OPERATION_FAILED_UNCLASSIFIED';
}

export const COGNITION_WORKSHOP_ARTIFACT_KINDS = [
  'EPISODE',
  'COVERAGE_WINDOW',
  'CONSOLIDATION_CUT',
  'MODEL_CALL',
  'INTERPRETATION',
  'PROPOSAL',
  'RELATION_CANDIDATE',
  'ADMISSION',
] as const;
export type CognitionWorkshopArtifactKind = (typeof COGNITION_WORKSHOP_ARTIFACT_KINDS)[number];

export interface CognitionWorkshopSnapshot {
  readonly episodeHighRowId: string;
  readonly coverageWindowHighRowId: string;
  readonly consolidationCutHighRowId: string;
  readonly modelCallHighRowId: string;
  readonly interpretationHighRowId: string;
  readonly proposalHighRowId: string;
  readonly relationCandidateHighRowId: string;
  readonly admissionHighRowId: string;
}

export interface CognitionWorkshopEpisodeRecord {
  readonly episodeId: string;
  readonly episodeSeq: number;
  readonly status: 'OPEN' | 'CLOSED';
  readonly startSeq: number;
  readonly endSeq: number;
  readonly boundaryReasonCode: string;
  readonly openClaimSpanIds: readonly string[];
  readonly processorVersion: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly closedAtMs: number | null;
}

export interface CognitionWorkshopCoverageWindowRecord {
  readonly segmentId: string;
  readonly episodeId: string | null;
  readonly contractVersion: 'F1_LEGACY' | 'P2_EXPLICIT_V1' | 'P2_FILE_V1' | 'P2_EPISODE_V1';
  readonly channel: 'EXPLICIT' | 'AUTOMATIC';
  readonly windowKind: 'COVERED' | 'HOLE' | 'OPEN_TAIL';
  readonly startSeq: number;
  readonly endSeq: number;
  readonly scanThroughSeq: number;
  readonly partialThroughOrdinal: number;
  readonly status: 'COVERED' | 'WAITING_FOR_CONTEXT' | 'FAILED';
  readonly resultKind: string | null;
  readonly resultReasonCode: string | null;
  readonly boundaryDecision: 'CLOSE' | 'KEEP_OPEN' | 'WAIT_FOR_CONTEXT' | null;
  readonly boundaryReasonCode: string | null;
  readonly openClaimSpanIds: readonly string[];
  readonly revisitTrigger: string | null;
  readonly gapCode: string | null;
  readonly createdAtMs: number;
}

export interface CognitionWorkshopConsolidationCutRecord {
  readonly cutId: string;
  readonly episodeId: string;
  readonly cutSeq: number;
  readonly inputRevisionIds: readonly string[];
  readonly evidenceSpanIds: readonly string[];
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly deniedAgentIds: readonly string[];
  readonly createdAtMs: number;
}

export interface CognitionWorkshopCursor {
  readonly version: 1;
  readonly operationId: string;
  readonly snapshot: CognitionWorkshopSnapshot;
  readonly createdAtMs: number;
  readonly artifactKind: CognitionWorkshopArtifactKind;
  readonly artifactId: string;
}

export interface CognitionWorkshopModelCallRecord {
  readonly modelCallId: string;
  readonly roundNo: number;
  readonly httpAttempts: number;
  readonly usageCompleteness: 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE';
  readonly latencyMs: number;
  readonly status: 'SUCCEEDED' | 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE' | 'ABORTED';
  readonly callKind: 'INTERPRETATION' | 'CONSOLIDATION';
  readonly modelPurpose: CognitionModelPurpose;
  readonly consolidationJudgment: { readonly decision: 'NO_CHANGE' | 'PROPOSE'; readonly reasonCode: string } | null;
  readonly modelProfileFingerprint: string | null;
  readonly inputTokenCount: number | null;
  readonly outputTokenCount: number | null;
  readonly costMicrounits: number | null;
  readonly createdAtMs: number;
}

export interface CognitionWorkshopProposalRecord {
  readonly proposalId: string;
  readonly statement: string;
  readonly type: ProposedCognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertionStatus: 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly evidenceSpans: readonly CognitionWorkshopEvidenceSpanRef[];
  readonly disposition: 'COMMITTED' | 'NO_CHANGE_IDEMPOTENT' | 'DEFERRED';
  readonly judgmentStandard: {
    readonly payload: JudgmentStandardPayloadV1;
    readonly authorEvidenceSpanId: string | null;
    readonly applicabilityEvidenceSpanIds: readonly string[];
    readonly decisionEpisodeCount: number;
    readonly provenanceGroupCount: number;
    readonly groupProjectionGeneration: number;
    readonly sourceCutDigest: string | null;
    readonly admissionReasonCode: CognitionAdmissionReasonCode;
    readonly evidenceEligible: boolean;
    readonly materialChallengePresent: boolean;
  } | null;
  readonly createdAtMs: number;
}

export interface CognitionWorkshopEvidenceSpanRef {
  readonly evidenceSpanId: string;
  readonly sourceId: string | null;
}

export interface CognitionWorkshopRelationCandidateRecord {
  readonly candidateId: string;
  readonly fromCognitionId: string | null;
  readonly fromRevisionId: string | null;
  readonly toCognitionId: string;
  readonly toRevisionId: string;
  readonly relationType: CognitionRelationType;
  readonly confidence: number;
  readonly explanation: string | null;
  readonly state: 'PROPOSED' | 'ACCEPTED' | 'REJECTED' | 'HISTORICAL';
  readonly createdAtMs: number;
}

export interface CognitionWorkshopAdmissionRecord {
  readonly admissionId: string;
  readonly decision: 'ACCEPT' | 'REJECT' | 'DUPLICATE' | 'MERGE' | 'DEFERRED';
  readonly reasonCode: CognitionAdmissionReasonCode;
  readonly explanation: string | null;
  readonly resultCognitionId: string | null;
  readonly resultRevisionId: string | null;
  readonly createdAtMs: number;
}

export type CognitionWorkshopArtifactRecord =
  | { readonly kind: 'EPISODE'; readonly record: CognitionWorkshopEpisodeRecord }
  | { readonly kind: 'COVERAGE_WINDOW'; readonly record: CognitionWorkshopCoverageWindowRecord }
  | { readonly kind: 'CONSOLIDATION_CUT'; readonly record: CognitionWorkshopConsolidationCutRecord }
  | { readonly kind: 'MODEL_CALL'; readonly record: CognitionWorkshopModelCallRecord }
  | { readonly kind: 'INTERPRETATION'; readonly record: CognitionInterpretationRecord }
  | { readonly kind: 'PROPOSAL'; readonly record: CognitionWorkshopProposalRecord }
  | { readonly kind: 'RELATION_CANDIDATE'; readonly record: CognitionWorkshopRelationCandidateRecord }
  | { readonly kind: 'ADMISSION'; readonly record: CognitionWorkshopAdmissionRecord };

export interface CognitionWorkshopProcessPage {
  readonly operation: CognitionOperationRecord;
  readonly unknownAttemptCount: number;
  readonly finalDetailCode: string | null;
  readonly artifacts: readonly CognitionWorkshopArtifactRecord[];
  readonly nextCursor: CognitionWorkshopCursor | null;
}

export interface CognitionWorkshopRepository {
  readWorkshopProcess(operationId: string, cursor: CognitionWorkshopCursor | null, limit: number): CognitionWorkshopProcessPage | null;
}

export interface BoundedWorkshopText {
  readonly value: string | null;
  readonly truncated: boolean;
}

export type CognitionWorkshopArtifact =
  | ({ readonly kind: 'EPISODE' } & CognitionWorkshopEpisodeRecord)
  | ({ readonly kind: 'COVERAGE_WINDOW' } & CognitionWorkshopCoverageWindowRecord)
  | ({ readonly kind: 'CONSOLIDATION_CUT' } & CognitionWorkshopConsolidationCutRecord)
  | {
      readonly kind: 'MODEL_CALL';
      readonly modelCallId: string;
      readonly callKind: 'INTERPRETATION' | 'CONSOLIDATION';
      readonly modelPurpose: CognitionModelPurpose;
      readonly consolidationJudgment: CognitionWorkshopModelCallRecord['consolidationJudgment'];
      readonly modelProfileFingerprint: string | null;
      readonly attempt: number;
      readonly roundNo: number;
      readonly usageCompleteness: CognitionWorkshopModelCallRecord['usageCompleteness'];
      readonly durationMs: number;
      readonly outcome: CognitionWorkshopModelCallRecord['status'];
      readonly inputTokenCount: number | null;
      readonly outputTokenCount: number | null;
      readonly costMicrounits: number | null;
    }
  | {
      readonly kind: 'INTERPRETATION';
      readonly interpretationId: string;
      readonly proposedType: ProposedCognitionType;
      readonly applicabilitySummary: BoundedWorkshopText;
      readonly allowedInfluence: readonly AllowedInfluence[];
      readonly temporalValidity: TemporalValidity;
      readonly assertionStatus: 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
      readonly confidence: number;
      readonly rationaleSummary: BoundedWorkshopText;
    }
  | {
      readonly kind: 'PROPOSAL';
      readonly proposalId: string;
      readonly statement: BoundedWorkshopText;
      readonly type: ProposedCognitionType;
      readonly applicabilitySummary: BoundedWorkshopText;
      readonly allowedInfluence: readonly AllowedInfluence[];
      readonly temporalValidity: TemporalValidity;
      readonly uncertainty: number;
      readonly evidenceSpans: readonly CognitionWorkshopEvidenceSpanRef[];
      readonly disposition: CognitionWorkshopProposalRecord['disposition'];
      readonly judgmentStandard: Omit<NonNullable<CognitionWorkshopProposalRecord['judgmentStandard']>, 'materialChallengePresent'> | null;
      readonly projection: JudgmentStandardProjectionV1 | null;
    }
  | {
      readonly kind: 'RELATION_CANDIDATE';
      readonly candidateId: string;
      readonly fromCognitionId: string | null;
      readonly fromRevisionId: string | null;
      readonly toCognitionId: string;
      readonly toRevisionId: string;
      readonly relationType: CognitionRelationType;
      readonly confidence: number;
      readonly explanation: BoundedWorkshopText;
      readonly state: CognitionWorkshopRelationCandidateRecord['state'];
    }
  | {
      readonly kind: 'ADMISSION';
      readonly admissionId: string;
      readonly decision: CognitionWorkshopAdmissionRecord['decision'];
      readonly reasonCode: CognitionAdmissionReasonCode;
      readonly explanation: BoundedWorkshopText;
      readonly resultCognitionId: string | null;
      readonly resultRevisionId: string | null;
      readonly createdAtMs: number;
    };

export interface CognitionWorkshopDetail {
  readonly operationId: string;
  readonly trigger: {
    readonly triggerId: string;
    readonly triggerKind: CognitionOperationRecord['triggerKind'];
    readonly sourceId: string | null;
    readonly sourceRevisionId: string | null;
    readonly createdAtMs: number;
    readonly requestIdFingerprint: string | null;
  };
  readonly operation: {
    readonly kind: CognitionOperationRecord['operationKind'];
    readonly state: CognitionOperationRecord['state'];
    readonly attempt: number;
    readonly interpretationRounds: number;
    readonly effectiveMaxRounds: number | null;
    readonly unknownAttemptCount: number;
    readonly guidanceAssetId: string | null;
    readonly policyEvaluationId: string | null;
    readonly createdAtMs: number;
    readonly startedAtMs: number | null;
    readonly finishedAtMs: number | null;
    readonly deadlineMs: number | null;
    readonly terminalReasonCode: CognitionWorkshopOperationReasonCode | null;
  };
  readonly failure: {
    readonly stage: 'OPERATION';
    readonly errorCode: CognitionWorkshopOperationReasonCode;
    readonly retryable: boolean;
    readonly attempt: number;
    readonly safeMessage: BoundedWorkshopText;
    readonly userAction: BoundedWorkshopText;
  } | null;
  readonly artifacts: readonly CognitionWorkshopArtifact[];
  readonly nextCursor: string | null;
}
