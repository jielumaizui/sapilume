export type EvolutionSlot =
  | { readonly kind: 'BEHAVIOR_POLICY' | 'LEARNING_METHOD'; readonly id: 'default' }
  | { readonly kind: 'TASK_CAPABILITY'; readonly id: string };

export const BEHAVIOR_POLICY_SLOT = Object.freeze({ kind: 'BEHAVIOR_POLICY', id: 'default' } as const);
export const LEARNING_METHOD_SLOT = Object.freeze({ kind: 'LEARNING_METHOD', id: 'default' } as const);
