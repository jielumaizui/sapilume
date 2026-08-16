import { describe, expect, it } from 'vitest';
import { modelPurposesForProfileRole } from '../../application/model-profiles.js';

describe('model processing role-purpose binding', () => {
  it('accepts only each live role consumer purpose', () => {
    expect(modelPurposesForProfileRole('LLM')).toEqual([
      'COGNITION_INTERPRETATION',
      'COGNITION_CONSOLIDATION',
      'EVIDENCE_ANSWER',
    ]);
    expect(modelPurposesForProfileRole('EMBEDDING')).toEqual(['EMBEDDING_INDEX', 'EMBEDDING_QUERY']);
    expect(modelPurposesForProfileRole('RERANKER')).toEqual(['RERANK']);
  });
});
