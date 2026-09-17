import { freezeCognitionGroupedCut } from './cognition-grouped-cut.js';

export interface CognitionCorrectionSignal {
  readonly signalId: number;
  readonly commandId: string;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly cognitionId: string;
  readonly groupKeys: readonly string[];
  readonly successorRevisionId: string;
  readonly originalOperationId: string;
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
}

export type CognitionGuidanceUnit = CognitionCorrectionSignal & {
  readonly groupId: string;
  readonly split: 'TRAINING' | 'VERIFICATION';
};

/** Fixes the split before any correction body reaches the proposal model. */
export function freezeCognitionGuidanceCut(signals: readonly CognitionCorrectionSignal[]): readonly CognitionGuidanceUnit[] | null {
  return freezeCognitionGroupedCut(
    signals.map((signal) => ({ ...signal, stableId: String(signal.signalId) })),
    4,
  );
}
