import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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

export interface NativeRemoteForwardConfiguration {
  readonly mode: 'REMOTE_FORWARD';
  readonly fixtureId: string;
  readonly endpoint: string;
  readonly wire: 'chat/completions' | 'responses' | 'messages';
  readonly model: string;
  readonly credentialRef: string;
  readonly resolveCredential: (reference: string) => Promise<string>;
  readonly auth: 'BEARER' | 'ANTHROPIC_KEY';
  readonly transportHeaders: Readonly<Record<string, string>>;
  readonly requestTimeoutMs: number;
  readonly budget: {
    readonly maxRequests: number;
    readonly maxTotalTokens: number;
    readonly maxCostUsd: number;
    readonly maxInputTokensPerRequest: number;
    readonly maxOutputTokensPerRequest: number;
    readonly inputUsdPerMillionTokens: number;
    readonly outputUsdPerMillionTokens: number;
  };
}

interface ForwardObservation {
  readonly fixtureId: string;
  readonly requestId: string;
  readonly requestOrdinal: number;
  readonly arrivedMs: number;
  readonly requestDigest: string;
  readonly input: string;
  readonly reservedTokens: number;
  readonly reservedCostUsd: number;
  status: number | null;
  firstByteMs: number | null;
  endedMs: number | null;
  responseDigest: string | null;
  usage: unknown;
  outcome: 'SENDING' | 'COMPLETE' | 'REMOTE_ERROR' | 'CANCELLED' | 'FAILED';
}

function observedUsage(bytes: Buffer, streaming: boolean): unknown {
  try {
    const values: unknown[] = streaming
      ? bytes
          .toString('utf8')
          .split('\n')
          .filter((line) => line.startsWith('data:') && line.slice(5).trim() !== '[DONE]')
          .map((line) => JSON.parse(line.slice(5)))
      : [JSON.parse(bytes.toString('utf8'))];
    const usage = values.flatMap((value) => {
      if (value === null || typeof value !== 'object') return [];
      const record = value as Record<string, unknown>;
      return [
        record['usage'],
        (record['response'] as Record<string, unknown> | undefined)?.['usage'],
        (record['message'] as Record<string, unknown> | undefined)?.['usage'],
      ].filter((value) => value !== undefined);
    });
    // Anthropic may split input/output usage over separate events: retain every observed part.
    const numeric = usage.flatMap((value) => {
      if (value === null || typeof value !== 'object') return [];
      const row = Object.fromEntries(
        Object.entries(value).filter(
          ([key, n]) =>
            [
              'input_tokens',
              'output_tokens',
              'prompt_tokens',
              'completion_tokens',
              'total_tokens',
              'cache_creation_input_tokens',
              'cache_read_input_tokens',
            ].includes(key) &&
            typeof n === 'number' &&
            Number.isSafeInteger(n) &&
            n >= 0,
        ),
      );
      return Object.keys(row).length === 0 ? [] : [row];
    });
    return numeric.length === 0 ? 'UNKNOWN' : numeric;
  } catch {
    return 'UNKNOWN';
  }
}

/** Native clients still load their real Sapilume hooks/plugins. Forwarding is explicit and test-only. */
export async function startNativeContextProvider(configuration: { readonly mode: 'SYNTHETIC' } | NativeRemoteForwardConfiguration = { mode: 'SYNTHETIC' }) {
  const forward = configuration.mode === 'REMOTE_FORWARD' ? configuration : null;
  let secret = '';
  if (forward !== null) {
    const url = new URL(forward.endpoint);
    if (url.username || url.password || url.hash || url.search || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')))
      throw new Error('Invalid exact native forwarding endpoint');
    if (!url.pathname.endsWith(`/${forward.wire}`) || !forward.model || !forward.fixtureId || !forward.credentialRef)
      throw new Error('Native forwarding identity is incomplete');
    if (!Number.isSafeInteger(forward.requestTimeoutMs) || forward.requestTimeoutMs < 1) throw new Error('Native forwarding deadline is required');
    const b = forward.budget;
    if (
      !Number.isInteger(b.maxRequests) ||
      b.maxRequests < 1 ||
      b.maxRequests > 32 ||
      [b.maxTotalTokens, b.maxInputTokensPerRequest, b.maxOutputTokensPerRequest].some((n) => !Number.isSafeInteger(n) || n < 1) ||
      [b.maxCostUsd, b.inputUsdPerMillionTokens, b.outputUsdPerMillionTokens].some((n) => !Number.isFinite(n) || n < 0)
    )
      throw new Error('Invalid native forwarding budget');
    if (Object.keys(forward.transportHeaders).some((header) => !['anthropic-version', 'anthropic-beta'].includes(header.toLowerCase())))
      throw new Error('Unapproved native forwarding transport header');
    secret = await forward.resolveCredential(forward.credentialRef);
    if (!secret || /[\r\n]/.test(secret)) throw new Error('Invalid native forwarding credential');
  }
  const redact = (value: string) => (secret ? value.replaceAll(secret, '[REDACTED]') : value);
  const forwardRequests: ForwardObservation[] = [];
  const active = new Map<AbortController, Promise<void>>();
  let reservedTokens = 0,
    reservedCostUsd = 0;
  const requests: Request[] = [];
  const failures: string[] = [];
  const server = createServer(async (request, response) => {
    const arrivedMs = performance.now();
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
      const rawBody = Buffer.concat(chunks);
      const body = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
      // Exclude tools/schema/metadata: a tool description is not model conversation input.
      const input = textValues([body['system'], body['instructions'], body['messages'], body['input']]);
      const withContext = input.includes(contextHeading);
      if (forward !== null) {
        if (request.method !== 'POST' || !path.endsWith(`/${forward.wire}`) || body['model'] !== forward.model)
          throw new Error('Native forwarding wire/model mismatch');
        const b = forward.budget;
        const outputLimits = [body['max_tokens'], body['max_completion_tokens'], body['max_output_tokens']].filter((value) => value !== undefined);
        if (
          outputLimits.length !== 1 ||
          typeof outputLimits[0] !== 'number' ||
          !Number.isSafeInteger(outputLimits[0]) ||
          outputLimits[0] < 1 ||
          outputLimits[0] > b.maxOutputTokensPerRequest
        )
          throw new Error('Native forwarding output bound is missing or exceeded');
        // Text-only tasks: reserve the configured input cap, never charge unknown usage as zero.
        if (rawBody.byteLength + 256 > b.maxInputTokensPerRequest || /"(?:image_url|input_audio|image|audio|document)"\s*:/.test(rawBody.toString('utf8')))
          throw new Error('Native forwarding input is outside the approved text budget');
        const tokens = b.maxInputTokensPerRequest + b.maxOutputTokensPerRequest;
        const cost = (b.maxInputTokensPerRequest * b.inputUsdPerMillionTokens + b.maxOutputTokensPerRequest * b.outputUsdPerMillionTokens) / 1_000_000;
        if (forwardRequests.length >= b.maxRequests || reservedTokens + tokens > b.maxTotalTokens || reservedCostUsd + cost > b.maxCostUsd)
          throw new Error('Native forwarding budget exhausted');
        reservedTokens += tokens;
        reservedCostUsd += cost;
        const record: ForwardObservation = {
          fixtureId: forward.fixtureId,
          requestId: randomUUID(),
          requestOrdinal: forwardRequests.length,
          arrivedMs,
          requestDigest: createHash('sha256').update(rawBody).digest('hex'),
          input: redact(input),
          reservedTokens: tokens,
          reservedCostUsd: cost,
          status: null,
          firstByteMs: null,
          endedMs: null,
          responseDigest: null,
          usage: 'UNKNOWN',
          outcome: 'SENDING',
        };
        forwardRequests.push(record);
        requests.push({ input: redact(input), output: '', withContext });
        const controller = new AbortController();
        let settled!: () => void;
        active.set(
          controller,
          new Promise<void>((resolve) => {
            settled = resolve;
          }),
        );
        const disconnected = () => {
          if (!response.writableFinished) controller.abort(new Error('Native client disconnected'));
        };
        response.once('close', disconnected);
        const timer = setTimeout(() => controller.abort(new Error('Native forwarding deadline')), forward.requestTimeoutMs);
        const observed: Buffer[] = [];
        let observedBytes = 0;
        const hash = createHash('sha256');
        try {
          const upstream = await fetch(forward.endpoint, {
            method: 'POST',
            body: rawBody,
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'content-type': 'application/json',
              ...forward.transportHeaders,
              ...(forward.auth === 'BEARER' ? { authorization: `Bearer ${secret}` } : { 'x-api-key': secret }),
            },
          });
          record.status = upstream.status;
          response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream' });
          if (upstream.body === null) response.end();
          else
            await pipeline(
              Readable.fromWeb(upstream.body),
              new Transform({
                transform(chunk: Buffer, _encoding, done) {
                  record.firstByteMs ??= performance.now();
                  hash.update(chunk);
                  observedBytes += chunk.length;
                  if (observedBytes <= 1024 * 1024) observed.push(Buffer.from(chunk));
                  else observed.length = 0;
                  done(null, chunk);
                },
              }),
              response,
            );
          record.responseDigest = hash.digest('hex');
          record.usage = observedBytes <= 1024 * 1024 ? observedUsage(Buffer.concat(observed), body['stream'] === true) : 'UNKNOWN';
          record.outcome = upstream.ok ? 'COMPLETE' : 'REMOTE_ERROR';
        } catch (error) {
          record.outcome = controller.signal.aborted ? 'CANCELLED' : 'FAILED';
          throw error;
        } finally {
          record.endedMs = performance.now();
          clearTimeout(timer);
          response.off('close', disconnected);
          active.delete(controller);
          settled();
        }
        return;
      }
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
      failures.push(redact(error instanceof Error ? error.message : String(error)));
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
    mode: configuration.mode,
    requests,
    forwardRequests,
    failures,
    async close() {
      const pending = [...active.values()];
      for (const controller of active.keys()) controller.abort(new Error('Native fixture closed'));
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      await Promise.all(pending);
    },
  };
}

export type NativeContextProvider = Awaited<ReturnType<typeof startNativeContextProvider>>;

export function assertNativeContextOutput(provider: NativeContextProvider, fromRequest: number, output: string, expectedBlock: string | null): void {
  expect(provider.mode, 'Synthetic markers cannot prove remote native output').toBe('SYNTHETIC');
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
