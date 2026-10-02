import { expect, it, vi } from 'vitest';
import { CognitionJsonModelAdapter } from './cognition-json-adapter.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { reviewQuestionIntent } from '../../modules/cognition/review-question-selection.js';
import type { ReviewQuestionRequest, ReviewQuestionResult } from '../../modules/cognition/review-question-contract.js';

const request: ReviewQuestionRequest = {
  requestId: 'request',
  target: {
    kind: 'EXECUTION',
    problemId: '10000000-0000-4000-8000-000000000001',
    episodeId: '10000000-0000-4000-8000-000000000002',
    executionId: '10000000-0000-4000-8000-000000000003',
  },
  intent: reviewQuestionIntent(
    {
      kind: 'EXECUTION',
      problemId: '10000000-0000-4000-8000-000000000001',
      episodeId: '10000000-0000-4000-8000-000000000002',
      executionId: '10000000-0000-4000-8000-000000000003',
    },
    ['span-1'],
  ),
  spans: [{ evidenceSpanId: 'span-1', role: 'USER', quote: '检查取消条件；不能把相关误当因果。' }],
};
const result: ReviewQuestionResult = {
  targetVariable: request.intent.targetVariable,
  evidenceRefs: ['span-1'],
  question: { zh: '在原条件下是否解决？也可回答不知道或均不符合。', en: 'Was it solved under the original conditions? Unknown or neither is also valid.' },
};

function adapter(adapterKind: 'OPENAI_COMPATIBLE' | 'OPENAI_RESPONSES' | 'ANTHROPIC_MESSAGES', output: unknown, budget = 8000) {
  const transport = vi.fn(async (_url: string, _init: unknown) => {
    const content = JSON.stringify(output);
    const envelope =
      adapterKind === 'OPENAI_RESPONSES'
        ? {
            model: 'synthetic-model',
            status: 'completed',
            error: null,
            incomplete_details: null,
            output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content }] }],
            usage: { input_tokens: 100, output_tokens: 40 },
          }
        : adapterKind === 'ANTHROPIC_MESSAGES'
          ? {
              model: 'synthetic-model',
              type: 'message',
              role: 'assistant',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: content }],
              usage: { input_tokens: 100, output_tokens: 40 },
            }
          : {
              model: 'synthetic-model',
              choices: [{ message: { content }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 40 },
            };
    return new Response(JSON.stringify(envelope), { status: 200 });
  });
  const endpointUrl = 'https://models.example.test/question';
  return {
    transport,
    model: new CognitionJsonModelAdapter({
      adapterKind,
      endpointUrl,
      modelId: 'synthetic-model',
      destination: freezeModelDestination(endpointUrl)!,
      credentialSecret: null,
      inputBudgetTokens: budget,
      outputBudgetTokens: 512,
      transport,
    }),
  };
}
function options() {
  return {
    deadlineMs: Date.now() + 5000,
    signal: new AbortController().signal,
    attemptLimit: 1,
    repairLimit: 0,
    attempt: { beforeSend: vi.fn(), settle: vi.fn() },
  };
}

it.each(['OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)('uses the same strict REVIEW_QUESTION builder over %s', async (kind) => {
  const { model, transport } = adapter(kind, result);
  const call = options();
  expect(await model.question(request, call)).toEqual(result);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(call.attempt.beforeSend).toHaveBeenCalledTimes(1);
  expect(call.attempt.settle).toHaveBeenCalledWith(expect.objectContaining({ state: 'COMPLETED', inputTokens: 100, outputTokens: 40 }));
  const payload = JSON.parse((transport.mock.calls[0]![1] as { body: string }).body);
  expect(JSON.stringify(payload)).toContain('不能把相关误当因果');
  expect(JSON.stringify(payload)).toContain('span-1');
  expect(JSON.stringify(payload)).toContain('review-question-v1');
});

it.each([
  { ...result, targetVariable: 'unbound-variable' },
  { ...result, evidenceRefs: ['foreign-span'] },
  { ...result, evidenceRefs: ['span-1', 'span-1'] },
  { ...result, question: { zh: '是否解决？是否采用新标准？', en: result.question!.en } },
])('rejects a second variable, foreign or duplicate evidence and multiple questions', async (output) => {
  const { model, transport } = adapter('OPENAI_COMPATIBLE', output);
  await expect(model.question(request, options())).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
  expect(transport).toHaveBeenCalledTimes(1);
});

it('accepts no question and refuses an oversized input before send', async () => {
  expect(await adapter('OPENAI_COMPATIBLE', { ...result, question: null }).model.question(request, options())).toMatchObject({ question: null });
  const { model, transport } = adapter('OPENAI_COMPATIBLE', result, 1);
  const call = options();
  await expect(model.question(request, call)).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  expect(call.attempt.beforeSend).not.toHaveBeenCalled();
});
