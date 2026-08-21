import { describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleCognitionModelAdapter } from '../cognition-model/openai-compatible-adapter.js';
import { buildProfileSmokeRequest } from '../../modules/cognition/cognition-model-port.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { estimateModelInputTokens } from '../../support/model-token-estimate.js';

const endpointUrl = 'https://models.example.test/v1/chat/completions';

describe('OpenAI-compatible serialized input budget', () => {
  it('keeps one canonical four-byte local sizing boundary', () => {
    expect(estimateModelInputTokens(0)).toBe(1);
    expect(estimateModelInputTokens(4)).toBe(1);
    expect(estimateModelInputTokens(5)).toBe(2);
  });

  it('binds the Cognition role budget to the shared pre-transport admission gate', async () => {
    const transport = vi.fn(async () => new Response('{}', { status: 200 }));
    const adapter = new OpenAiCompatibleCognitionModelAdapter({
      endpointUrl,
      destination: freezeModelDestination(endpointUrl)!,
      modelId: 'model-2026-08-01',
      credentialSecret: null,
      inputBudgetTokens: 1,
      outputBudgetTokens: 1_000,
      totalAttempts: 1,
      maxStructuredRepairs: 0,
      transport,
    });

    await expect(
      adapter.interpret(buildProfileSmokeRequest('smoke-request-1'), {
        deadlineMs: Date.now() + 5_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'MODEL_INPUT_TOO_LARGE', attemptsUsed: 1 });
    expect(transport).not.toHaveBeenCalled();
  });
});
