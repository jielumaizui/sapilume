import { expect, it } from 'vitest';
import type { CognitionReviewRequest } from '../../modules/cognition/cognition-model-port.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { OpenAiCompatibleCognitionModelAdapter } from './openai-compatible-adapter.js';

function fixture(output: unknown) {
  const sent: Array<{
    messages: Array<{ content: string }>;
    response_format: { json_schema: { schema: { properties: Record<string, { minItems: number; maxItems: number; items: unknown }> } } };
  }> = [];
  const endpointUrl = 'https://model.example/v1/chat/completions';
  const adapter = new OpenAiCompatibleCognitionModelAdapter({
    endpointUrl,
    destination: freezeModelDestination(endpointUrl)!,
    modelId: 'contract-model',
    credentialSecret: null,
    inputBudgetTokens: 8192,
    outputBudgetTokens: 1024,
    transport: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return Response.json({ model: 'contract-model', choices: [{ message: { content: JSON.stringify(output) } }] });
    },
  });
  return { adapter, sent };
}
const options = () => ({ deadlineMs: Date.now() + 10_000, signal: new AbortController().signal });
const reviewRequest: CognitionReviewRequest = {
  requestId: 'review-contract',
  answerEvidenceSpanId: 'answer',
  answerText: 'An independent observation is missing.',
  target: { kind: 'JUDGMENT_REVISION', judgmentRevisionId: 'standard' },
  normativeText: 'Check independent observations.',
  evidenceRequirements: ['First observation', 'Second observation'],
};

it.each([
  {
    target: reviewRequest.target,
    requirements: reviewRequest.evidenceRequirements,
    kinds: ['SUPPORT', 'CHALLENGE', 'OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT'],
    ordinals: [0, 1],
  },
  { target: reviewRequest.target, requirements: [], kinds: ['SUPPORT', 'CHALLENGE', 'OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT'], ordinals: [] },
  { target: { kind: 'OUTCOME_REF', outcomeRef: 'outcome' } as const, requirements: [], kinds: ['OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT'], ordinals: [] },
])('sends review constraints for the actual target and requirement window: $target $ordinals', async ({ target, requirements, kinds, ordinals }) => {
  const { adapter, sent } = fixture({ items: [{ kind: 'NO_CHANGE', requirementOrdinal: null }] });
  await adapter.review({ ...reviewRequest, target, evidenceRequirements: requirements }, options());
  expect(sent).toHaveLength(1);
  const branches = [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'requirementOrdinal'],
      properties: { kind: { type: 'string', enum: kinds }, requirementOrdinal: { type: 'null' } },
    },
  ];
  const expected: unknown[] = [...branches];
  if (ordinals.length > 0)
    expected.push({
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'requirementOrdinal'],
      properties: { kind: { type: 'string', enum: ['MISSING'] }, requirementOrdinal: { type: 'integer', enum: ordinals } },
    });
  expect(sent[0]!.response_format.json_schema.schema.properties['items']!.items).toEqual({ anyOf: expected });
  expect(sent[0]!.messages[0]!.content).toContain('Only MISSING carries a requirementOrdinal');
});

it.each([
  { kind: 'MISSING', requirementOrdinal: null },
  { kind: 'MISSING', requirementOrdinal: 2 },
  { kind: 'SUPPORT', requirementOrdinal: 0 },
  { kind: 'CHALLENGE', requirementOrdinal: 1 },
  { kind: 'OUTCOME_ONLY', requirementOrdinal: 0 },
  { kind: 'NO_CHANGE', requirementOrdinal: 0 },
  { kind: 'INSUFFICIENT', requirementOrdinal: 0 },
])('rejects invalid review cross-fields without retry: $kind $requirementOrdinal', async (item) => {
  const { adapter, sent } = fixture({ items: [item] });
  await expect(adapter.review(reviewRequest, options())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
  expect(sent).toHaveLength(1);
});

it.each(['SUPPORT', 'CHALLENGE', 'MISSING'])('rejects $0 for an outcome-only target', async (kind) => {
  const { adapter, sent } = fixture({ items: [{ kind, requirementOrdinal: kind === 'MISSING' ? 0 : null }] });
  await expect(adapter.review({ ...reviewRequest, target: { kind: 'OUTCOME_REF', outcomeRef: 'outcome' } }, options())).rejects.toMatchObject({
    code: 'MODEL_OUTPUT_INVALID',
  });
  expect(sent).toHaveLength(1);
});

it.each(['SUPPORT', 'CHALLENGE', 'MISSING', 'OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT'])(
  'accepts a valid $0 review with the exact ordinal semantics',
  async (kind) => {
    const output = { items: [{ kind, requirementOrdinal: kind === 'MISSING' ? 1 : null }] };
    const { adapter, sent } = fixture(output);
    await expect(adapter.review(reviewRequest, options())).resolves.toEqual(output);
    expect(sent).toHaveLength(1);
  },
);

const relevanceRequest = {
  requestId: 'relevance-contract',
  requirement: { role: 'SUPPORT' as const, description: 'Independent observation' },
  spans: [
    { evidenceSpanId: 'span-a', sourceRevisionId: 'revision-a', bodyText: 'First observation.' },
    { evidenceSpanId: 'span-b', sourceRevisionId: 'revision-b', bodyText: 'Second observation.' },
  ],
};
const related = { evidenceSpanId: 'span-a', relation: 'SUPPORTS', coverage: 'PARTIAL' };
const unrelated = { evidenceSpanId: 'span-b', relation: 'UNRELATED', coverage: 'NONE' };

it.each([
  ['SUPPORTS', 'COMPLETE'],
  ['SUPPORTS', 'PARTIAL'],
  ['SUPPORTS', 'NONE'],
  ['CHALLENGES', 'COMPLETE'],
  ['CHALLENGES', 'PARTIAL'],
  ['CHALLENGES', 'NONE'],
  ['UNRELATED', 'NONE'],
])('accepts the valid relevance relation/coverage pair %s/%s', async (relation, coverage) => {
  const output = { candidates: [{ ...related, relation, coverage }, unrelated] };
  const { adapter, sent } = fixture(output);
  await expect(adapter.reviewExternalEvidence(relevanceRequest, options())).resolves.toEqual(output);
  expect(sent).toHaveLength(1);
});

it('sends exact relevance IDs, count and the UNRELATED/NONE constraint', async () => {
  const output = { candidates: [related, unrelated] };
  const { adapter, sent } = fixture(output);
  await expect(adapter.reviewExternalEvidence(relevanceRequest, options())).resolves.toEqual(output);
  expect(sent).toHaveLength(1);
  const schema = sent[0]!.response_format.json_schema.schema.properties['candidates']!;
  expect(schema).toMatchObject({ minItems: 2, maxItems: 2 });
  expect(schema.items).toEqual({
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['evidenceSpanId', 'relation', 'coverage'],
        properties: {
          evidenceSpanId: { type: 'string', enum: ['span-a', 'span-b'] },
          relation: { type: 'string', enum: ['SUPPORTS', 'CHALLENGES'] },
          coverage: { type: 'string', enum: ['COMPLETE', 'PARTIAL', 'NONE'] },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['evidenceSpanId', 'relation', 'coverage'],
        properties: {
          evidenceSpanId: { type: 'string', enum: ['span-a', 'span-b'] },
          relation: { type: 'string', enum: ['UNRELATED'] },
          coverage: { type: 'string', enum: ['NONE'] },
        },
      },
    ],
  });
  expect(sent[0]!.messages[0]!.content).toContain('UNRELATED requires coverage NONE');
});

it.each([
  [related],
  [related, related],
  [related, { ...unrelated, evidenceSpanId: 'outside' }],
  [related, { ...unrelated, coverage: 'COMPLETE' }],
  [related, { ...unrelated, coverage: 'PARTIAL' }],
  [related, unrelated, unrelated],
])('rejects invalid relevance output without retry: %j', async (...candidates) => {
  const { adapter, sent } = fixture({ candidates });
  await expect(adapter.reviewExternalEvidence(relevanceRequest, options())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
  expect(sent).toHaveLength(1);
});
