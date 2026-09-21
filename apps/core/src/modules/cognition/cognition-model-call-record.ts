import { createHash } from 'node:crypto';
import { CognitionWorkInvariantViolation } from './cognition-contract.js';
import type { CognitionModelCallInsert, CognitionRepository } from './cognition-persistence-contract.js';

type ModelCallOutcome = Pick<CognitionModelCallInsert, 'status' | 'errorCode' | 'httpAttempts' | 'repairUsed'>;

/** Retry after an apply crash reuses the persisted success; it never re-egresses. */
export function resumeSuccessfulModelOutput(repository: CognitionRepository, operationId: string, claimToken: string): boolean {
  if (repository.successfulModelOutput(operationId) === null) return false;
  if (
    !repository.transitionOperation(operationId, claimToken, {
      state: 'applying',
      nextRunAtMs: null,
      lastErrorCode: null,
    })
  )
    throw new CognitionWorkInvariantViolation(operationId);
  return true;
}

export function cognitionModelCallRecord(
  input: {
    readonly modelCallId: string;
    readonly operationId: string;
    readonly roundNo: number;
    readonly latencyMs: number;
    readonly profileId: string;
    readonly profileGeneration: number;
    readonly callKind?: CognitionModelCallInsert['callKind'];
    readonly modelPurpose?: CognitionModelCallInsert['modelPurpose'];
    readonly outcome: ModelCallOutcome;
    readonly inputBindingDigest?: string | null;
    readonly attemptLimit?: number | null;
    readonly repairLimit?: number | null;
    readonly attemptSummary?: {
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly completeness: CognitionModelCallInsert['usageCompleteness'];
    };
    readonly createdAtMs: number;
  },
  output: Partial<Pick<CognitionModelCallInsert, 'windowContentResult' | 'windowBoundaryReview' | 'consolidationJudgment'>> = {
    windowContentResult: null,
    windowBoundaryReview: null,
    consolidationJudgment: null,
  },
): CognitionModelCallInsert {
  return {
    modelCallId: input.modelCallId,
    operationId: input.operationId,
    roundNo: input.roundNo,
    latencyMs: input.latencyMs,
    modelProfileFingerprint: createHash('sha256').update(`${input.profileId}\u0000${input.profileGeneration}`, 'utf8').digest('hex'),
    ...input.outcome,
    callKind: input.callKind ?? 'INTERPRETATION',
    modelPurpose: input.modelPurpose ?? (input.callKind === 'CONSOLIDATION' ? 'COGNITION_CONSOLIDATION' : 'COGNITION_INTERPRETATION'),
    inputTokenCount: input.attemptSummary?.inputTokens ?? null,
    outputTokenCount: input.attemptSummary?.outputTokens ?? null,
    costMicrounits: null,
    inputBindingDigest: input.inputBindingDigest ?? null,
    attemptLimit: input.attemptLimit ?? null,
    repairLimit: input.repairLimit ?? null,
    usageCompleteness: input.attemptSummary?.completeness ?? 'UNAVAILABLE',
    windowContentResult: output.windowContentResult ?? null,
    windowBoundaryReview: output.windowBoundaryReview ?? null,
    consolidationJudgment: output.consolidationJudgment ?? null,
    createdAtMs: input.createdAtMs,
  };
}
