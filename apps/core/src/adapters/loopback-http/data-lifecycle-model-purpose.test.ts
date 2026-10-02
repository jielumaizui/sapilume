import { describe, expect, it } from 'vitest';
import { modelPurposesForProfileRole } from '../../application/model-profiles.js';

describe('model processing role-purpose binding', () => {
  it('accepts only each live role consumer purpose', () => {
    expect(modelPurposesForProfileRole('LLM')).toEqual([
      'COGNITION_INTERPRETATION',
      'COGNITION_CONSOLIDATION',
      'JUDGMENT_STANDARD_EXTRACTION',
      'JUDGMENT_REVIEW',
      'REVIEW_QUESTION',
      'EXTERNAL_EVIDENCE_RELEVANCE',
      'EVIDENCE_ANSWER',
      'EVOLUTION_PROPOSAL',
      'EVOLUTION_EVALUATION',
      'PROBLEM_ANALYSIS',
      'CAPABILITY_BUILD',
      'TASK_QUERY_INTERPRETATION',
    ]);
    expect(modelPurposesForProfileRole('EMBEDDING')).toEqual(['EMBEDDING_INDEX', 'EMBEDDING_QUERY', 'EVOLUTION_EVALUATION']);
    expect(modelPurposesForProfileRole('RERANKER')).toEqual(['RERANK', 'EVOLUTION_EVALUATION']);
  });
});
