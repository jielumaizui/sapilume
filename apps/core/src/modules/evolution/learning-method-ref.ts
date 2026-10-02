import { createHash } from 'node:crypto';
import type { LearningMethodRef } from './learning-method-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';

const builtinRecipe = {
  version: 'BUILTIN_LEARNER_V1',
  steps: ['DIAGNOSE_INPUT', 'BUILD_CANDIDATE', 'TRAIN_CANDIDATE', 'REVISE_OR_SELECT'],
  maxCandidates: 3,
} as const;

export const BUILTIN_LEARNING_METHOD = Object.freeze({
  kind: 'BUILTIN_LEARNER' as const,
  version: builtinRecipe.version,
  digest: createHash('sha256').update(canonicalJsonScj1(builtinRecipe)).digest('hex'),
});

export function isCurrentBuiltinLearner(ref: LearningMethodRef | null): boolean {
  return ref?.kind === 'BUILTIN_LEARNER' && ref.version === BUILTIN_LEARNING_METHOD.version && ref.digest === BUILTIN_LEARNING_METHOD.digest;
}
