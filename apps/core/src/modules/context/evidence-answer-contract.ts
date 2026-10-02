import { z } from 'zod';
import { ModelInputPermissionSchema } from '../data-lifecycle/model-input-permission.js';
import type { ModelAttemptObserver } from '../cognition/cognition-model-port.js';

export const EVIDENCE_ANSWER_MAX_SPANS = 100;
export const EVIDENCE_ANSWER_MAX_CLAIMS = 8;
export const EVIDENCE_ANSWER_MAX_CITATIONS_PER_CLAIM = 16;
export const EVIDENCE_ANSWER_MAX_CLAIM_CHARS = 1_000;
export const EVIDENCE_ANSWER_PACKAGING_VERSION = 'context-exact-spans-v1';
export const EVIDENCE_ANSWER_SERIALIZER_VERSION = 'evidence-answer-input-v1';
export const EVIDENCE_ANSWER_VALIDATOR_VERSION = 'evidence-answer-validator-v1';
export const EVIDENCE_ANSWER_RENDERER_VERSION = 'evidence-answer-renderer-v2';
export const EVIDENCE_QA_BENCHMARK_VERSION = 'evidence-qa-human-labels-v1';
export const EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE = 1_000;
export const EVIDENCE_QA_MUTABLE_ALIAS_TTL_MS = 24 * 60 * 60 * 1_000;

export const EvidenceAnswerModelIdentityKindSchema = z.enum(['IMMUTABLE_REVISION', 'MUTABLE_ALIAS']);
export type EvidenceAnswerModelIdentityKind = z.infer<typeof EvidenceAnswerModelIdentityKindSchema>;
export type EvidenceAnswerRetrievalMode = `L${0 | 1}V${0 | 1}N${0 | 1}R${0 | 1}`;
export interface EvaluationQaProfileRef {
  readonly profileId: string;
  readonly generation: number;
}

export type EvaluationQaQualificationPlan =
  | { readonly state: 'PROFILE_UNAVAILABLE' | 'PERMISSION_REQUIRED' | 'IDENTITY_KIND_REQUIRED' }
  | {
      readonly state: 'READY' | 'QUALIFIED';
      readonly profileRef: EvaluationQaProfileRef;
      readonly bindingDigest: string;
      readonly modelIdentityKind: EvidenceAnswerModelIdentityKind;
      readonly providerFingerprint?: string | null;
      readonly expiredQualification?: boolean;
      readonly timeoutMs: number;
      readonly caseCount: number;
    };

export interface EvaluationQaQualificationCaseInput {
  readonly plan: Extract<EvaluationQaQualificationPlan, { state: 'READY' | 'QUALIFIED' }>;
  readonly mode: EvidenceAnswerRetrievalMode;
  readonly policyPayloadDigest: string;
  readonly caseIndex: number;
  readonly expectedFingerprint: string | null | undefined;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  readonly attempt: ModelAttemptObserver;
}

export interface EvaluationQaQualificationSaveInput {
  readonly plan: Extract<EvaluationQaQualificationPlan, { state: 'READY' | 'QUALIFIED' }>;
  readonly mode: EvidenceAnswerRetrievalMode;
  readonly policyPayloadDigest: string;
  readonly providerFingerprint: string | null;
  readonly qualifiedAtMs: number;
}
export const EvidenceAnswerRetrievalModeSchema = z.custom<EvidenceAnswerRetrievalMode>(
  (value) => typeof value === 'string' && /^L[01]V[01]N[01]R[01]$/u.test(value),
);

const BINARY_RETRIEVAL_LANE_STATE = [0, 1] as const;

/** The finite executable Evidence Answer denominator for one retrieval binding. */
export function executableEvidenceAnswerRetrievalModes(input: {
  readonly vectorAvailable: boolean;
  readonly rerankerAvailable: boolean;
}): readonly EvidenceAnswerRetrievalMode[] {
  const vectorStates = input.vectorAvailable ? BINARY_RETRIEVAL_LANE_STATE : ([0] as const);
  const rerankerStates = input.rerankerAvailable ? BINARY_RETRIEVAL_LANE_STATE : ([0] as const);
  const modes: EvidenceAnswerRetrievalMode[] = [];
  for (const lexical of BINARY_RETRIEVAL_LANE_STATE) {
    for (const vector of vectorStates) {
      const relationStates = lexical === 1 || vector === 1 ? BINARY_RETRIEVAL_LANE_STATE : ([0] as const);
      for (const relation of relationStates) {
        for (const reranker of rerankerStates) modes.push(`L${lexical}V${vector}N${relation}R${reranker}`);
      }
    }
  }
  return modes;
}

export interface EvidenceAnswerVectorBinding {
  readonly generationId: string;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly modelId: string;
  readonly dimension: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
}

export const EvidenceQaQualificationReceiptSchema = z
  .object({
    qualificationId: z.string().min(1),
    bindingDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    retrievalMode: EvidenceAnswerRetrievalModeSchema,
    profileId: z.string().min(1),
    profileGeneration: z.number().int().positive(),
    modelId: z.string().min(1),
    modelIdentityKind: EvidenceAnswerModelIdentityKindSchema,
    providerFingerprint: z.string().min(1).max(512).nullable(),
    benchmarkVersion: z.literal(EVIDENCE_QA_BENCHMARK_VERSION),
    benchmarkDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    benchmarkThresholdPermille: z.literal(EVIDENCE_QA_BENCHMARK_THRESHOLD_PERMILLE),
    benchmarkCaseCount: z.number().int().positive(),
    benchmarkPassedCount: z.number().int().nonnegative(),
    qualifiedAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((receipt, context) => {
    if (
      receipt.benchmarkPassedCount > receipt.benchmarkCaseCount ||
      receipt.benchmarkPassedCount * 1_000 < receipt.benchmarkCaseCount * receipt.benchmarkThresholdPermille
    ) {
      context.addIssue({ code: 'custom', path: ['benchmarkPassedCount'], message: 'benchmark threshold not met' });
    }
    if (
      (receipt.modelIdentityKind === 'IMMUTABLE_REVISION' && receipt.expiresAtMs !== null) ||
      (receipt.modelIdentityKind === 'MUTABLE_ALIAS' &&
        (receipt.providerFingerprint === null || receipt.expiresAtMs === null || receipt.expiresAtMs <= receipt.qualifiedAtMs))
    ) {
      context.addIssue({ code: 'custom', path: ['expiresAtMs'], message: 'model identity expiry is invalid' });
    }
  });
export type EvidenceQaQualificationReceipt = z.infer<typeof EvidenceQaQualificationReceiptSchema>;

export interface EvidenceQaQualificationRepository {
  save(receipts: readonly EvidenceQaQualificationReceipt[]): void;
  latest(bindingDigest: string, retrievalMode: EvidenceAnswerRetrievalMode): EvidenceQaQualificationReceipt | null;
}

export const EvidenceQaQualificationStatusSchema = z
  .object({
    state: z.enum(['PROFILE_UNAVAILABLE', 'UNQUALIFIED', 'QUALIFIED', 'EXPIRED']),
    qualifiedModes: z.number().int().nonnegative(),
    executableModes: z.number().int().nonnegative(),
    modelIdentityKind: EvidenceAnswerModelIdentityKindSchema.nullable(),
    expiresAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((status, context) => {
    const unavailable = status.state === 'PROFILE_UNAVAILABLE';
    const complete = status.state === 'QUALIFIED' || status.state === 'EXPIRED';
    const receiptFieldsAreConsistent =
      status.qualifiedModes === 0
        ? status.modelIdentityKind === null && status.expiresAtMs === null
        : status.modelIdentityKind !== null &&
          ((status.modelIdentityKind === 'IMMUTABLE_REVISION' && status.expiresAtMs === null) ||
            (status.modelIdentityKind === 'MUTABLE_ALIAS' && status.expiresAtMs !== null));
    if (
      status.qualifiedModes > status.executableModes ||
      !receiptFieldsAreConsistent ||
      (unavailable && (status.qualifiedModes !== 0 || status.executableModes !== 0 || status.modelIdentityKind !== null || status.expiresAtMs !== null)) ||
      (status.state === 'UNQUALIFIED' && (status.executableModes < 1 || status.qualifiedModes >= status.executableModes)) ||
      (complete && (status.executableModes < 1 || status.qualifiedModes !== status.executableModes || status.modelIdentityKind === null)) ||
      (status.state === 'EXPIRED' && (status.modelIdentityKind !== 'MUTABLE_ALIAS' || status.expiresAtMs === null))
    ) {
      context.addIssue({ code: 'custom', message: 'qualification status fields are inconsistent' });
    }
  });
export type EvidenceQaQualificationStatus = z.infer<typeof EvidenceQaQualificationStatusSchema>;

export const EVIDENCE_ANSWER_REASON_CODES = [
  'NO_EVIDENCE',
  'QUESTION_UNAVAILABLE',
  'SYNTHESIS_NOT_REQUESTED',
  'PROFILE_UNAVAILABLE',
  'PERMISSION_REQUIRED',
  'QUALIFICATION_REQUIRED',
  'QUALIFICATION_EXPIRED',
  'OWNER_STALE',
  'OUTPUT_BUDGET',
  'MODEL_FAILURE',
] as const;
export const EvidenceAnswerReasonCodeSchema = z.enum(EVIDENCE_ANSWER_REASON_CODES);
export type EvidenceAnswerReasonCode = z.infer<typeof EvidenceAnswerReasonCodeSchema>;

const EvidenceAnswerReceiptSchema = z.object({
  qualificationId: z.string().min(1),
  bindingDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  retrievalMode: EvidenceAnswerRetrievalModeSchema,
  permissionId: z.string().min(1),
  permissionGeneration: z.number().int().positive(),
  inputPermissions: z.array(ModelInputPermissionSchema).min(1).max(256).optional(),
});

export const EvidenceAnswerSchema = z.discriminatedUnion('kind', [
  EvidenceAnswerReceiptSchema.extend({
    kind: z.literal('ANSWER'),
    claims: z
      .array(
        z
          .object({
            text: z.string().trim().min(1).max(EVIDENCE_ANSWER_MAX_CLAIM_CHARS),
            evidenceSpanIds: z
              .array(z.string().min(1))
              .min(1)
              .max(EVIDENCE_ANSWER_MAX_CITATIONS_PER_CLAIM)
              .refine((ids) => new Set(ids).size === ids.length),
          })
          .strict(),
      )
      .min(1)
      .max(EVIDENCE_ANSWER_MAX_CLAIMS),
  }).strict(),
  EvidenceAnswerReceiptSchema.extend({
    kind: z.literal('ABSTAIN'),
    reasonCode: z.literal('INSUFFICIENT_EVIDENCE'),
  }).strict(),
  z
    .object({
      kind: z.literal('EVIDENCE_LIST_ONLY'),
      reasonCode: EvidenceAnswerReasonCodeSchema,
    })
    .strict(),
]);
export type EvidenceAnswer = z.infer<typeof EvidenceAnswerSchema>;

export function evidenceAnswerRetrievalMode(trace: {
  readonly lexicalState: string;
  readonly vectorState: string;
  readonly relationState: string;
  readonly rerankState: string;
}): EvidenceAnswerRetrievalMode {
  const vectorUsed = trace.vectorState === 'USED';
  const rerankerUsed = trace.rerankState === 'USED';
  const mode = (`L${trace.lexicalState === 'USED' ? 1 : 0}` +
    `V${trace.vectorState === 'USED' ? 1 : 0}` +
    `N${trace.relationState === 'USED' ? 1 : 0}` +
    `R${trace.rerankState === 'USED' ? 1 : 0}`) as EvidenceAnswerRetrievalMode;
  if (!executableEvidenceAnswerRetrievalModes({ vectorAvailable: vectorUsed, rerankerAvailable: rerankerUsed }).includes(mode)) {
    throw new Error('retrieval trace contains an unreachable Evidence Answer mode');
  }
  return mode;
}
