import { describe, expect, it, vi } from 'vitest';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { createOpaqueModelRequestAliases } from '../../modules/context/opaque-model-request-alias.js';
import { OpenAiCompatibleEvidenceAnswerAdapter } from './openai-compatible-evidence-answer-adapter.js';

const endpointUrl = 'https://models.example.test/v1/chat/completions';
const destination = freezeModelDestination(endpointUrl)!;

function response(output: unknown, extra: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      model: 'answer-model-2026-08-01',
      choices: [{ message: { content: JSON.stringify(output) } }],
      ...extra,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('OpenAiCompatibleEvidenceAnswerAdapter', () => {
  it('rejects an over-budget serialized request before transport', async () => {
    const [alias] = createOpaqueModelRequestAliases(1);
    const transport = vi.fn(async () => response({ kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' }));
    const adapter = new OpenAiCompatibleEvidenceAnswerAdapter({
      endpointUrl,
      destination,
      modelId: 'answer-model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 1,
      outputBudgetTokens: 1_000,
      transport,
    });

    await expect(
      adapter.answer(
        {
          question: 'Question',
          retrievalMode: 'L1V0N0R0',
          evidence: [{ alias: alias!, quote: 'Evidence' }],
        },
        { signal: new AbortController().signal, deadlineMs: Date.now() + 5_000 },
      ),
    ).rejects.toMatchObject({ code: 'MODEL_INPUT_TOO_LARGE' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('sends only opaque aliases and maps a structurally cited answer', async () => {
    const [alias] = createOpaqueModelRequestAliases(1);
    const transport = vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { messages: Array<{ content: string }> };
      expect(init.body).not.toContain('source-1');
      expect(init.body).not.toContain('span-1');
      expect(body.messages[1]!.content).toContain(alias);
      return response(
        { kind: 'ANSWER', claims: [{ text: 'The orchard has three trees.', citations: [alias] }] },
        {
          system_fingerprint: 'artifact-a',
        },
      );
    });
    const adapter = new OpenAiCompatibleEvidenceAnswerAdapter({
      endpointUrl,
      destination,
      modelId: 'answer-model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 8_000,
      outputBudgetTokens: 1_000,
      transport,
    });
    await expect(
      adapter.answer(
        {
          question: 'How many trees are there?',
          retrievalMode: 'L1V0N0R0',
          evidence: [{ alias: alias!, quote: 'The orchard has three trees.' }],
        },
        { signal: new AbortController().signal, deadlineMs: Date.now() + 5_000 },
      ),
    ).resolves.toEqual({
      output: { kind: 'ANSWER', claims: [{ text: 'The orchard has three trees.', citations: [alias] }] },
      providerModel: 'answer-model-2026-08-01',
      providerFingerprint: 'artifact-a',
    });
  });

  it('accepts standard OpenAI-compatible envelope metadata without weakening the consumed fields', async () => {
    const [alias] = createOpaqueModelRequestAliases(1);
    const adapter = new OpenAiCompatibleEvidenceAnswerAdapter({
      endpointUrl,
      destination,
      modelId: 'answer-model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 8_000,
      outputBudgetTokens: 1_000,
      transport: async () =>
        response(
          {
            kind: 'ANSWER',
            claims: [{ text: 'Grounded.', citations: [alias] }],
          },
          {
            id: 'chatcmpl-synthetic',
            object: 'chat.completion',
            created: 1,
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
            system_fingerprint: 'artifact-a',
          },
        ),
    });

    await expect(
      adapter.answer(
        {
          question: 'Question',
          retrievalMode: 'L1V0N0R0',
          evidence: [{ alias: alias!, quote: 'Grounded.' }],
        },
        { signal: new AbortController().signal, deadlineMs: Date.now() + 5_000 },
      ),
    ).resolves.toMatchObject({ output: { kind: 'ANSWER' }, providerFingerprint: 'artifact-a' });
  });

  it.each([
    [{ kind: 'ANSWER', claims: [{ text: 'Unsupported', citations: ['foreign'] }] }],
    [{ kind: 'ANSWER', claims: [{ text: 'Duplicate', citations: ['alias', 'alias'] }] }],
    [{ kind: 'ANSWER', claims: [] }],
    [{ kind: 'ABSTAIN', reasonCode: 'OTHER' }],
  ])('rejects unsupported, duplicate, empty or non-canonical claim structures', async (output) => {
    const [alias] = createOpaqueModelRequestAliases(1, (size) => new Uint8Array(size).fill(1));
    const normalized = JSON.parse(JSON.stringify(output).replaceAll('alias', alias!)) as unknown;
    const adapter = new OpenAiCompatibleEvidenceAnswerAdapter({
      endpointUrl,
      destination,
      modelId: 'answer-model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 8_000,
      outputBudgetTokens: 1_000,
      transport: async () => response(normalized),
    });
    await expect(
      adapter.answer(
        {
          question: 'Question',
          retrievalMode: 'L1V0N0R0',
          evidence: [{ alias: alias!, quote: 'Evidence' }],
        },
        { signal: new AbortController().signal, deadlineMs: Date.now() + 5_000 },
      ),
    ).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
  });

  it('accepts only the structured insufficient-evidence abstain', async () => {
    const [alias] = createOpaqueModelRequestAliases(1);
    const adapter = new OpenAiCompatibleEvidenceAnswerAdapter({
      endpointUrl,
      destination,
      modelId: 'answer-model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 8_000,
      outputBudgetTokens: 1_000,
      transport: async () => response({ kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' }),
    });
    await expect(
      adapter.answer(
        {
          question: 'Unknown?',
          retrievalMode: 'L1V0N0R0',
          evidence: [{ alias: alias!, quote: 'No answer.' }],
        },
        { signal: new AbortController().signal, deadlineMs: Date.now() + 5_000 },
      ),
    ).resolves.toMatchObject({ output: { kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' } });
  });
});
