import { createHash } from 'node:crypto';
import type { CognitionModelCallInsert } from './cognition-persistence-contract.js';

type ModelCallOutcome = Pick<
  CognitionModelCallInsert,
  'status' | 'errorCode' | 'httpAttempts' | 'repairUsed'
>;

export function cognitionModelCallRecord(input: {
  readonly modelCallId: string;
  readonly operationId: string;
  readonly roundNo: number;
  readonly latencyMs: number;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly callKind?: CognitionModelCallInsert['callKind'];
  readonly outcome: ModelCallOutcome;
  readonly createdAtMs: number;
}, output: Partial<Pick<
  CognitionModelCallInsert,
  'windowContentResult' | 'windowBoundaryReview' | 'consolidationJudgment'
>> = {
  windowContentResult: null,
  windowBoundaryReview: null,
  consolidationJudgment: null,
}): CognitionModelCallInsert {
  return {
    modelCallId: input.modelCallId,
    operationId: input.operationId,
    roundNo: input.roundNo,
    latencyMs: input.latencyMs,
    modelProfileFingerprint: createHash('sha256')
      .update(`${input.profileId}\u0000${input.profileGeneration}`, 'utf8')
      .digest('hex'),
    ...input.outcome,
    callKind: input.callKind ?? 'INTERPRETATION',
    inputTokenCount: null,
    outputTokenCount: null,
    costMicrounits: null,
    windowContentResult: output.windowContentResult ?? null,
    windowBoundaryReview: output.windowBoundaryReview ?? null,
    consolidationJudgment: output.consolidationJudgment ?? null,
    createdAtMs: input.createdAtMs,
  };
}
