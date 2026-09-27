import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildProfileSmokeRequest } from '../../modules/cognition/cognition-model-port.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { createCognitionInterpretationBatchJsonSchema } from './model-output-schema.js';
import { CognitionJsonModelAdapter } from './cognition-json-adapter.js';

const valid = JSON.parse(readFileSync(new URL('../../../test-fixtures/cognition-model/valid-batch.json', import.meta.url), 'utf8'));

it('interprets an Anthropic response using Messages authentication and the same domain validator', async () => {
  const endpointUrl = 'https://model.example/v1/messages';
  const sent: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const config = {
    endpointUrl,
    destination: freezeModelDestination(endpointUrl)!,
    modelId: 'native-model',
    credentialSecret: 'synthetic-test-key',
    inputBudgetTokens: 16000,
    outputBudgetTokens: 2048,
    adapterKind: 'ANTHROPIC_MESSAGES' as const,
    structuredOutput: 'json_schema' as const,
  };
  const adapter = new CognitionJsonModelAdapter({
    ...config,
    transport: async (_url, init) => {
      sent.push({ headers: init.headers, body: JSON.parse(init.body) });
      return Response.json({
        type: 'message',
        role: 'assistant',
        model: 'native-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(valid) }],
        usage: { input_tokens: 100, output_tokens: 200 },
      });
    },
  });
  await expect(
    adapter.interpret(buildProfileSmokeRequest('messages'), { signal: new AbortController().signal, deadlineMs: Date.now() + 5000 }),
  ).resolves.toMatchObject({ batch: valid, httpAttempts: 1, repairsUsed: 0 });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.headers).toMatchObject({ 'x-api-key': 'synthetic-test-key', 'anthropic-version': '2023-06-01' });
  expect(sent[0]!.headers).not.toHaveProperty('authorization');
  expect(sent[0]!.body).toMatchObject({ system: expect.any(String), output_config: { format: { type: 'json_schema' } } });
  expect(sent[0]!.body).not.toHaveProperty('response_format');
});

it('uses explicitly selected JSON mode with the same schema and strict local validation', async () => {
  const endpointUrl = 'https://model.example/chat/completions';
  const request = buildProfileSmokeRequest('json-mode');
  const config = {
    endpointUrl,
    destination: freezeModelDestination(endpointUrl)!,
    modelId: 'json-model',
    credentialSecret: null,
    inputBudgetTokens: 8192,
    outputBudgetTokens: 1024,
    structuredOutput: 'json_object' as const,
  };
  const sent: Array<{ response_format: unknown; messages: Array<{ content: string }> }> = [];
  const adapter = new CognitionJsonModelAdapter({
    ...config,
    transport: async (_url, init) => {
      const body = JSON.parse(init.body);
      sent.push(body);
      return Response.json({ model: 'json-model', choices: [{ message: { content: JSON.stringify(valid) } }] });
    },
  });
  await expect(adapter.interpret(request, { signal: new AbortController().signal, deadlineMs: Date.now() + 5000 })).resolves.toMatchObject({
    batch: valid,
    httpAttempts: 1,
    repairsUsed: 0,
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.response_format).toEqual({ type: 'json_object' });
  expect(sent[0]!.messages[0]!.content).toContain(JSON.stringify(createCognitionInterpretationBatchJsonSchema(request)));
});
