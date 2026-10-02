import { z } from 'zod';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import type { CognitionModelResolution } from './cognition-persistence-contract.js';
import { type QuestionIntent, type ReviewQuestion, type ReviewTarget, ReviewTargetSchema } from './review-question-contract.js';

export interface JudgmentReviewModelDependencies {
  readonly modelResolver: () => Promise<CognitionModelResolution | null>;
  readonly modelProfileCurrent: (profileId: string, generation: number) => boolean;
  readonly dataLifecycle: DataLifecycle;
  readonly userId: () => string;
  readonly modelInputSourceAllowed?: (sourceId: string) => boolean;
}

export const ReviewStateSchema = z.enum([
  'QUESTION_PENDING',
  'PENDING',
  'ELIGIBLE',
  'DEFERRED',
  'DELIVERY_UNCONFIRMED',
  'OFFERED',
  'ANSWERED',
  'ANALYSIS_PENDING',
  'COMPLETED',
  'DISMISSED',
  'EXPIRED',
  'INVALIDATED',
]);

export interface JudgmentReviewOpportunity {
  readonly opportunityId: string;
  readonly target: ReviewTarget;
  readonly triggerRef: string;
  readonly reviewKind: 'MATERIAL_CHALLENGE' | 'TASK_OUTCOME' | 'TEMPORAL';
  readonly state: z.infer<typeof ReviewStateSchema>;
  readonly reason: string | null;
  readonly generation: number;
  readonly notBeforeMs: number;
  readonly expiresAtMs: number;
  readonly nextEligibleAtMs: number | null;
  readonly presentationRef: string | null;
  readonly answerEvidenceSpanId: string | null;
  readonly restoreEpoch: number;
  readonly questionIntent: QuestionIntent | null;
  readonly question: ReviewQuestion | null;
  readonly modelAttemptState: 'SEND_INTENT_DURABLE' | 'SENT' | 'SENT_UNKNOWN' | null;
}

export const ReviewFindingItemSchema = z
  .object({
    target: ReviewTargetSchema,
    kind: z.enum(['SUPPORT', 'CHALLENGE', 'MISSING', 'OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT']),
    requirementOrdinal: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ReviewFindingItem = z.infer<typeof ReviewFindingItemSchema>;

export interface JudgmentReviewFinding {
  readonly findingId: string;
  readonly opportunityId: string;
  readonly answerEvidenceSpanId: string;
  readonly items: readonly ReviewFindingItem[];
  readonly reason: string | null;
}
