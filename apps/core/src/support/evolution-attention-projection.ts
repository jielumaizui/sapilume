import type { Evolution } from '../modules/evolution/evolution.js';
import type { NeedsAttention } from './needs-attention.js';

export function synchronizeEvolutionAttention(evolution: Pick<Evolution, 'attentionFacts'>, needsAttention: NeedsAttention): void {
  const facts = evolution.attentionFacts();
  needsAttention.synchronize('EVOLUTION_POLICY_SUSPENDED', 'evolution-policy', facts.policy);
  needsAttention.synchronize('EVOLUTION_INPUT_UNAVAILABLE', 'evolution-input', facts.input);
}
