import type { CapabilityCopyKey } from '../../i18n/capability';
import type { ModelRole } from '@sapilume/core/user-control-contract';
import type { StringKey } from '../../i18n';

export const MODEL_ROLE_COPY = {
  LLM: {
    title: 'settingsModelTitle',
    description: 'settingsModelDescription',
    endpointHint: 'settingsModelEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/chat/completions',
  },
  EMBEDDING: {
    title: 'settingsEmbeddingTitle',
    description: 'settingsEmbeddingDescription',
    endpointHint: 'settingsEmbeddingEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/embeddings',
  },
  RERANKER: {
    title: 'settingsRerankerTitle',
    description: 'settingsRerankerDescription',
    endpointHint: 'settingsRerankerEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/rerank',
  },
} satisfies Record<
  ModelRole,
  {
    title: StringKey;
    description: StringKey;
    endpointHint: StringKey;
    endpointPlaceholder: string;
  }
>;

export type GrantPurpose =
  | 'COGNITION_INTERPRETATION'
  | 'COGNITION_CONSOLIDATION'
  | 'JUDGMENT_STANDARD_EXTRACTION'
  | 'JUDGMENT_REVIEW'
  | 'EXTERNAL_EVIDENCE_RELEVANCE'
  | 'EVIDENCE_ANSWER'
  | 'EMBEDDING_INDEX'
  | 'EMBEDDING_QUERY'
  | 'RERANK'
  | 'EVOLUTION_PROPOSAL'
  | 'EVOLUTION_EVALUATION'
  | 'PROBLEM_ANALYSIS'
  | 'CAPABILITY_BUILD';

export const REMOTE_GRANTS = {
  LLM: [
    {
      purpose: 'COGNITION_INTERPRETATION',
      required: 'settingsInterpretationGrantRequired',
      action: 'settingsInterpretationGrantAction',
      testId: 'interpretation-grant-required',
    },
    {
      purpose: 'COGNITION_CONSOLIDATION',
      required: 'settingsConsolidationGrantRequired',
      action: 'settingsConsolidationGrantAction',
      testId: 'consolidation-grant-required',
    },
    {
      purpose: 'JUDGMENT_STANDARD_EXTRACTION',
      required: 'settingsJudgmentExtractionGrantRequired',
      action: 'settingsJudgmentExtractionGrantAction',
      testId: 'judgment-extraction-grant-required',
    },
    {
      purpose: 'JUDGMENT_REVIEW',
      required: 'settingsJudgmentReviewGrantRequired',
      action: 'settingsJudgmentReviewGrantAction',
      testId: 'judgment-review-grant-required',
    },
    {
      purpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
      required: 'settingsExternalEvidenceRelevanceGrantRequired',
      action: 'settingsExternalEvidenceRelevanceGrantAction',
      testId: 'external-evidence-relevance-grant-required',
    },
    {
      purpose: 'EVIDENCE_ANSWER',
      required: 'settingsEvidenceAnswerGrantRequired',
      action: 'settingsEvidenceAnswerGrantAction',
      testId: 'evidence-answer-grant-required',
    },
    {
      purpose: 'PROBLEM_ANALYSIS',
      required: 'problemGrantRequired',
      action: 'problemGrantAction',
      testId: 'problem-analysis-grant-required',
    },
    { purpose: 'CAPABILITY_BUILD', required: 'buildGrantRequired', action: 'buildGrantAction', testId: 'capability-build-grant-required' },
  ],
  EMBEDDING: [
    {
      purpose: 'EMBEDDING_INDEX',
      required: 'settingsEmbeddingIndexGrantRequired',
      action: 'settingsEmbeddingIndexGrantAction',
      testId: 'embedding-index-grant-required',
    },
    {
      purpose: 'EMBEDDING_QUERY',
      required: 'settingsEmbeddingQueryGrantRequired',
      action: 'settingsEmbeddingQueryGrantAction',
      testId: 'embedding-query-grant-required',
    },
  ],
  RERANKER: [
    {
      purpose: 'RERANK',
      required: 'settingsRerankerGrantRequired',
      action: 'settingsRerankerGrantAction',
      testId: 'reranker-grant-required',
    },
  ],
} as const satisfies Record<
  ModelRole,
  readonly {
    purpose: GrantPurpose;
    required: StringKey | CapabilityCopyKey;
    action: StringKey | CapabilityCopyKey;
    testId: string;
  }[]
>;

export const EVALUATION_GRANT = {
  purpose: 'EVOLUTION_EVALUATION',
  required: 'settingsModelEvaluationGrantRequired',
  action: 'settingsModelEvaluationGrantAction',
  testId: 'model-evolution-evaluation-grant-required',
} as const;

export const PROPOSAL_GRANT = {
  purpose: 'EVOLUTION_PROPOSAL',
  required: 'modelProposalGrantRequired',
  action: 'modelProposalGrantAction',
  testId: 'model-evolution-proposal-grant-required',
} as const;
