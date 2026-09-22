import type { JudgmentReviewOpportunity } from '../../adapters/sqlite/cognition-judgment-review-store.js';
import type { P5ReviewKind } from '../user-control/p5-settings.js';

export function reviewSettingKind(kind: JudgmentReviewOpportunity['reviewKind']): P5ReviewKind {
  return kind === 'MATERIAL_CHALLENGE' ? 'CONTESTED' : kind === 'TASK_OUTCOME' ? 'OUTCOME' : 'TEMPORAL';
}
