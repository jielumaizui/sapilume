export interface EvolutionAttemptIdentity {
  readonly attemptId: string;
  readonly ownerKind: 'EV_WORK' | 'ACTION_EVALUATION';
  readonly workId: string;
  readonly claimToken: string;
  readonly unitKey: string;
  readonly arm: 'BASELINE' | 'CANDIDATE' | 'SHARED' | 'QUALIFICATION' | 'PROPOSAL';
  readonly callKind:
    | 'QUERY_EMBEDDING'
    | 'RERANK'
    | 'EVIDENCE_QA'
    | 'QA_QUALIFICATION'
    | 'GUIDANCE_PROPOSAL'
    | 'CG_INTERPRETATION'
    | 'CG_CONSOLIDATION'
    | 'CAPABILITY_BUILD'
    | 'PROBLEM_ANALYSIS';
  readonly roundNo: number;
  readonly ordinal: number;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly inputPermissions?: readonly Pick<
    import('../data-lifecycle/model-input-permission.js').ModelInputPermission,
    'permissionId' | 'permissionGeneration'
  >[];
  readonly destinationFingerprint: string;
  readonly budgetRevision: number;
  readonly reservedTokens?: number;
}

export class EvolutionBudgetUnavailable extends Error {
  get code(): string {
    return `EVOLUTION_${this.kind}_BUDGET_${this.reason === 'WAIT_NEXT_DAY' ? 'WAIT_NEXT_DAY' : 'CONFIGURATION_REQUIRED'}`;
  }
  constructor(
    readonly reason: 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED',
    readonly kind: 'MODEL' | 'COMPUTE' = 'MODEL',
  ) {
    super('The learning budget is unavailable');
  }
}

export function evolutionBudgetWaitReason(code: string): 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED' | null {
  return ['EVOLUTION_MODEL_BUDGET_WAIT_NEXT_DAY', 'EVOLUTION_COMPUTE_BUDGET_WAIT_NEXT_DAY'].includes(code)
    ? 'WAIT_NEXT_DAY'
    : ['EVOLUTION_MODEL_BUDGET_CONFIGURATION_REQUIRED', 'EVOLUTION_COMPUTE_BUDGET_CONFIGURATION_REQUIRED'].includes(code)
      ? 'BUDGET_CONFIGURATION_REQUIRED'
      : null;
}

export interface EvolutionModelAttemptRepository {
  currentModelBudgetRevision(): number;
  modelCallBudget(
    workId: string,
    claimToken: string,
    maxAttempts: number,
    nowMs: number,
    ownerKind?: EvolutionAttemptIdentity['ownerKind'],
  ): 'READY' | 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED' | 'CLAIM_STALE';
  reserveModelAttempt(input: EvolutionAttemptIdentity, nowMs: number, authorized: () => boolean): void;
  sendModelAttempt(attemptId: string, claimToken: string, nowMs: number, authorized: () => boolean): void;
  settleModelAttempt(input: {
    readonly attemptId: string;
    readonly state: 'COMPLETED' | 'FAILED';
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly latencyMs: number;
    readonly errorCode: string | null;
    readonly nowMs: number;
  }): void;
}
