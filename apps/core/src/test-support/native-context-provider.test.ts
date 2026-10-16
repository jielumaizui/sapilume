import { afterEach, describe, expect, it } from 'vitest';
import { assertNativeContextOutput, type NativeContextProvider, nativeDecisionPrompt, startNativeContextProvider } from './native-context-provider.js';

let provider: NativeContextProvider | undefined;
afterEach(async () => {
  await provider?.close();
  provider = undefined;
});
const block = 'Sapilume decision support:\nCheck the uniquely sourced maintenance record.';

describe('native model-input / visible-output fixture', () => {
  it.each([
    ['chat/completions', false],
    ['chat/completions', true],
    ['responses', false],
    ['responses', true],
    ['messages', false],
    ['messages', true],
  ] as const)('serves %s (stream=%s) and proves exact input/output across revocation', async (protocol, stream) => {
    provider = await startNativeContextProvider();
    for (const revoked of [false, true]) {
      const from = provider.requests.length;
      const content = `${nativeDecisionPrompt}\n${revoked ? '' : block}`;
      const body = protocol === 'responses' ? { input: [{ role: 'user', content }] } : { messages: [{ role: 'user', content }] };
      const response = await fetch(`${provider.url}/v1/${protocol}`, { method: 'POST', body: JSON.stringify({ ...body, stream, model: 'synthetic' }) });
      expect(response.status).toBe(200);
      const wire = await response.text();
      const values = stream
        ? wire
            .split('\n')
            .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
            .map((line) => JSON.parse(line.slice(6)))
        : [JSON.parse(wire)];
      const expected = provider.requests[from]!.output;
      if (protocol === 'messages') {
        expect(stream ? values.find((value) => value.type === 'content_block_delta').delta.text : values[0].content[0].text).toBe(expected);
        if (stream) expect(values.at(-1).type).toBe('message_stop');
      } else if (protocol === 'responses') {
        const completed = stream ? values.find((value) => value.type === 'response.completed').response : values[0];
        expect(completed.status).toBe('completed');
        expect(completed.output[0].content[0].text).toBe(expected);
        if (stream) expect(values.find((value) => value.type === 'response.output_text.delta').delta).toBe(expected);
      } else {
        expect(stream ? values[0].choices[0].delta.content : values[0].choices[0].message.content).toBe(expected);
        expect(values.at(-1).choices[0].finish_reason).toBe('stop');
      }
      assertNativeContextOutput(provider, from, expected, revoked ? null : block);
    }
  });

  it.each([false, true])('finishes Cline through its advertised completion tool (stream=%s)', async (stream) => {
    provider = await startNativeContextProvider();
    const response = await fetch(`${provider.url}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({
        stream,
        messages: [{ role: 'user', content: `${nativeDecisionPrompt}\n${block}` }],
        tools: [{ type: 'function', function: { name: 'attempt_completion' } }],
      }),
    });
    const wire = await response.text();
    const value = JSON.parse(
      stream
        ? wire
            .split('\n')
            .find((line) => line.startsWith('data: '))!
            .slice(6)
        : wire,
    );
    const call = (stream ? value.choices[0].delta : value.choices[0].message).tool_calls[0];
    expect(call.function.name).toBe('attempt_completion');
    assertNativeContextOutput(provider, 0, JSON.parse(call.function.arguments).result, block);
  });

  it('rejects handoff-only evidence, partial context, wrong round output, and revoked leakage', async () => {
    provider = await startNativeContextProvider();
    expect(() => assertNativeContextOutput(provider!, 0, 'handoff reported', block)).toThrow();
    const send = async (content: string) => {
      await fetch(`${provider!.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content }] }) });
      return provider!.requests.at(-1)!.output;
    };
    const first = await send(`${nativeDecisionPrompt}\n${block}`);
    expect(() => assertNativeContextOutput(provider!, 0, first, `${block} Missing sentence.`)).toThrow();
    expect(() => assertNativeContextOutput(provider!, 0, first, null)).toThrow();
    const checkpoint = provider.requests.length;
    const second = await send(`${nativeDecisionPrompt}\n${block}`);
    expect(() => assertNativeContextOutput(provider!, checkpoint, first, block)).toThrow();
    assertNativeContextOutput(provider, checkpoint, second, block);
  });

  it('does not mistake a title request or tool description for the main request with context', async () => {
    provider = await startNativeContextProvider();
    for (const body of [
      { messages: [{ role: 'user', content: `Title only. ${block}` }] },
      { messages: [{ role: 'user', content: nativeDecisionPrompt }], tools: [{ description: block }] },
    ]) {
      const from = provider.requests.length;
      await fetch(`${provider.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body) });
      expect(() => assertNativeContextOutput(provider!, from, provider!.requests.at(-1)!.output, block)).toThrow();
    }
  });

  it('rejects malformed bodies and oversized requests without hanging cleanup', async () => {
    provider = await startNativeContextProvider();
    for (const body of ['{', 'x'.repeat(1024 * 1024 + 1)]) {
      const response = await fetch(`${provider.url}/v1/messages`, { method: 'POST', body });
      expect(response.status).toBe(400);
      await response.text();
    }
    expect(provider.failures).toHaveLength(2);
  });
});
