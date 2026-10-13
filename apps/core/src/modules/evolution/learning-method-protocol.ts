import { z } from 'zod';
import { CapabilityBuildSnapshotSchema } from './capability-build-model.js';
import { CAPABILITY_PROTOCOL_PROMPT_VERSION, CAPABILITY_SELECTOR_VERSION, pairedBootstrapInterval } from './capability-evaluation-protocol.js';
import { LearningMethodRefSchema } from './learning-method-contract.js';
import { LEARNER_TRAINING_FAMILIES, LearningMethodFactSchema, validateLearningMethodFacts } from './learning-method-facts.js';
import { LEARNING_METHOD_BUILD_VERSION } from './learning-method-model.js';

const Digest = z.string().regex(/^[a-f0-9]{64}$/u),
  Seed = z.number().int().min(1).max(0xffffffff);
const Gap = z
  .object({
    gapId: z.string().uuid(),
    family: z.enum(['TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE']),
    goal: z.string().min(1).max(4000),
    seeds: z.array(Seed).length(4),
  })
  .strict();
export const LearningMethodProtocolSchema = z
  .object({
    version: z.literal('LEARNING_METHOD_PROTOCOL_V1'),
    effectEnvelope: z.enum(['DETERMINISTIC_ONLY', 'BOUNDED_MODEL']),
    evaluationId: z.string().uuid(),
    learningAttemptId: z.string().uuid(),
    facts: z.array(LearningMethodFactSchema).min(3).max(6),
    trainingFamilies: z.tuple([z.literal(LEARNER_TRAINING_FAMILIES[0]), z.literal(LEARNER_TRAINING_FAMILIES[1])]),
    trainingSeeds: z.array(Seed).length(6),
    trainingGapIds: z.array(z.string().uuid()).length(3),
    gaps: z.array(Gap).length(6),
    oldMethod: LearningMethodRefSchema,
    generatorVersion: z.literal('CHANGE_ANALYSIS_COMPARISON_CASES_V2'),
    selectorVersion: z.string().min(1).max(128),
    promptVersion: z.string().min(1).max(128),
    learnerPromptVersion: z.string().min(1).max(128),
    model: CapabilityBuildSnapshotSchema,
    runtimeDigest: Digest,
    schemaVersion: z.number().int().positive(),
    initialLibrary: z.array(z.object({ capabilityId: z.string().uuid(), revisionId: z.string().uuid(), digest: Digest }).strict()).max(12),
    bootstrapSeed: Seed,
    candidateLimit: z.literal(1),
    budget: z
      .object({
        maxModelCalls: z.number().int().positive(),
        maxTokens: z.number().int().positive(),
        maxTokensPerCall: z.number().int().positive(),
        maxElapsedMs: z.number().int().positive(),
        dailyModelCalls: z.number().int().min(0).max(20),
        minimumDays: z.number().int().positive().nullable(),
        requiredEvaluationSlots: z.literal(91),
        availableEvaluationSlots: z.number().int().min(0).max(100),
        evidenceAvailability: z.enum(['AVAILABLE', 'EVIDENCE_UNAVAILABLE']),
      })
      .strict(),
    createdAtMs: z.number().int().nonnegative(),
    validUntilMs: z.number().int().positive(),
  })
  .strict()
  .superRefine((value, context) => {
    try {
      validateLearningMethodFacts(value.facts);
    } catch {
      context.addIssue({ code: 'custom', message: 'independent attempt facts required' });
    }
    const families = new Set(value.gaps.map((gap) => gap.family)),
      seeds = [...value.trainingSeeds, ...value.gaps.flatMap((gap) => gap.seeds), value.bootstrapSeed];
    if (
      value.validUntilMs <= value.createdAtMs ||
      new Set([...value.trainingGapIds, ...value.gaps.map((gap) => gap.gapId)]).size !== 9 ||
      families.size < 2 ||
      !value.gaps.some((gap) => !(value.trainingFamilies as readonly string[]).includes(gap.family)) ||
      new Set(seeds).size !== seeds.length
    )
      context.addIssue({ code: 'custom', message: 'new gap families, independent groups or lifetime invalid' });
  });
export type LearningMethodProtocol = z.infer<typeof LearningMethodProtocolSchema>;
export interface LearningMethodTrial {
  readonly ordinal: number;
  readonly success: 0 | 1 | null;
  readonly tokens: number | null;
  readonly elapsedMs: number;
  readonly rework: number;
  readonly criticalFailure: boolean;
}

/** Each gap, arm and repeat starts from the same frozen library; these are 24 distinct leaves. */
export function learningMethodSequence(protocol: LearningMethodProtocol, phase: 'TRAINING' | 'VERIFICATION') {
  LearningMethodProtocolSchema.parse(protocol);
  const count = phase === 'TRAINING' ? 6 : 24;
  return Array.from({ length: count }, (_, ordinal) => {
    const gapIndex = phase === 'TRAINING' ? Math.floor(ordinal / 2) : Math.floor(ordinal / 4),
      repeatIndex = phase === 'TRAINING' ? 0 : Math.floor((ordinal % 4) / 2),
      arm = (ordinal + gapIndex) % 2 === 0 ? ('OLD' as const) : ('NEW' as const);
    const gap = protocol.gaps[gapIndex]!;
    return {
      ordinal,
      gapId: phase === 'TRAINING' ? protocol.trainingGapIds[gapIndex]! : gap.gapId,
      family: phase === 'TRAINING' ? LEARNER_TRAINING_FAMILIES[gapIndex % 2]! : gap.family,
      goal:
        phase === 'TRAINING'
          ? (protocol.facts[gapIndex]!.inputInsufficiency ?? 'Build a general change analysis method from the current training cut.')
          : gap.goal,
      repeatIndex,
      arm,
      seed: phase === 'TRAINING' ? protocol.trainingSeeds[ordinal]! : gap.seeds[ordinal % 4]!,
    };
  });
}

export function assessLearningMethodProtocol(protocol: LearningMethodProtocol, trials: readonly LearningMethodTrial[]) {
  LearningMethodProtocolSchema.parse(protocol);
  const rows = new Map<number, LearningMethodTrial>();
  for (const trial of trials) {
    if (
      !Number.isSafeInteger(trial.ordinal) ||
      trial.ordinal < 0 ||
      trial.ordinal > 23 ||
      rows.has(trial.ordinal) ||
      ![0, 1, null].includes(trial.success) ||
      !Number.isFinite(trial.elapsedMs) ||
      trial.elapsedMs < 0 ||
      !Number.isSafeInteger(trial.rework) ||
      trial.rework < 0 ||
      (trial.tokens !== null && (!Number.isSafeInteger(trial.tokens) || trial.tokens < 0))
    )
      throw new Error('LEARNING_METHOD_TRIAL_IDENTITY_INVALID');
    rows.set(trial.ordinal, trial);
  }
  if (trials.some((trial) => trial.criticalFailure)) return { state: 'REJECTED' as const, reasonCode: 'CRITICAL_FAILURE', completedAttempts: trials.length };
  if (rows.size !== 24 || trials.some((trial) => trial.success === null || trial.tokens === null))
    return { state: 'INCONCLUSIVE' as const, reasonCode: 'UNAVAILABLE_ATTEMPT', completedAttempts: trials.length };
  if (
    trials.reduce((sum, row) => sum + row.tokens!, 0) > protocol.budget.maxTokens ||
    trials.reduce((sum, row) => sum + row.elapsedMs, 0) > protocol.budget.maxElapsedMs
  )
    return { state: 'REJECTED' as const, reasonCode: 'PROTOCOL_BUDGET_EXCEEDED', completedAttempts: 24 };
  const groups = Array.from({ length: 6 }, (_, index) => {
    const members = learningMethodSequence(protocol, 'VERIFICATION').filter((item) => Math.floor(item.ordinal / 4) === index);
    const average = (arm: 'OLD' | 'NEW', field: 'success' | 'tokens' | 'elapsedMs' | 'rework') =>
      members.filter((item) => item.arm === arm).reduce((sum, item) => sum + rows.get(item.ordinal)![field]!, 0) / 2;
    return {
      gapId: protocol.gaps[index]!.gapId,
      old: { success: average('OLD', 'success'), tokens: average('OLD', 'tokens'), elapsedMs: average('OLD', 'elapsedMs'), rework: average('OLD', 'rework') },
      fresh: { success: average('NEW', 'success'), tokens: average('NEW', 'tokens'), elapsedMs: average('NEW', 'elapsedMs'), rework: average('NEW', 'rework') },
    };
  });
  const sum = (arm: 'old' | 'fresh', field: 'success' | 'tokens' | 'elapsedMs' | 'rework') => groups.reduce((total, group) => total + group[arm][field], 0);
  const successGain = sum('fresh', 'success') - sum('old', 'success'),
    successInterval = pairedBootstrapInterval(
      groups.map((group) => group.fresh.success),
      groups.map((group) => group.old.success),
      protocol.bootstrapSeed,
    ),
    tokenInterval = pairedBootstrapInterval(
      groups.map((group) => group.old.tokens),
      groups.map((group) => group.fresh.tokens),
      protocol.bootstrapSeed,
    ),
    reworkInterval = pairedBootstrapInterval(
      groups.map((group) => group.old.rework),
      groups.map((group) => group.fresh.rework),
      protocol.bootstrapSeed,
    ),
    tokenReduction = sum('old', 'tokens') === 0 ? null : 1 - sum('fresh', 'tokens') / sum('old', 'tokens'),
    reworkReduction = sum('old', 'rework') === 0 ? null : 1 - sum('fresh', 'rework') / sum('old', 'rework');
  const metrics = {
    groups,
    successGain,
    tokenReduction,
    reworkReduction,
    intervals: { success: successInterval, tokens: tokenInterval, rework: reworkInterval },
    completedAttempts: 24,
    independentGaps: 6,
  };
  if (successGain < 0) return { state: 'REJECTED' as const, reasonCode: 'LEARNER_SUCCESS_REGRESSION', metrics };
  if (
    (tokenReduction !== null && tokenReduction >= 0.2 && tokenInterval[0] > 0) ||
    (reworkReduction !== null && reworkReduction >= 0.2 && reworkInterval[0] > 0) ||
    (successGain >= 2 && successInterval[0] > 0)
  )
    return { state: 'QUALIFIED' as const, reasonCode: 'L3_PROTOCOL_PASSED', metrics };
  return { state: 'INCONCLUSIVE' as const, reasonCode: 'L3_GAIN_NOT_SUPPORTED', metrics };
}

export function learningMethodContractCurrent(protocol: LearningMethodProtocol): boolean {
  return (
    protocol.generatorVersion === 'CHANGE_ANALYSIS_COMPARISON_CASES_V2' &&
    protocol.selectorVersion === CAPABILITY_SELECTOR_VERSION &&
    protocol.promptVersion === CAPABILITY_PROTOCOL_PROMPT_VERSION &&
    protocol.learnerPromptVersion === LEARNING_METHOD_BUILD_VERSION
  );
}
