import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { stripVTControlCharacters } from 'node:util';
import { expect } from 'vitest';

const contextHeading = 'Sapilume decision support:';
export const nativeDecisionPrompt = 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.';

type Request = { readonly input: string; readonly output: string; readonly withContext: boolean };

function textValues(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textValues).join('\n');
  if (value !== null && typeof value === 'object') return Object.values(value).map(textValues).join('\n');
  return '';
}

/** Synthetic wire fixture only. Native clients still load their real Sapilume hooks/plugins. */
export async function startNativeContextProvider() {
  const requests: Request[] = [];
  const failures: string[] = [];
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && path === '/api.json') {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      if (!['/v1/chat/completions', '/v1/responses', '/v1/messages', '/messages'].includes(path)) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 1024 * 1024) throw new Error('Native fixture request exceeds 1 MiB');
        chunks.push(Buffer.from(chunk));
      }
      if (requests.length >= 32) throw new Error('Native fixture request budget exceeded');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      // Exclude tools/schema/metadata: a tool description is not model conversation input.
      const input = textValues([body['system'], body['instructions'], body['messages'], body['input']]);
      const withContext = input.includes(contextHeading);
      const output = `SAPILUME_${withContext ? 'CONTEXT' : 'BASELINE'}_VISIBLE_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      requests.push({ input, output, withContext });
      const id = `synthetic_${randomUUID()}`;
      const model = typeof body['model'] === 'string' ? body['model'] : 'synthetic';
      const stream = body['stream'] === true;
      response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
      const event = (type: string, value: unknown) => response.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
      if (path.endsWith('/messages')) {
        const message = {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: output }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        };
        if (!stream) response.end(JSON.stringify(message));
        else {
          event('message_start', {
            type: 'message_start',
            message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
          });
          event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: output } });
          event('content_block_stop', { type: 'content_block_stop', index: 0 });
          event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
          event('message_stop', { type: 'message_stop' });
          response.end();
        }
      } else if (path.endsWith('/responses')) {
        const part = { type: 'output_text', text: output, annotations: [] };
        const item = { id: `${id}_message`, type: 'message', status: 'completed', role: 'assistant', content: [part] };
        const result = {
          id,
          object: 'response',
          created_at: 1,
          status: 'completed',
          model,
          output: [item],
          usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
          error: null,
          incomplete_details: null,
        };
        if (!stream) response.end(JSON.stringify(result));
        else {
          let sequence = 0;
          const send = (type: string, fields: Record<string, unknown>) => event(type, { type, sequence_number: sequence++, ...fields });
          send('response.created', { response: { ...result, status: 'in_progress', output: [] } });
          send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
          send('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { ...part, text: '' } });
          send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: output });
          send('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: output });
          send('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part });
          send('response.output_item.done', { output_index: 0, item });
          send('response.completed', { response: result });
          response.end();
        }
      } else {
        // Cline requires its public completion tool to finish a task; use the
        // advertised tool rather than forcing a plain-text retry loop.
        const tools = body['tools'] as { function?: { name?: string } }[] | undefined;
        const completion = tools?.some((tool) => tool.function?.name === 'attempt_completion');
        const toolCalls = [{ id: `${id}_tool`, type: 'function', function: { name: 'attempt_completion', arguments: JSON.stringify({ result: output }) } }];
        const message = { role: 'assistant', content: completion ? null : output, ...(completion ? { tool_calls: toolCalls } : {}) };
        const base = { id, created: 1, model };
        const finishReason = completion ? 'tool_calls' : 'stop';
        if (!stream)
          response.end(
            JSON.stringify({
              ...base,
              object: 'chat.completion',
              choices: [{ index: 0, message, finish_reason: finishReason }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            }),
          );
        else {
          const delta = completion ? { ...message, tool_calls: toolCalls.map((tool, index) => ({ ...tool, index })) } : message;
          for (const choice of [
            { index: 0, delta, finish_reason: null },
            { index: 0, delta: {}, finish_reason: finishReason },
          ]) {
            response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [choice] })}\n\n`);
          }
          response.end('data: [DONE]\n\n');
        }
      }
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Native fixture address unavailable');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    failures,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

export type NativeContextProvider = Awaited<ReturnType<typeof startNativeContextProvider>>;

export function assertNativeContextOutput(provider: NativeContextProvider, fromRequest: number, output: string, expectedBlock: string | null): void {
  expect(provider.failures).toEqual([]);
  const requests = provider.requests.slice(fromRequest);
  const main = requests.filter((request) => request.input.includes(nativeDecisionPrompt));
  expect(main.length, 'Native main model request is missing').toBeGreaterThan(0);
  const visible = stripVTControlCharacters(output);
  if (expectedBlock === null) {
    expect(
      requests.every((request) => !request.withContext),
      'Revoked context reached the model',
    ).toBe(true);
    expect(
      main.some((request) => visible.includes(request.output)),
      'Fresh baseline response was not rendered',
    ).toBe(true);
    expect(visible).not.toContain('SAPILUME_CONTEXT_VISIBLE_');
  } else {
    expect(expectedBlock).toContain(contextHeading);
    expect(
      main.some((request) => request.input.includes(expectedBlock) && visible.includes(request.output)),
      'Exact context and the corresponding response must reach the native client',
    ).toBe(true);
  }
}
