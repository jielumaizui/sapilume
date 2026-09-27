import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EvidenceAnswerModelOutputSchema } from '../../modules/context/evidence-answer-model-port.js';
import { createOpaqueModelRequestAliases } from '../../modules/context/opaque-model-request-alias.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { EvidenceAnswerJsonAdapter } from './evidence-answer-json-adapter.js';

const endpointUrl = 'https://models.example.test/v1/chat/completions';
const destination = freezeModelDestination(endpointUrl)!;

function response(output: unknown, extra: Record<string, unknown> = {}, projectWireRoot = true) {
  return new Response(
    JSON.stringify({
      model: 'answer-model-2026-08-01',
      choices: [{ message: { content: JSON.stringify(projectWireRoot ? { result: output } : output) } }],
      ...extra,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function providerAcceptsRootObject(schema: Record<string, unknown>): boolean {
  return schema['type'] === 'object' && schema['additionalProperties'] === false && !('anyOf' in schema) && !('oneOf' in schema);
}

describe('EvidenceAnswerJsonAdapter', () => {
  it('rejects multiple answer choices instead of silently choosing one', async () => {
    const [alias] = createOpaqueModelRequestAliases(1);
    const transport = vi.fn(async () =>
      response(null, {
        choices: Array.from({ length: 2 }, () => ({
          message: { content: JSON.stringify({ result: { kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' } }) },
        })),
      }),
    );
    const adapter = new EvidenceAnswerJsonAdapter({
      endpointUrl,
      destination,
      modelId: 'answer-model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 8000,
      outputBudgetTokens: 1000,
      transport,
    });
    await expect(
      adapter.answer(
        { question: 'Question', retrievalMode: 'L1V0N0R0', evidence: [{ alias: alias!, quote: 'Evidence' }] },
        { signal: new AbortController().signal, deadlineMs: Date.now() + 5000 },
      ),
    ).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('rejects an over-budget serialized request before transport', async () => {
    const [alias] = createOpaqueModelRequestAliases(1);
    const transport = vi.fn(async () => response({ kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' }));
    const adapter = new EvidenceAnswerJsonAdapter({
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
      const body = JSON.parse(init.body) as {
        messages: Array<{ content: string }>;
        response_format: { json_schema: { schema: Record<string, unknown> } };
      };
      expect(init.body).not.toContain('source-1');
      expect(init.body).not.toContain('span-1');
      expect(body.messages[1]!.content).toContain(alias);
      const schema = body.response_format.json_schema.schema;
      expect(providerAcceptsRootObject(schema)).toBe(true);
      expect(schema).toMatchObject({
        type: 'object',
        required: ['result'],
        additionalProperties: false,
        properties: { result: { oneOf: expect.any(Array) } },
      });
      const variants = (schema['properties'] as { result: { oneOf: Array<Record<string, unknown>> } }).result.oneOf;
      expect(variants).toHaveLength(2);
      for (const variant of variants) {
        expect(variant['type']).toBe('object');
        expect(variant['additionalProperties']).toBe(false);
        expect([...(variant['required'] as string[])].sort()).toEqual(Object.keys(variant['properties'] as Record<string, unknown>).sort());
      }
      return response(
        { kind: 'ANSWER', claims: [{ text: 'The orchard has three trees.', citations: [alias] }] },
        {
          system_fingerprint: 'artifact-a',
        },
      );
    });
    const adapter = new EvidenceAnswerJsonAdapter({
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
    const adapter = new EvidenceAnswerJsonAdapter({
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
    const adapter = new EvidenceAnswerJsonAdapter({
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
    const adapter = new EvidenceAnswerJsonAdapter({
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

  it('rejects the legacy root-union payload while preserving the internal domain union', async () => {
    const legacySchema = z.toJSONSchema(EvidenceAnswerModelOutputSchema) as Record<string, unknown>;
    expect(providerAcceptsRootObject(legacySchema)).toBe(false);
    const [alias] = createOpaqueModelRequestAliases(1);
    const adapter = new EvidenceAnswerJsonAdapter({
      endpointUrl,
      destination,
      modelId: 'answer-model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 8_000,
      outputBudgetTokens: 1_000,
      transport: async () => response({ kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' }, {}, false),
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
    ).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
  });
});
