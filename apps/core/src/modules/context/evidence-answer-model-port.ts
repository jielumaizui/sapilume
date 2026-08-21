import { z } from 'zod';
import type { CognitionModelCallOptions } from '../cognition/cognition-model-port.js';
import {
  EVIDENCE_ANSWER_MAX_CITATIONS_PER_CLAIM,
  EVIDENCE_ANSWER_MAX_CLAIMS,
  EVIDENCE_ANSWER_MAX_CLAIM_CHARS,
  type EvidenceAnswerRetrievalMode,
} from './evidence-answer-contract.js';

export const EVIDENCE_ANSWER_MODEL_PURPOSE = 'EVIDENCE_ANSWER' as const;
export const EVIDENCE_ANSWER_ADAPTER_VERSION = 'openai-compatible-evidence-answer-v1';
export const EVIDENCE_ANSWER_PROMPT_VERSION = 'evidence-answer-prompt-v1';
export const EVIDENCE_ANSWER_SCHEMA_VERSION = 'evidence-answer-schema-v1';

export interface EvidenceAnswerModelEvidence {
  readonly alias: string;
  readonly quote: string;
}

export interface EvidenceAnswerModelRequest {
  readonly question: string;
  readonly retrievalMode: EvidenceAnswerRetrievalMode;
  readonly evidence: readonly EvidenceAnswerModelEvidence[];
}

export const EvidenceAnswerModelOutputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('ANSWER'),
      claims: z
        .array(
          z
            .object({
              text: z.string().trim().min(1).max(EVIDENCE_ANSWER_MAX_CLAIM_CHARS),
              citations: z.array(z.string().min(1)).min(1).max(EVIDENCE_ANSWER_MAX_CITATIONS_PER_CLAIM),
            })
            .strict(),
        )
        .min(1)
        .max(EVIDENCE_ANSWER_MAX_CLAIMS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('ABSTAIN'),
      reasonCode: z.literal('INSUFFICIENT_EVIDENCE'),
    })
    .strict(),
]);
export type EvidenceAnswerModelOutput = z.infer<typeof EvidenceAnswerModelOutputSchema>;

export interface EvidenceAnswerModelResult {
  readonly output: EvidenceAnswerModelOutput;
  readonly providerModel: string;
  readonly providerFingerprint: string | null;
}

export interface EvidenceAnswerModelPort {
  answer(request: EvidenceAnswerModelRequest, options: CognitionModelCallOptions): Promise<EvidenceAnswerModelResult>;
}
