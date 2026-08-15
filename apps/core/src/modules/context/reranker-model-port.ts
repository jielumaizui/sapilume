import type { CognitionModelCallOptions } from '../cognition/cognition-model-port.js';

export const RERANKER_QUERY_MAX_UTF8_BYTES = 16 * 1024;
export const RERANKER_CANDIDATE_TEXT_MAX_UTF8_BYTES = 16 * 1024;
export const RERANK_MODEL_PURPOSE = 'RERANK' as const;

export interface RerankerCandidateInput {
  readonly alias: string;
  readonly text: string;
}

export interface RerankerModelPort {
  rerank(
    input: {
      readonly query: string;
      readonly candidates: readonly RerankerCandidateInput[];
    },
    options: CognitionModelCallOptions,
  ): Promise<readonly string[]>;
}
