import { describe, expect, it } from 'vitest';
import { buildProfileSmokeRequest, type CognitionModelRequest } from '../../modules/cognition/cognition-model-port.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { CognitionJsonModelAdapter } from './cognition-json-adapter.js';

describe('OpenAI-compatible consolidation contract', () => {
  it('sends the frozen head identities and accepts only the strict judgment surface', async () => {
    let sent: Record<string, unknown> | null = null;
    const endpointUrl = 'https://models.example.test/v1/chat/completions';
    const adapter = new CognitionJsonModelAdapter({
      endpointUrl,
      modelId: 'qwen3-synthetic',
      credentialSecret: null,
      destination: freezeModelDestination(endpointUrl)!,
      inputBudgetTokens: 4_096,
      outputBudgetTokens: 1_024,
      transport: async (_url, init) => {
        sent = JSON.parse(init.body) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: 'qwen3-synthetic',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    interpretations: [],
                    consolidationJudgment: {
                      decision: 'NO_CHANGE',
                      reasonCode: 'HEADS_ALREADY_COHERENT',
                    },
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const request: CognitionModelRequest = {
      ...buildProfileSmokeRequest('consolidation-contract'),
      triggerKind: 'CONSOLIDATION',
      modelPurpose: 'COGNITION_CONSOLIDATION',
      candidateRevisions: [
        { revisionId: 'cognition-r1', statement: 'first head', temporalValidity: { kind: 'STANDING' } },
        { revisionId: 'cognition-r2', statement: 'second head', temporalValidity: { kind: 'STANDING' } },
      ],
      consolidationRevisionIds: ['cognition-r1', 'cognition-r2'],
    };
    const result = await adapter.interpret(request, {
      deadlineMs: Date.now() + 10_000,
      signal: new AbortController().signal,
    });
    expect(result.batch).toMatchObject({
      interpretations: [],
      consolidationJudgment: { decision: 'NO_CHANGE' },
    });
    const messages = sent!['messages'] as Array<{ role: string; content: string }>;
    expect(messages[0]?.content).toContain('never claim that a current head was written or merged');
    expect(JSON.parse(messages[1]!.content)).toMatchObject({
      consolidationRevisionIds: ['cognition-r1', 'cognition-r2'],
    });
    const schema = (
      sent!['response_format'] as {
        json_schema: { schema: Record<string, unknown> };
      }
    ).json_schema.schema;
    expect(schema['required']).toContain('consolidationJudgment');
    expect((schema['properties'] as Record<string, unknown>)['windowContentResult']).toBeUndefined();
  });
});
