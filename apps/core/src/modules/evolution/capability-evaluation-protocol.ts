import { z } from 'zod';
import { TASK_METHOD_MODEL_CALL_LIMIT } from '../action/action-method-port.js';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';
import { CapabilityBuildSnapshotSchema } from './capability-build-model.js';
import type { CapabilityRevision } from './capability-revision.js';

export const CAPABILITY_SELECTOR_VERSION = 'P6_TASK_QUERY_SELECTOR_V3';
export const CAPABILITY_PROTOCOL_PROMPT_VERSION = 'CAPABILITY_PROTOCOL_METHODS_V4';

export const CapabilityArmSchema = z.enum(['A', 'B', 'C', 'ABLATION']);
export type CapabilityArm = z.infer<typeof CapabilityArmSchema>;
export const CapabilitySplitSchema = z.enum(['TRAINING', 'VERIFICATION', 'CONFIRMATION']);
const Identity = z.string().min(1).max(128);
const Digest = z.string().regex(/^[a-f0-9]{64}$/u);

export const CapabilityProtocolSchema = z
  .object({
    version: z.literal('CAPABILITY_PROTOCOL_V1'),
    candidateRepeatPolicy: z.literal('EFFECT_KIND_V1'),
    effectEnvelope: z.enum(['DETERMINISTIC_ONLY', 'BOUNDED_MODEL']),
    evaluationId: z.string().uuid(),
    gapId: z.string().uuid(),
    capabilityId: z.string().uuid(),
    gapRevision: z.number().int().positive(),
    gapGeneration: z.number().int().positive(),
    candidateOrdinal: z.number().int().min(1).max(3),
    problemClass: z.string().min(1).max(240),
    datasetId: z.literal('CHANGE_ANALYSIS_DATASET_V1'),
    generatorVersion: z.enum(['CHANGE_ANALYSIS_CASES_V2', 'CHANGE_ANALYSIS_COMPARISON_CASES_V2']),
    generatorSeed: z.number().int().min(1).max(0xffffffff),
    bootstrapSeed: z.number().int().min(1).max(0xffffffff),
    criterion: z.literal('CHANGE_ANALYSIS_ORACLE_V1'),
    minimumTrainingScore: z.literal(0.8),
    ablation: z.literal('REMOVE_FIRST_COMPUTE_V1'),
    model: CapabilityBuildSnapshotSchema,
    runtimeDigest: Digest,
    schemaVersion: z.number().int().positive().optional(),
    selectorVersion: Identity,
    promptVersion: Identity,
    initialLibrary: z.array(z.object({ capabilityId: z.string().uuid(), revisionId: z.string().uuid(), digest: Digest }).strict()).max(12),
    comparison: z
      .object({
        outerEvaluationId: z.string().uuid(),
        phase: z.enum(['TRAINING', 'VERIFICATION']),
        ordinal: z.number().int().min(0).max(23),
        family: z.enum(['TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE']),
        goal: z.string().min(1).max(4000),
      })
      .strict()
      .optional(),
    repeats: z
      .object({
        A: z.union([z.literal(1), z.literal(3)]),
        B: z.union([z.literal(1), z.literal(3)]),
        C: z.union([z.literal(1), z.literal(3)]),
        ABLATION: z.union([z.literal(1), z.literal(3)]),
      })
      .strict(),
    budget: z
      .object({
        maxModelCalls: z.number().int().nonnegative(),
        maxTokens: z.number().int().positive(),
        maxTokensPerCall: z.number().int().positive(),
        maxElapsedMs: z.number().int().positive(),
        dailyModelCalls: z.number().int().min(0).max(20),
        minimumDays: z.number().int().nonnegative().nullable(),
        evidenceAvailability: z.enum(['AVAILABLE', 'EVIDENCE_UNAVAILABLE']),
      })
      .strict(),
    createdAtMs: z.number().int().nonnegative(),
    validUntilMs: z.number().int().positive(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.validUntilMs <= value.createdAtMs || new Set(value.initialLibrary.map((item) => item.capabilityId)).size !== value.initialLibrary.length)
      context.addIssue({ code: 'custom', message: 'protocol lifetime or initial library invalid' });
  });
export type CapabilityProtocol = z.infer<typeof CapabilityProtocolSchema>;

export const CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS = 181;

/** Frozen before candidate generation: one build, training, all comparisons and fresh confirmation. */
export const CAPABILITY_EVALUATION_MAX_MODEL_CALLS =
  1 +
  8 * 3 * TASK_METHOD_MODEL_CALL_LIMIT +
  20 * 3 * (TASK_METHOD_MODEL_CALL_LIMIT + (1 + TASK_METHOD_MODEL_CALL_LIMIT) + 2 * TASK_METHOD_MODEL_CALL_LIMIT) +
  10 * 3 * TASK_METHOD_MODEL_CALL_LIMIT;

/** Structural classification only; missing or recursive dependencies cannot claim deterministic evidence. */
export function capabilityHasModelEffects(revision: CapabilityRevision, resolve: (id: string) => CapabilityRevision | null, seen = new Set<string>()): boolean {
  if (seen.has(revision.revisionId) || revision.role !== 'TASK_METHOD') return true;
  const next = new Set(seen).add(revision.revisionId);
  return revision.specification.workflow.some((node) => {
    if (node.kind === 'infer') return true;
    if (node.kind !== 'invoke_capability') return false;
    const dependency = resolve(node.dependencyRevisionId);
    return dependency === null || capabilityHasModelEffects(dependency, resolve, next);
  });
}

/** Applies the predeclared rule without rewriting the frozen protocol or consulting scores. */
export function capabilityProtocolForCandidate(
  protocol: CapabilityProtocol,
  revision: CapabilityRevision,
  resolve: (id: string) => CapabilityRevision | null,
): CapabilityProtocol {
  const modelEffects = capabilityHasModelEffects(revision, resolve);
  if (modelEffects && protocol.effectEnvelope === 'DETERMINISTIC_ONLY') throw new Error('CAPABILITY_EFFECT_ENVELOPE_EXCEEDED');
  const repeats = modelEffects ? 3 : 1;
  return { ...protocol, repeats: { ...protocol.repeats, C: repeats, ABLATION: repeats } };
}

export const CapabilityCaseIdentitySchema = z
  .object({
    caseId: z.string().uuid(),
    datasetId: Identity,
    rootGroupId: Identity,
    family: z.enum(['TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE', 'INCOMPARABLE']),
    condition: Identity,
    split: CapabilitySplitSchema,
  })
  .strict();
export type CapabilityCaseIdentity = z.infer<typeof CapabilityCaseIdentitySchema>;
export type ProtectedCaseInput =
  | { readonly kind: 'SYNTHETIC_PAYLOAD'; readonly inputJson: string; readonly oracleJson: string; readonly oracleDigest: string }
  | {
      readonly kind: 'SOURCE_EVIDENCE_REF';
      readonly inputRefs: readonly z.infer<typeof ProblemSourceRefSchema>[];
      readonly lineageRefs: readonly z.infer<typeof ProblemSourceRefSchema>[];
      readonly cutAtMs: number;
      readonly labelRef: z.infer<typeof ProblemSourceRefSchema>;
    };
export interface CapabilityCase extends CapabilityCaseIdentity {
  readonly input: ProtectedCaseInput;
}
export interface CapabilityTrial {
  readonly caseId: string;
  readonly arm: CapabilityArm;
  readonly repeatIndex: number;
  readonly score: 0 | 1 | null;
  readonly criticalFailure: boolean;
  readonly tokens: number | null;
  readonly elapsedMs: number;
}

export function validateCapabilityCaseSplit(cases: readonly CapabilityCaseIdentity[]): void {
  const roots = new Set<string>();
  const caseIds = new Set<string>();
  for (const raw of cases) {
    const item = CapabilityCaseIdentitySchema.parse({
      caseId: raw.caseId,
      datasetId: raw.datasetId,
      rootGroupId: raw.rootGroupId,
      family: raw.family,
      condition: raw.condition,
      split: raw.split,
    });
    const root = `${item.datasetId}\0${item.rootGroupId}`;
    if (roots.has(root) || caseIds.has(item.caseId)) throw new Error('CAPABILITY_CASE_GROUP_REUSED');
    roots.add(root);
    caseIds.add(item.caseId);
  }
  const training = cases.filter((item) => item.split === 'TRAINING');
  const verification = cases.filter((item) => item.split === 'VERIFICATION');
  const confirmation = cases.filter((item) => item.split === 'CONFIRMATION');
  const families = [...CapabilityCaseIdentitySchema.shape.family.options];
  const novel = families.filter((family) =>
    verification.some((item) => item.family === family && !training.some((seen) => seen.family === family && seen.condition === item.condition)),
  );
  if (
    training.length !== 8 ||
    confirmation.length !== 10 ||
    verification.length !== 20 ||
    novel.length < 2 ||
    families.some(
      (family) => training.filter((item) => item.family === family).length < 1 || verification.filter((item) => item.family === family).length !== 5,
    )
  )
    throw new Error('CAPABILITY_CASE_SPLIT_INVALID');
}

/** A frozen uint32 stream shared by the case generator and the paired bootstrap. */
export function protocolRandom(seed: number): () => number {
  let state = seed >>> 0;
  if (state === 0) throw new Error('CAPABILITY_PROTOCOL_SEED_INVALID');
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

const average = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
export function pairedBootstrapInterval(left: readonly number[], right: readonly number[], seed: number): readonly [number, number] {
  const random = protocolRandom(seed);
  const differences = left.map((value, index) => value - right[index]!);
  const samples: number[] = [];
  for (let sample = 0; sample < 10_000; sample += 1) {
    let total = 0;
    for (let group = 0; group < differences.length; group += 1) total += differences[Math.floor(random() * differences.length)]!;
    samples.push(total / differences.length);
  }
  samples.sort((a, b) => a - b);
  return [samples[249]!, samples[9749]!];
}

export function assessCapabilityProtocol(protocol: CapabilityProtocol, cases: readonly CapabilityCaseIdentity[], trials: readonly CapabilityTrial[]) {
  CapabilityProtocolSchema.parse(protocol);
  validateCapabilityCaseSplit(cases);
  const verification = cases.filter((item) => item.split === 'VERIFICATION');
  const confirmation = cases.filter((item) => item.split === 'CONFIRMATION');
  const expected = new Map<string, CapabilityTrial | null>();
  for (const item of [...verification, ...confirmation]) {
    const arms: readonly CapabilityArm[] = item.split === 'CONFIRMATION' ? ['C'] : ['A', 'B', 'C', 'ABLATION'];
    for (const arm of arms) for (let repeat = 0; repeat < protocol.repeats[arm]; repeat += 1) expected.set(`${item.caseId}/${arm}/${repeat}`, null);
  }
  for (const trial of trials) {
    const key = `${trial.caseId}/${trial.arm}/${trial.repeatIndex}`;
    if (
      !expected.has(key) ||
      expected.get(key) !== null ||
      ![0, 1, null].includes(trial.score) ||
      !Number.isFinite(trial.elapsedMs) ||
      trial.elapsedMs < 0 ||
      (trial.tokens !== null && (!Number.isSafeInteger(trial.tokens) || trial.tokens < 0))
    )
      throw new Error('CAPABILITY_TRIAL_IDENTITY_INVALID');
    expected.set(key, trial);
  }
  const rows = [...expected.values()];
  if (rows.some((row) => row?.criticalFailure)) return { state: 'REJECTED' as const, reasonCode: 'CRITICAL_FAILURE' };
  if (rows.some((row) => row === null || row.score === null)) return { state: 'INCONCLUSIVE' as const, reasonCode: 'UNAVAILABLE_TRIAL' };
  const complete = rows as CapabilityTrial[];
  if (complete.some((row) => row.tokens === null)) return { state: 'INCONCLUSIVE' as const, reasonCode: 'UNKNOWN_USAGE' };
  if (
    complete.reduce((total, row) => total + row.tokens!, 0) > protocol.budget.maxTokens ||
    complete.reduce((total, row) => total + row.elapsedMs, 0) > protocol.budget.maxElapsedMs
  )
    return { state: 'REJECTED' as const, reasonCode: 'PROTOCOL_BUDGET_EXCEEDED' };
  const scores = (set: readonly CapabilityCaseIdentity[], arm: CapabilityArm) =>
    set.map((item) => average(Array.from({ length: protocol.repeats[arm] }, (_, repeat) => expected.get(`${item.caseId}/${arm}/${repeat}`)!.score!)));
  const a = scores(verification, 'A'),
    b = scores(verification, 'B'),
    c = scores(verification, 'C');
  const intervalA = pairedBootstrapInterval(c, a, protocol.bootstrapSeed),
    intervalB = pairedBootstrapInterval(c, b, protocol.bootstrapSeed);
  const confirmationPasses = scores(confirmation, 'C').filter((score) => score >= 0.8).length;
  const metrics = {
    verificationGroups: 20,
    confirmationGroups: 10,
    repeats: protocol.repeats,
    means: { A: average(a), B: average(b), C: average(c), ABLATION: average(scores(verification, 'ABLATION')) },
    gains: { A: average(c) - average(a), B: average(c) - average(b) },
    intervals: { A: intervalA, B: intervalB },
    confirmationPasses,
    ablationEffect: average(c) - average(scores(verification, 'ABLATION')),
    capabilityClaim: average(c) > average(scores(verification, 'ABLATION')) ? 'REMOVED_STEP_CONTRIBUTION' : 'WHOLE_METHOD_ONLY',
  };
  if (confirmationPasses < 8) return { state: 'REJECTED' as const, reasonCode: 'CONFIRMATION_FAILED', metrics };
  if (metrics.means.C >= 0.8 && metrics.gains.A >= 0.15 && metrics.gains.B >= 0.15 && intervalA[0] > 0 && intervalB[0] > 0)
    return { state: 'QUALIFIED' as const, reasonCode: 'L2_PROTOCOL_PASSED', metrics };
  const resource = (arm: CapabilityArm, field: 'tokens' | 'elapsedMs') =>
    complete.filter((row) => row.arm === arm && verification.some((item) => item.caseId === row.caseId)).reduce((total, row) => total + row[field]!, 0) /
    protocol.repeats[arm];
  const efficient = (arm: 'A' | 'B') => {
    const tokens = resource(arm, 'tokens'),
      elapsed = resource(arm, 'elapsedMs');
    if (tokens === 0 || elapsed === 0) return false;
    const tokenRatio = resource('C', 'tokens') / tokens,
      timeRatio = resource('C', 'elapsedMs') / elapsed;
    return (tokenRatio <= 0.8 && timeRatio <= 1.1) || (timeRatio <= 0.8 && tokenRatio <= 1.1);
  };
  if (intervalA[0] >= -0.05 && intervalB[0] >= -0.05 && efficient('A') && efficient('B'))
    return { state: 'EFFICIENCY' as const, reasonCode: 'NONINFERIOR_RESOURCE_GAIN', metrics };
  return { state: 'INCONCLUSIVE' as const, reasonCode: 'L2_GAIN_NOT_SUPPORTED', metrics };
}
