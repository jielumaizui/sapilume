import { expect, it } from 'vitest';
import { capabilityProtocolFixture } from '../../test-support/capability-protocol-fixture.js';
import { capabilityEvaluationSequence } from './capability-evaluation-work.js';

it('keeps all training, stochastic repetitions, rotating comparisons, ablations and fresh confirmations in one finite plan', () => {
  const { protocol, cases } = capabilityProtocolFixture();
  const sequence = capabilityEvaluationSequence(protocol, cases);
  const training = new Set(cases.filter((row) => row.split === 'TRAINING').map((row) => row.caseId));
  const confirmation = new Set(cases.filter((row) => row.split === 'CONFIRMATION').map((row) => row.caseId));
  expect(sequence).toHaveLength(294);
  expect(sequence.slice(0, 24).every((row) => training.has(row.caseId) && row.arm === 'C' && row.repeatIndex < 3)).toBe(true);
  expect(sequence.slice(24, 28).map((row) => row.arm)).toEqual(['A', 'B', 'C', 'ABLATION']);
  expect(sequence.slice(36, 40).map((row) => row.arm)).toEqual(['B', 'C', 'A', 'ABLATION']);
  expect(sequence.slice(48, 52).map((row) => row.arm)).toEqual(['C', 'A', 'B', 'ABLATION']);
  expect(sequence.slice(-30).every((row) => confirmation.has(row.caseId) && row.arm === 'C')).toBe(true);
  expect(new Set(sequence.map((row) => `${row.caseId}/${row.arm}/${row.repeatIndex}`)).size).toBe(sequence.length);
});

it('does not manufacture stochastic repetitions for a deterministic candidate', () => {
  const { protocol, cases } = capabilityProtocolFixture();
  const sequence = capabilityEvaluationSequence({ ...protocol, repeats: { ...protocol.repeats, C: 1, ABLATION: 1 } }, cases);
  expect(sequence).toHaveLength(178);
  expect(sequence.filter((row) => row.arm === 'C' || row.arm === 'ABLATION').every((row) => row.repeatIndex === 0)).toBe(true);
});
