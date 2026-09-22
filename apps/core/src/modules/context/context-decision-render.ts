import type { ContextDependencies } from './context-contract.js';

export function recordDecisionRender(
  repository: Pick<ContextDependencies['repository'], 'recordDecisionRender'>,
  input: { readonly packId: string; readonly blockId: string; readonly rendererGeneration: number; readonly renderedAtMs: number },
  delivered: ((packId: string) => void) | null,
): 'RECORDED' | 'ALREADY_RECORDED' | 'NOT_CURRENT' {
  const result = repository.recordDecisionRender(input);
  if (result !== 'NOT_CURRENT') delivered?.(input.packId);
  return result;
}
