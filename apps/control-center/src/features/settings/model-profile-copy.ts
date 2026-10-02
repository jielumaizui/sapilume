import type { CapabilityCopyKey } from '../../i18n/capability';
import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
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

export type GrantPurpose = NonNullable<ModelProfileView['remoteProcessingGrants']>[number];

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
    {
      purpose: 'REVIEW_QUESTION',
      required: {
        zh: '仅在本地模板无法完整表达复盘变量时，交给模型组织一问。',
        en: 'Use the model for one review question only when a local template cannot express the variable completely.',
      },
      action: { zh: '授权复盘提问', en: 'Grant review question wording' },
      testId: 'review-question-grant-required',
    },
    {
      purpose: 'TASK_QUERY_INTERPRETATION',
      required: {
        zh: '仅在本地任务表示有未解决槽位时，将有界原文交给模型整理。',
        en: 'Interpret bounded task text only when local slots remain unresolved.',
      },
      action: { zh: '授权任务查询整理', en: 'Grant task query interpretation' },
      testId: 'task-query-grant-required',
    },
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
    required: StringKey | CapabilityCopyKey | Readonly<Record<'zh' | 'en', string>>;
    action: StringKey | CapabilityCopyKey | Readonly<Record<'zh' | 'en', string>>;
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
