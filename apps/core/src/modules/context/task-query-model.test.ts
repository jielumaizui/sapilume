import { describe, expect, it, vi } from 'vitest';
import { TaskQueryJsonAdapter } from '../../adapters/remote-model/task-query-json-adapter.js';
import { freezeModelDestination } from '../user-control/user-control-contract.js';
import { buildTaskQuery } from './task-query.js';
import { CognitionModelCallAborted } from '../cognition/cognition-model-port.js';
import { TASK_QUERY_PROMPT_VERSION, TaskQueryInterpreter, applyTaskQueryInterpretation, type TaskQueryInterpretation } from './task-query-model.js';

const result: TaskQueryInterpretation = { promptVersion: TASK_QUERY_PROMPT_VERSION, state: 'NEEDS_CONTEXT', refs: [] };
const profile = {
  role: 'LLM' as const,
  profileId: 'llm',
  profileGeneration: 1,
  destinationFingerprint: `sha256:${'a'.repeat(64)}`,
  permissionId: 'grant-query',
  permissionGeneration: 1,
};

describe('Context task query interpretation purpose', () => {
  it.each(['OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)('uses one strict %s payload and reported usage', async (adapterKind) => {
    const url = 'https://models.example.test/query';
    const beforeSend = vi.fn(),
      settle = vi.fn();
    let payload: unknown;
    const adapter = new TaskQueryJsonAdapter({
      adapterKind,
      endpointUrl: url,
      destination: freezeModelDestination(url)!,
      modelId: 'synthetic-model',
      credentialSecret: null,
      inputBudgetTokens: 8000,
      outputBudgetTokens: 512,
      transport: async (_url, init) => {
        payload = JSON.parse(init.body);
        const content = JSON.stringify(result);
        const envelope =
          adapterKind === 'OPENAI_RESPONSES'
            ? {
                model: 'synthetic-model',
                status: 'completed',
                error: null,
                incomplete_details: null,
                output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content }] }],
                usage: { input_tokens: 23, output_tokens: 5 },
              }
            : adapterKind === 'ANTHROPIC_MESSAGES'
              ? {
                  model: 'synthetic-model',
                  type: 'message',
                  role: 'assistant',
                  stop_reason: 'end_turn',
                  content: [{ type: 'text', text: content }],
                  usage: { input_tokens: 23, output_tokens: 5 },
                }
              : { model: 'synthetic-model', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 23, completion_tokens: 5 } };
        return new Response(JSON.stringify(envelope), { status: 200 });
      },
    });
    const query = buildTaskQuery('同上');
    expect(
      await adapter.interpret(
        { promptVersion: TASK_QUERY_PROMPT_VERSION, fragments: query.spans },
        { signal: new AbortController().signal, deadlineMs: Date.now() + 5000, attempt: { beforeSend, settle } },
      ),
    ).toEqual(result);
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ state: 'COMPLETED', inputTokens: 23, outputTokens: 5 }));
    expect(JSON.stringify(payload)).toContain('同上');
    expect(JSON.stringify(payload)).toContain('task-query-interpretation-v1');
    expect(JSON.stringify(payload)).not.toContain('COGNITION_CONSOLIDATION');
  });

  it('waits for an asynchronous send fence and refuses transport when that fence rejects', async () => {
    const url = 'https://models.example.test/query';
    const transport = vi.fn(async () => Response.json({}));
    const adapter = new TaskQueryJsonAdapter({
      adapterKind: 'OPENAI_COMPATIBLE',
      endpointUrl: url,
      destination: freezeModelDestination(url)!,
      modelId: 'synthetic-model',
      credentialSecret: null,
      inputBudgetTokens: 8000,
      outputBudgetTokens: 512,
      transport,
    });
    const stage = new TaskQueryInterpreter(async () => ({ adapter, timeoutMs: 1000, profile, isCurrent: () => true }));
    const beforeSend = vi.fn(async () => {
      throw new CognitionModelCallAborted();
    });
    expect(
      await stage.interpret({
        query: buildTaskQuery('同上'),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 1000,
        canSend: () => true,
        sourceCurrent: () => true,
        attempt: { beforeSend, settle: vi.fn() },
      }),
    ).toBeNull();
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(transport).not.toHaveBeenCalled();
  });

  it('never accepts invented spans or a resolved target without a supplied reference', () => {
    const query = buildTaskQuery('Compare nebula-7. Do not deploy.');
    expect(() => applyTaskQueryInterpretation(query, { ...result, state: 'RESOLVED' })).toThrow('query target is missing');
    expect(() => applyTaskQueryInterpretation(query, { ...result, refs: [{ startChar: 0, endChar: 1000, slot: 'OBJECT' }] })).toThrow('query span');
    const applied = applyTaskQueryInterpretation(query, {
      ...result,
      state: 'RESOLVED',
      refs: [
        { startChar: 0, endChar: 7, slot: 'TARGET' },
        { startChar: 8, endChar: 16, slot: 'OBJECT' },
      ],
    });
    expect(applied.objectTerms).toContain('nebula-7');
    expect(applied.text).toBe(query.text);
    expect(applied.negationSpans).toEqual(query.negationSpans);
  });

  it.each(['clear', 'no grant', 'spent', 'source deleted'] as const)('sends no extra query when %s', async (reason) => {
    const interpret = vi.fn(async () => result);
    const resolve = vi.fn(async () => (reason === 'no grant' ? null : { adapter: { interpret }, timeoutMs: 1000, profile, isCurrent: () => true }));
    const stage = new TaskQueryInterpreter(resolve);
    const output = await stage.interpret({
      query: buildTaskQuery(reason === 'clear' ? 'Compare nebula-7.' : '同上'),
      signal: new AbortController().signal,
      deadlineMs: Date.now() + 1000,
      canSend: () => reason !== 'spent',
      sourceCurrent: () => reason !== 'source deleted',
      attempt: { beforeSend: vi.fn(), settle: vi.fn() },
    });
    expect(output).toBeNull();
    expect(interpret).not.toHaveBeenCalled();
  });

  it('checks permission and the exact Source again immediately before the single send', async () => {
    let permitted = true;
    const beforeSend = vi.fn();
    const stage = new TaskQueryInterpreter(async () => ({
      timeoutMs: 1000,
      profile,
      isCurrent: () => permitted,
      adapter: {
        interpret: async (_request, options) => {
          permitted = false;
          options.attempt!.beforeSend();
          return result;
        },
      },
    }));
    expect(
      await stage.interpret({
        query: buildTaskQuery('同上'),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 1000,
        canSend: () => true,
        sourceCurrent: () => true,
        attempt: { beforeSend, settle: vi.fn() },
      }),
    ).toBeNull();
    expect(beforeSend).not.toHaveBeenCalled();
  });
});
