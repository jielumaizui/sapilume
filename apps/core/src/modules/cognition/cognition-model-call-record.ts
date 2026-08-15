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
  readonly outcome: ModelCallOutcome;
  readonly createdAtMs: number;
}, window: Pick<CognitionModelCallInsert, 'windowContentResult' | 'windowBoundaryReview'> = {
  windowContentResult: null,
  windowBoundaryReview: null,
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
    modelRole: 'INTERPRETATION',
    inputTokenCount: null,
    outputTokenCount: null,
    costMicrounits: null,
    ...window,
    createdAtMs: input.createdAtMs,
  };
}
