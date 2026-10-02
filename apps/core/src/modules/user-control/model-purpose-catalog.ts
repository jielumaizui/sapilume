import type { ModelRole } from './user-control-contract.js';

export const MODEL_PURPOSE_CATALOG = {
  COGNITION_INTERPRETATION: { owner: 'CG', roles: ['LLM'] },
  COGNITION_CONSOLIDATION: { owner: 'CG', roles: ['LLM'] },
  JUDGMENT_STANDARD_EXTRACTION: { owner: 'CG', roles: ['LLM'] },
  JUDGMENT_REVIEW: { owner: 'CG', roles: ['LLM'] },
  REVIEW_QUESTION: { owner: 'CG', roles: ['LLM'] },
  EXTERNAL_EVIDENCE_RELEVANCE: { owner: 'CG', roles: ['LLM'] },
  EVIDENCE_ANSWER: { owner: 'CT', roles: ['LLM'] },
  EVOLUTION_PROPOSAL: { owner: 'EV', roles: ['LLM'] },
  EVOLUTION_EVALUATION: { owner: 'EV', roles: ['LLM', 'EMBEDDING', 'RERANKER'] },
  PROBLEM_ANALYSIS: { owner: 'AC', roles: ['LLM'] },
  CAPABILITY_BUILD: { owner: 'EV', roles: ['LLM'] },
  TASK_QUERY_INTERPRETATION: { owner: 'CT', roles: ['LLM'] },
  EMBEDDING_INDEX: { owner: 'CT', roles: ['EMBEDDING'] },
  EMBEDDING_QUERY: { owner: 'CT', roles: ['EMBEDDING'] },
  RERANK: { owner: 'CT', roles: ['RERANKER'] },
} as const satisfies Record<string, { readonly owner: 'CG' | 'CT' | 'AC' | 'EV'; readonly roles: readonly ModelRole[] }>;
export type ModelProcessingPurpose = keyof typeof MODEL_PURPOSE_CATALOG;
export const MODEL_PROCESSING_PURPOSES = Object.keys(MODEL_PURPOSE_CATALOG) as ModelProcessingPurpose[];

export function modelPurposesForProfileRole(role: ModelRole): readonly ModelProcessingPurpose[] {
  return MODEL_PROCESSING_PURPOSES.filter((purpose) => {
    const roles: readonly ModelRole[] = MODEL_PURPOSE_CATALOG[purpose].roles;
    return roles.includes(role);
  }).sort((left, right) => (role === 'LLM' ? 0 : Number(left === 'EVOLUTION_EVALUATION') - Number(right === 'EVOLUTION_EVALUATION')));
}
