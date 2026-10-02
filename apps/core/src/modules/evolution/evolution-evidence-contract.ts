export interface FrozenContextEvaluationUnit {
  readonly unitId: string;
  readonly groupId: string;
  readonly split: 'TRAINING' | 'VERIFICATION';
  readonly feedbackRefs: readonly { readonly sourceRef: string; readonly sourceVersion: string }[];
  readonly runIds: readonly string[];
  readonly packId?: string;
  readonly controlledInput?: {
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
    readonly commandSourceId: string;
    readonly commandSourceRevisionId: string;
    readonly agentRegistrationId: string;
    readonly maxItems: number;
    readonly outputBudgetChars: number;
    readonly expiresAtMs: number;
  };
}

export interface EvolutionDependency {
  readonly owner: 'SE' | 'AR' | 'CT' | 'CG' | 'DL' | 'UC';
  readonly refKind: 'SOURCE' | 'RUN' | 'PACK' | 'COMMAND' | 'JUDGMENT_STANDARD' | 'EPISODE' | 'GRANT' | 'MODEL_PROFILE';
  readonly refId: string;
  readonly refGeneration: string;
}
