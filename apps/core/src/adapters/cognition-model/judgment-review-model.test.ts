import { expect, it } from 'vitest';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { OpenAiCompatibleCognitionModelAdapter } from './openai-compatible-adapter.js';

it('sends only the exact answer and bounded review target under the JUDGMENT_REVIEW purpose', async () => {
  const endpointUrl = 'https://review.example/v1/chat/completions';
  const requests: unknown[] = [];
  const adapter = new OpenAiCompatibleCognitionModelAdapter({
    endpointUrl,
    modelId: 'synthetic-review',
    credentialSecret: null,
    destination: freezeModelDestination(endpointUrl)!,
    inputBudgetTokens: 4096,
    outputBudgetTokens: 256,
    transport: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          model: 'synthetic-review',
          choices: [{ message: { content: JSON.stringify({ items: [{ kind: 'MISSING', requirementOrdinal: 0 }] }) } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const result = await adapter.review(
    {
      requestId: 'review-1',
      answerEvidenceSpanId: 'answer-span-1',
      answerText: 'We need an independent counterexample.',
      target: { kind: 'JUDGMENT_REVISION', judgmentRevisionId: 'revision-1' },
      normativeText: 'Check maintenance history.',
      evidenceRequirements: ['Independent counterexample'],
    },
    { deadlineMs: Date.now() + 10_000, signal: new AbortController().signal },
  );
  expect(result.items).toEqual([{ kind: 'MISSING', requirementOrdinal: 0 }]);
  expect(JSON.stringify(requests)).toContain('JUDGMENT_REVIEW');
  expect(JSON.stringify(requests)).not.toContain('credential');
});

it('refuses an over-budget review request before transport', async () => {
  const endpointUrl = 'https://review.example/v1/chat/completions';
  let transportCalls = 0;
  const adapter = new OpenAiCompatibleCognitionModelAdapter({
    endpointUrl,
    modelId: 'synthetic-review',
    credentialSecret: null,
    destination: freezeModelDestination(endpointUrl)!,
    inputBudgetTokens: 1,
    outputBudgetTokens: 256,
    transport: async () => {
      transportCalls += 1;
      throw new Error('review request should have been rejected before transport');
    },
  });
  await expect(
    adapter.review(
      {
        requestId: 'review-over-budget',
        answerEvidenceSpanId: 'answer-span-1',
        answerText: 'An exact user answer.',
        target: { kind: 'JUDGMENT_REVISION', judgmentRevisionId: 'revision-1' },
        normativeText: 'A judgment standard.',
        evidenceRequirements: [],
      },
      { deadlineMs: Date.now() + 10_000, signal: new AbortController().signal },
    ),
  ).rejects.toMatchObject({ code: 'MODEL_INPUT_TOO_LARGE' });
  expect(transportCalls).toBe(0);
});
