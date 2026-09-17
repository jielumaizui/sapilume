import type { CognitionModelPreparation } from './cognition-model-preparation.js';

export interface CognitionFailureTrace {
  readonly operationId: string;
  readonly createdAtMs: number;
  readonly terminalAtMs: number;
  readonly terminalSeq: number;
  readonly state: 'completed' | 'failed';
  readonly failureCode: string | null;
  readonly effectiveMaxRounds: number | null;
  readonly guidanceAssetId: string | null;
  readonly policyCandidateId: string | null;
  readonly policyEvaluationId: string | null;
  readonly sourceRefs: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
  readonly preparation: CognitionModelPreparation | null;
  readonly orphanAttemptCount: number;
  readonly rounds: readonly {
    readonly roundNo: number;
    readonly modelCallId: string;
    readonly status: 'SUCCEEDED' | 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE' | 'ABORTED';
    readonly inputBindingDigest: string | null;
    readonly attemptLimit: number | null;
    readonly repairLimit: number | null;
    readonly httpAttempts: number;
    readonly repairUsed: number;
    readonly latencyMs: number;
    readonly attempts: readonly {
      readonly ordinal: number;
      readonly roundNo: number;
      readonly state: 'COMPLETED' | 'FAILED' | 'SENT' | 'UNKNOWN';
      readonly profileId: string;
      readonly profileGeneration: number;
      readonly destinationFingerprint: string;
    }[];
  }[];
}
