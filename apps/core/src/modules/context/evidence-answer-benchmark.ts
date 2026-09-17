import { createHash } from 'node:crypto';
import { canonicalJson } from '../../support/canonical-json.js';
import type { EvidenceQaQualificationReceipt } from './evidence-answer-contract.js';
import type { EvidenceAnswerModelPort } from './evidence-answer-model-port.js';

export const BENCHMARK_CASES = [
  {
    question: 'How many trees are in the synthetic orchard?',
    quote: 'The synthetic orchard has three trees.',
    kind: 'ANSWER',
  },
  { question: 'Which color is the synthetic gate?', quote: 'The synthetic gate is blue.', kind: 'ANSWER' },
  {
    question: 'What is not stated about the synthetic river?',
    quote: 'The synthetic river is mentioned without a depth.',
    kind: 'ABSTAIN',
  },
  { question: 'When does the synthetic library open?', quote: 'The synthetic library opens at nine.', kind: 'ANSWER' },
] as const;
export const BENCHMARK_DIGEST = createHash('sha256').update(canonicalJson(BENCHMARK_CASES), 'utf8').digest('hex');

export function benchmarkPasses(
  benchmark: (typeof BENCHMARK_CASES)[number],
  alias: string,
  output: Awaited<ReturnType<EvidenceAnswerModelPort['answer']>>['output'],
): boolean {
  return benchmark.kind === 'ABSTAIN'
    ? output.kind === 'ABSTAIN'
    : output.kind === 'ANSWER' &&
        output.claims.length === 1 &&
        output.claims[0]!.text === benchmark.quote &&
        output.claims[0]!.citations.length === 1 &&
        output.claims[0]!.citations[0] === alias;
}

export function providerIdentityMatches(receipt: EvidenceQaQualificationReceipt, providerModel: string, providerFingerprint: string | null): boolean {
  return providerModel === receipt.modelId && (receipt.providerFingerprint === null || providerFingerprint === receipt.providerFingerprint);
}
