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

describe('explicit native remote forwarding with local synthetic upstream', () => {
  const upstreams: import('node:http').Server[] = [];
  afterEach(async () => {
    await provider?.close();
    provider = undefined;
    for (const server of upstreams.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
  async function upstream(handler: import('node:http').RequestListener) {
    const { createServer } = await import('node:http');
    const server = createServer(handler);
    upstreams.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test upstream address');
    return `http://127.0.0.1:${address.port}`;
  }
  function configuration(endpoint: string, wire: 'chat/completions' | 'responses' | 'messages') {
    return {
      mode: 'REMOTE_FORWARD' as const,
      fixtureId: 'synthetic-authorized-fixture',
      endpoint,
      wire,
      model: 'exact-model',
      credentialRef: 'memory-only',
      resolveCredential: async () => 'SECRET-ONLY-IN-MEMORY',
      auth: 'BEARER' as const,
      transportHeaders: {},
      requestTimeoutMs: 1000,
      budget: {
        maxRequests: 2,
        maxTotalTokens: 100000,
        maxCostUsd: 10,
        maxInputTokensPerRequest: 20000,
        maxOutputTokensPerRequest: 100,
        inputUsdPerMillionTokens: 1,
        outputUsdPerMillionTokens: 2,
      },
    };
  }
  for (const wire of ['chat/completions', 'responses', 'messages'] as const)
    for (const stream of [false, true]) {
      it(`preserves ${wire} bytes and correlation (stream=${stream})`, async () => {
        let received = '';
        let authorization: string | undefined;
        const usage = { input_tokens: 7, output_tokens: 3, secret: 'SECRET-ONLY-IN-MEMORY' };
        const reply = stream ? `data: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n` : JSON.stringify({ usage, answer: '{"answer":"BETA"}' });
        const remote = await upstream(async (req, res) => {
          authorization = req.headers.authorization;
          for await (const chunk of req) received += chunk;
          res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
          res.end(reply);
        });
        provider = await startNativeContextProvider(configuration(`${remote}/v1/${wire}`, wire));
        const body = JSON.stringify({
          model: 'exact-model',
          stream,
          max_tokens: 100,
          messages: [{ role: 'user', content: `${block} SECRET-ONLY-IN-MEMORY` }],
          tools: [{ description: 'not conversation' }],
        });
        const response = await fetch(`${provider.url}/v1/${wire}`, { method: 'POST', body, headers: { authorization: 'local-secret-must-not-forward' } });
        expect(await response.text()).toBe(reply);
        expect(received).toBe(body);
        expect(authorization).toBe('Bearer SECRET-ONLY-IN-MEMORY');
        expect(provider.forwardRequests).toHaveLength(1);
        const record = provider.forwardRequests[0]!;
        expect(record).toMatchObject({
          fixtureId: 'synthetic-authorized-fixture',
          requestOrdinal: 0,
          outcome: 'COMPLETE',
          usage: [{ input_tokens: 7, output_tokens: 3 }],
        });
        expect(record.firstByteMs).toBeGreaterThanOrEqual(record.arrivedMs);
        expect(record.endedMs).toBeGreaterThanOrEqual(record.firstByteMs!);
        expect(JSON.stringify(provider.forwardRequests)).not.toContain('SECRET-ONLY-IN-MEMORY');
        expect(JSON.stringify(provider.requests)).not.toContain('SECRET-ONLY-IN-MEMORY');
        expect(() => assertNativeContextOutput(provider!, 0, '', block)).toThrow();
      });
    }
  it('reserves unknown usage, counts remote errors, and stops before exceeding budget', async () => {
    let sends = 0;
    const remote = await upstream((_req, res) => {
      sends++;
      res.writeHead(429, { 'content-type': 'application/json' }).end('{"error":"busy"}');
    });
    provider = await startNativeContextProvider({
      ...configuration(`${remote}/v1/chat/completions`, 'chat/completions'),
      budget: { ...configuration('', 'chat/completions').budget, maxRequests: 1 },
    });
    const send = () =>
      fetch(`${provider!.url}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: 'exact-model', max_tokens: 100, messages: [{ role: 'user', content: 'task' }] }),
      });
    expect((await send()).status).toBe(429);
    expect((await send()).status).toBe(400);
    expect(sends).toBe(1);
    expect(provider.forwardRequests[0]).toMatchObject({ outcome: 'REMOTE_ERROR', usage: 'UNKNOWN', reservedTokens: 20100 });
  });
  it('does not redirect, change model, invent output bounds, or retry', async () => {
    let sends = 0;
    const remote = await upstream((_req, res) => {
      sends++;
      res.writeHead(307, { location: 'https://unapproved.invalid/' }).end('redirect');
    });
    provider = await startNativeContextProvider(configuration(`${remote}/v1/responses`, 'responses'));
    const send = (body: unknown) => fetch(`${provider!.url}/v1/responses`, { method: 'POST', redirect: 'manual', body: JSON.stringify(body) });
    expect((await send({ model: 'wrong', max_output_tokens: 100 })).status).toBe(400);
    expect((await send({ model: 'exact-model' })).status).toBe(400);
    const response = await send({ model: 'exact-model', max_output_tokens: 100, input: 'text' });
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBeNull();
    expect(sends).toBe(1);
  });
  it('propagates disconnect and fixture shutdown to the original upstream request', async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });
    let arrived!: () => void;
    const ready = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const remote = await upstream((req, res) => {
      req.resume();
      res.on('close', upstreamClosed);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"start":true}\n\n');
      arrived();
    });
    provider = await startNativeContextProvider(configuration(`${remote}/v1/messages`, 'messages'));
    const abort = new AbortController();
    const response = await fetch(`${provider.url}/v1/messages`, {
      method: 'POST',
      signal: abort.signal,
      body: JSON.stringify({ model: 'exact-model', stream: true, max_tokens: 100, messages: [] }),
    });
    await ready;
    abort.abort();
    await expect(response.text()).rejects.toThrow();
    await closed;
    await provider.close();
    expect(provider.forwardRequests[0]?.outcome).toBe('CANCELLED');
    provider = undefined;
  });
});
