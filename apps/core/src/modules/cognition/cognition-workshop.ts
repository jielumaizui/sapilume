import { z } from 'zod';
import { utf8ByteLength } from './cognition-domain-contract.js';
import {
  COGNITION_WORKSHOP_ARTIFACT_KINDS,
  COGNITION_WORKSHOP_PAGE_DEFAULT,
  COGNITION_WORKSHOP_PAGE_MAX,
  COGNITION_WORKSHOP_CURSOR_MAX_CHARS,
  COGNITION_WORKSHOP_CURSOR_MAX_DECODED_BYTES,
  COGNITION_WORKSHOP_ID_MAX_CHARS,
  cognitionWorkshopOperationReasonCode,
  type BoundedWorkshopText,
  type CognitionWorkshopArtifact,
  type CognitionWorkshopCursor,
  type CognitionWorkshopDetail,
  type CognitionWorkshopRepository,
} from './cognition-workshop-contract.js';
import { deriveJudgmentStandardProjectionV1 } from './judgment-standard-maturity.js';
import { judgmentStandardPayloadDigest } from './judgment-standard-digest.js';
import type { TemporalValidity } from './cognition-domain-contract.js';
import type { EvidenceProvenanceProjection } from '../source-evidence/source-evidence-contract.js';
import { SourceEvidenceReadInvalid } from '../source-evidence/source-evidence-values.js';
import type { CognitionEvidencePort } from './cognition-evidence-port.js';

const RowIdSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/u);
const CursorSchema = z
  .object({
    version: z.literal(1),
    operationId: z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS),
    snapshot: z
      .object({
        episodeHighRowId: RowIdSchema,
        coverageWindowHighRowId: RowIdSchema,
        consolidationCutHighRowId: RowIdSchema,
        modelCallHighRowId: RowIdSchema,
        interpretationHighRowId: RowIdSchema,
        proposalHighRowId: RowIdSchema,
        relationCandidateHighRowId: RowIdSchema,
        admissionHighRowId: RowIdSchema,
      })
      .strict(),
    createdAtMs: z.number().int().nonnegative(),
    artifactKind: z.enum(COGNITION_WORKSHOP_ARTIFACT_KINDS),
    artifactId: z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS),
  })
  .strict();

export class CognitionWorkshopCursorInvalid extends Error {}

function boundedText(value: string | null, maxBytes: number): BoundedWorkshopText {
  if (value === null) return { value: null, truncated: false };
  if (utf8ByteLength(value) <= maxBytes) return { value, truncated: false };
  let bytes = 0;
  let result = '';
  for (const scalar of value) {
    const width = utf8ByteLength(scalar);
    if (bytes + width > maxBytes) break;
    result += scalar;
    bytes += width;
  }
  return { value: result, truncated: true };
}

function decodeCursor(value: string | null): CognitionWorkshopCursor | null {
  if (value === null) return null;
  if (value.length > COGNITION_WORKSHOP_CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new CognitionWorkshopCursorInvalid();
  }
  try {
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.byteLength > COGNITION_WORKSHOP_CURSOR_MAX_DECODED_BYTES) {
      throw new CognitionWorkshopCursorInvalid();
    }
    const parsed = CursorSchema.safeParse(JSON.parse(decoded.toString('utf8')));
    if (parsed.success) return parsed.data;
  } catch {
    // The stable typed error is emitted below.
  }
  throw new CognitionWorkshopCursorInvalid();
}

const encodeCursor = (cursor: CognitionWorkshopCursor | null): string | null =>
  cursor === null ? null : Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');

/** Cognition-owned content-safe process view; HTTP only serializes this DTO. */
export class CognitionWorkshop {
  constructor(
    private readonly repository: CognitionWorkshopRepository,
    private readonly canonicalDirectSignalCount: (input: {
      readonly evidenceSpanIds: readonly string[];
      readonly normativeText: string;
      readonly payloadDigest: string;
      readonly temporalValidity: TemporalValidity;
    }) => number,
    private readonly sourceEvidence: Pick<CognitionEvidencePort, 'evidenceProvenance'>,
  ) {}

  private currentProvenance(evidenceSpanIds: readonly string[]): EvidenceProvenanceProjection | null {
    try {
      return this.sourceEvidence.evidenceProvenance(evidenceSpanIds);
    } catch (error) {
      if (error instanceof SourceEvidenceReadInvalid) return null;
      throw error;
    }
  }

  inspect(operationId: string, input: { readonly cursor?: string | null; readonly limit?: number } = {}): CognitionWorkshopDetail | null {
    if (operationId.length < 1 || operationId.length > COGNITION_WORKSHOP_ID_MAX_CHARS) {
      throw new CognitionWorkshopCursorInvalid();
    }
    const limit = input.limit ?? COGNITION_WORKSHOP_PAGE_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > COGNITION_WORKSHOP_PAGE_MAX) {
      throw new CognitionWorkshopCursorInvalid();
    }
    const cursor = decodeCursor(input.cursor ?? null);
    if (cursor !== null && cursor.operationId !== operationId) {
      throw new CognitionWorkshopCursorInvalid();
    }
    const process = this.repository.readWorkshopProcess(operationId, cursor, limit);
    if (process === null) return null;
    const { operation } = process;
    const attempt = Math.max(1, operation.retryCount + 1);
    const failureReasonCode = cognitionWorkshopOperationReasonCode(operation.failureCode ?? operation.lastErrorCode);
    const terminalReasonCode = failureReasonCode ?? cognitionWorkshopOperationReasonCode(process.finalDetailCode);
    return {
      operationId,
      trigger: {
        triggerId: operation.triggerId,
        triggerKind: operation.triggerKind,
        sourceId: operation.sourceId,
        sourceRevisionId: operation.sourceRevisionId,
        createdAtMs: operation.triggerCreatedAtMs,
        requestIdFingerprint: operation.requestIdFingerprint,
      },
      operation: {
        kind: operation.operationKind,
        state: operation.state,
        attempt,
        interpretationRounds: operation.interpretationRounds,
        effectiveMaxRounds: operation.effectiveMaxRounds,
        unknownAttemptCount: process.unknownAttemptCount,
        guidanceAssetId: operation.guidanceAssetId,
        policyEvaluationId: operation.policyEvaluationId,
        createdAtMs: operation.createdAtMs,
        startedAtMs: operation.startedAtMs,
        finishedAtMs: operation.finishedAtMs,
        deadlineMs: operation.waitingDeadlineMs,
        terminalReasonCode,
      },
      failure:
        failureReasonCode === null
          ? null
          : {
              stage: 'OPERATION',
              errorCode: failureReasonCode,
              retryable: operation.state === 'retry_pending',
              attempt,
              safeMessage: boundedText(null, 1024),
              userAction: boundedText(null, 1024),
            },
      artifacts: process.artifacts.map((artifact): CognitionWorkshopArtifact => {
        switch (artifact.kind) {
          case 'EPISODE':
            return { kind: artifact.kind, ...artifact.record };
          case 'COVERAGE_WINDOW':
            return { kind: artifact.kind, ...artifact.record };
          case 'CONSOLIDATION_CUT':
            return { kind: artifact.kind, ...artifact.record };
          case 'MODEL_CALL':
            return {
              kind: artifact.kind,
              modelCallId: artifact.record.modelCallId,
              callKind: artifact.record.callKind,
              modelPurpose: artifact.record.modelPurpose,
              consolidationJudgment: artifact.record.consolidationJudgment,
              modelProfileFingerprint: artifact.record.modelProfileFingerprint,
              attempt: artifact.record.httpAttempts,
              roundNo: artifact.record.roundNo,
              usageCompleteness: artifact.record.usageCompleteness,
              durationMs: artifact.record.latencyMs,
              outcome: artifact.record.status,
              inputTokenCount: artifact.record.inputTokenCount,
              outputTokenCount: artifact.record.outputTokenCount,
              costMicrounits: artifact.record.costMicrounits,
            };
          case 'INTERPRETATION':
            return {
              kind: artifact.kind,
              interpretationId: artifact.record.interpretationId,
              proposedType: artifact.record.proposedType,
              applicabilitySummary: boundedText(artifact.record.applicability.summary, 512),
              allowedInfluence: artifact.record.proposedAllowedInfluence,
              temporalValidity: artifact.record.temporalValidity,
              assertionStatus: artifact.record.assertionStatus,
              confidence: 1 - artifact.record.uncertainty,
              rationaleSummary: boundedText(artifact.record.rationaleSummary, 512),
            };
          case 'PROPOSAL': {
            const standard = artifact.record.judgmentStandard;
            const citedSpanIds = artifact.record.evidenceSpans.filter((span) => span.sourceId !== null).map((span) => span.evidenceSpanId);
            const provenance = standard === null ? null : this.currentProvenance(citedSpanIds);
            const episodeCount = new Set(provenance?.items.map((item) => item.decisionEpisodeKey)).size;
            const groupCount = new Set(provenance?.items.flatMap((item) => (item.provenanceGroupKey === null ? [] : [item.provenanceGroupKey]))).size;
            return {
              kind: artifact.kind,
              proposalId: artifact.record.proposalId,
              statement: boundedText(artifact.record.statement, 4096),
              type: artifact.record.type,
              applicabilitySummary: boundedText(artifact.record.applicability.summary, 512),
              allowedInfluence: artifact.record.allowedInfluence,
              temporalValidity: artifact.record.temporalValidity,
              uncertainty: artifact.record.uncertainty,
              evidenceSpans: artifact.record.evidenceSpans,
              disposition: artifact.record.disposition,
              judgmentStandard:
                standard === null
                  ? null
                  : {
                      payload: standard.payload,
                      authorEvidenceSpanId: standard.authorEvidenceSpanId,
                      applicabilityEvidenceSpanIds: standard.applicabilityEvidenceSpanIds,
                      decisionEpisodeCount: episodeCount,
                      provenanceGroupCount: groupCount,
                      groupProjectionGeneration: provenance?.groupProjectionGeneration ?? standard.groupProjectionGeneration,
                      sourceCutDigest: provenance?.sourceCutDigest ?? null,
                      admissionReasonCode: standard.admissionReasonCode,
                      evidenceEligible: standard.evidenceEligible,
                    },
              projection:
                standard === null
                  ? null
                  : deriveJudgmentStandardProjectionV1({
                      currentRevision: false,
                      proposal: true,
                      exactUserNormBasisReadable:
                        standard.evidenceEligible &&
                        standard.authorEvidenceSpanId !== null &&
                        artifact.record.evidenceSpans.some((span) => span.evidenceSpanId === standard.authorEvidenceSpanId && span.sourceId !== null),
                      materialApplicabilityCovered:
                        standard.evidenceEligible &&
                        standard.applicabilityEvidenceSpanIds.every((spanId) =>
                          artifact.record.evidenceSpans.some((span) => span.evidenceSpanId === spanId && span.sourceId !== null),
                        ),
                      normativeText: artifact.record.statement,
                      payload: standard.payload,
                      independentDecisionEpisodeCount: episodeCount,
                      independentProvenanceGroupCount: groupCount,
                      canonicalDirectSignalCount: this.canonicalDirectSignalCount({
                        evidenceSpanIds: citedSpanIds,
                        normativeText: artifact.record.statement,
                        payloadDigest: judgmentStandardPayloadDigest(standard.payload),
                        temporalValidity: artifact.record.temporalValidity,
                      }),
                      materialChallengePresent: standard.materialChallengePresent,
                      temporalReviewDue:
                        artifact.record.temporalValidity.kind === 'EXPIRES_AT'
                          ? artifact.record.temporalValidity.expiresAtMs <= Date.now()
                          : artifact.record.temporalValidity.kind === 'EFFECTIVE_DURING'
                            ? artifact.record.temporalValidity.expiresAtMs <= Date.now()
                            : false,
                    }),
            };
          }
          case 'RELATION_CANDIDATE':
            return {
              kind: artifact.kind,
              candidateId: artifact.record.candidateId,
              fromCognitionId: artifact.record.fromCognitionId,
              fromRevisionId: artifact.record.fromRevisionId,
              toCognitionId: artifact.record.toCognitionId,
              toRevisionId: artifact.record.toRevisionId,
              relationType: artifact.record.relationType,
              confidence: artifact.record.confidence,
              explanation: boundedText(artifact.record.explanation, 1024),
              state: artifact.record.state,
            };
          case 'ADMISSION':
            return {
              kind: artifact.kind,
              admissionId: artifact.record.admissionId,
              decision: artifact.record.decision,
              reasonCode: artifact.record.reasonCode,
              explanation: boundedText(artifact.record.explanation, 1024),
              resultCognitionId: artifact.record.resultCognitionId,
              resultRevisionId: artifact.record.resultRevisionId,
              createdAtMs: artifact.record.createdAtMs,
            };
          default: {
            const exhaustive: never = artifact;
            return exhaustive;
          }
        }
      }),
      nextCursor: encodeCursor(process.nextCursor),
    };
  }
}
