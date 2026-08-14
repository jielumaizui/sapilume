import { describe, expect, it } from 'vitest';
import { modelPurposeForProfileRole } from './data-lifecycle-routes.js';

describe('model processing role-purpose binding', () => {
  it('accepts only each live role consumer purpose', () => {
    expect(modelPurposeForProfileRole('LLM')).toBe('COGNITION_INTERPRETATION');
    expect(modelPurposeForProfileRole('EMBEDDING')).toBe('EMBEDDING_INDEX');
    expect(modelPurposeForProfileRole('RERANKER')).toBeNull();
  });
});
