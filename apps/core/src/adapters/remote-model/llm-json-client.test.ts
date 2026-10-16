import { describe, expect, it, vi } from 'vitest';
import { freezeModelDestination, type ModelAdapterKind } from '../../modules/user-control/user-control-contract.js';
import { type LlmJsonRequest, postLlmJson } from './llm-json-client.js';

const schema = {
  name: 'test_object',
  schema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false },
};
const request: LlmJsonRequest = {
  model: 'exact-model',
  outputTokens: 512,
  messages: [
    { role: 'system', content: 'Return JSON.' },
    { role: 'user', content: 'synthetic' },
  ],
  schema,
};
const endpointUrl = 'https://models.example/request';
const base = { endpointUrl, destination: freezeModelDestination(endpointUrl)!, credentialSecret: 'fixture-only-key' };
const options = () => ({ signal: new AbortController().signal, deadlineMs: Date.now() + 5000 });
const envelopes = {
  OPENAI_COMPATIBLE: {
    model: 'exact-model',
    choices: [{ finish_reason: 'stop', message: { content: '{"value":1}' } }],
    usage: { prompt_tokens: 120, completion_tokens: 10 },
  },
  OPENAI_RESPONSES: {
    model: 'exact-model',
    status: 'completed',
    output: [{ type: 'reasoning' }, { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"value":1}' }] }],
    usage: { input_tokens: 120, output_tokens: 10 },
  },
  ANTHROPIC_MESSAGES: {
    model: 'exact-model',
    type: 'message',
    role: 'assistant',
    stop_reason: 'end_turn',
    content: [
      { type: 'thinking', thinking: 'not output' },
      { type: 'text', text: '{"value":1}' },
    ],
    usage: { input_tokens: 20, cache_read_input_tokens: 70, cache_creation_input_tokens: 30, output_tokens: 10 },
  },
} satisfies Record<ModelAdapterKind, unknown>;

describe.each(['OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)('%s structured call', (adapterKind) => {
  it.each(['json_schema', 'json_object'] as const)('uses only the selected protocol in %s mode and settles actual usage once', async (structuredOutput) => {
    const sent: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const settle = vi.fn();
    const beforeSend = vi.fn();
    const result = await postLlmJson(
      {
        ...base,
        adapterKind,
        structuredOutput,
        transport: async (url, init) => {
          expect(url).toBe(endpointUrl);
          expect(init.redirect).toBe('manual');
          sent.push({ headers: init.headers, body: JSON.parse(init.body) });
          return Response.json(envelopes[adapterKind]);
        },
      },
      request,
      { ...options(), attempt: { beforeSend, settle } },
      16000,
    );
    expect(result).toEqual({ model: 'exact-model', content: '{"value":1}', fingerprint: null, responseCount: 1 });
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: 'COMPLETED', inputTokens: 120, outputTokens: 10, responseModelId: 'exact-model' }),
    );
    expect(sent).toHaveLength(1);
    const { headers, body } = sent[0]!;
    if (adapterKind === 'ANTHROPIC_MESSAGES') {
      expect(headers).toMatchObject({ 'x-api-key': 'fixture-only-key', 'anthropic-version': '2023-06-01' });
      expect(headers).not.toHaveProperty('authorization');
      expect(body.messages).toEqual([{ role: 'user', content: 'synthetic' }]);
      expect(body).toMatchObject({ model: 'exact-model', max_tokens: 512, stream: false });
      expect(body).not.toHaveProperty('response_format');
      if (structuredOutput === 'json_schema') expect(body.output_config).toEqual({ format: { type: 'json_schema', schema: schema.schema } });
      else {
        expect(body).not.toHaveProperty('output_config');
        expect(body.system).toContain(JSON.stringify(schema.schema));
      }
    } else {
      expect(headers.authorization).toBe('Bearer fixture-only-key');
      expect(headers).not.toHaveProperty('x-api-key');
      const formatPath = adapterKind === 'OPENAI_RESPONSES' ? 'text.format' : 'response_format';
      expect(body).toHaveProperty(`${formatPath}.type`, structuredOutput);
      if (adapterKind === 'OPENAI_RESPONSES') {
        expect(body).toMatchObject({ store: false, background: false, max_output_tokens: 512 });
        expect(body).not.toHaveProperty('messages');
        expect(body).not.toHaveProperty('response_format');
      }
      if (structuredOutput === 'json_object') expect(JSON.stringify(body)).toContain(JSON.stringify(JSON.stringify(schema.schema)).slice(1, -1));
      else expect(body).toHaveProperty(`${formatPath}.${adapterKind === 'OPENAI_RESPONSES' ? 'schema' : 'json_schema.schema'}`, schema.schema);
    }
  });

  it('never falls back to another protocol on provider rejection', async () => {
    const transport = vi.fn(async () => Response.json({ error: 'unsupported format' }, { status: 400 }));
    await expect(postLlmJson({ ...base, adapterKind, transport }, request, options(), 16000)).rejects.toMatchObject({
      code: 'MODEL_HTTP_PERMANENT',
      httpStatus: 400,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('rejects a response from a different model', async () => {
    const transport = async () => Response.json({ ...envelopes[adapterKind], model: 'different' });
    await expect(postLlmJson({ ...base, adapterKind, transport }, request, options(), 16000)).rejects.toMatchObject({ code: 'MODEL_IDENTITY_DRIFT' });
  });
});

it.each([
  ['OPENAI_RESPONSES', { ...envelopes.OPENAI_RESPONSES, status: 'incomplete' }],
  ['OPENAI_RESPONSES', { ...envelopes.OPENAI_RESPONSES, output: [{ type: 'function_call', arguments: '{"value":1}' }] }],
  [
    'OPENAI_RESPONSES',
    { ...envelopes.OPENAI_RESPONSES, output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'no' }] }] },
  ],
  ['ANTHROPIC_MESSAGES', { ...envelopes.ANTHROPIC_MESSAGES, stop_reason: 'max_tokens' }],
  ['ANTHROPIC_MESSAGES', { ...envelopes.ANTHROPIC_MESSAGES, stop_reason: 'refusal' }],
  ['ANTHROPIC_MESSAGES', { ...envelopes.ANTHROPIC_MESSAGES, content: [{ type: 'tool_use', input: { value: 1 } }] }],
  ['ANTHROPIC_MESSAGES', { ...envelopes.ANTHROPIC_MESSAGES, content: [{ type: 'thinking', thinking: '{"value":1}' }] }],
  ['OPENAI_COMPATIBLE', { ...envelopes.OPENAI_COMPATIBLE, choices: [{ finish_reason: 'length', message: { content: '{"value":1}' } }] }],
] as const)('refuses incomplete or non-answer output: %s', async (adapterKind, envelope) => {
  await expect(postLlmJson({ ...base, adapterKind, transport: async () => Response.json(envelope) }, request, options(), 16000)).rejects.toMatchObject({
    code: 'MODEL_OUTPUT_INVALID',
  });
});

it.each([undefined, null, '', 'fp-preserved'])('treats optional Chat fingerprint %j as metadata, not model identity', async (system_fingerprint) => {
  // A real SiliconFlow successful response supplies the empty string here.
  const result = await postLlmJson(
    { ...base, transport: async () => Response.json({ ...envelopes.OPENAI_COMPATIBLE, system_fingerprint }) },
    request,
    options(),
    16000,
  );
  expect(result).toMatchObject({ model: request.model, content: '{"value":1}', fingerprint: system_fingerprint || null });
});

it.each([4, {}, 'x'.repeat(513)])('rejects invalid Chat fingerprint metadata %j', async (system_fingerprint) => {
  await expect(
    postLlmJson({ ...base, transport: async () => Response.json({ ...envelopes.OPENAI_COMPATIBLE, system_fingerprint }) }, request, options(), 16000),
  ).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
});

it.each([
  { model: 'wrong-model' },
  { choices: [{ finish_reason: 'length', message: { content: '{"value":1}' } }] },
  { choices: [{ finish_reason: 'stop', message: { content: '{"value":1}', refusal: 'refused' } }] },
  { choices: [{ finish_reason: 'stop', message: { content: '{"value":1}', tool_calls: [{ function: { name: 'tool' } }] } }] },
])('empty metadata cannot bypass model identity or answer validation: %j', async (change) => {
  await expect(
    postLlmJson(
      { ...base, transport: async () => Response.json({ ...envelopes.OPENAI_COMPATIBLE, system_fingerprint: '', ...change }) },
      request,
      options(),
      16000,
    ),
  ).rejects.toMatchObject({ code: 'model' in change ? 'MODEL_IDENTITY_DRIFT' : 'MODEL_OUTPUT_INVALID' });
});
