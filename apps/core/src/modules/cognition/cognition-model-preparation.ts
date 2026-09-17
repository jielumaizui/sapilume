export interface CognitionModelPreparation {
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
  readonly targetSpanIds: readonly string[];
  readonly contextSpanIds: readonly string[];
  readonly candidateRevisionIds: readonly string[];
  readonly referenceTimeMs: number;
  readonly inputBindingDigest: string;
  readonly attemptLimit: number;
  readonly repairLimit: number;
}
