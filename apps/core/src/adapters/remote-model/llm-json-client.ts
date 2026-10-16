import { z } from 'zod';
import { type CognitionModelCallOptions, CognitionModelPermanentFailure } from '../../modules/cognition/cognition-model-port.js';
import type { LlmStructuredOutputMode, ModelAdapterKind } from '../../modules/user-control/user-control-contract.js';
import { postRemoteModelJson, type RemoteModelTransportConfig } from './remote-model-transport.js';

export interface LlmConnectionOptions {
  readonly adapterKind?: ModelAdapterKind | undefined;
  readonly structuredOutput?: LlmStructuredOutputMode | undefined;
}

export interface LlmJsonRequest {
  readonly model: string;
  readonly messages: readonly { readonly role: 'system' | 'user' | 'assistant'; readonly content: string }[];
  readonly outputTokens: number;
  readonly schema: { readonly name: string; readonly schema: unknown };
}

export const LLM_MAX_RESPONSE_CHOICES = 8;
export const LLM_MAX_CONTENT_BYTES = 1024 * 1024;
const ContentSchema = z.string().refine((value) => Buffer.byteLength(value, 'utf8') <= LLM_MAX_CONTENT_BYTES);
const ChatEnvelopeSchema = z.object({
  model: z.string().min(1),
  system_fingerprint: z.string().max(512).nullable().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.literal('stop').nullable().optional(),
        message: z.object({ content: ContentSchema, refusal: z.null().optional(), tool_calls: z.array(z.never()).optional() }),
      }),
    )
    .min(1)
    .max(LLM_MAX_RESPONSE_CHOICES),
});
const ResponsesEnvelopeSchema = z.object({
  model: z.string().min(1),
  status: z.literal('completed'),
  error: z.null().optional(),
  incomplete_details: z.null().optional(),
  output: z
    .array(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('reasoning') }),
        z.object({
          type: z.literal('message'),
          role: z.literal('assistant'),
          status: z.literal('completed'),
          content: z.array(z.object({ type: z.literal('output_text'), text: ContentSchema })).min(1),
        }),
      ]),
    )
    .min(1),
});
const MessagesEnvelopeSchema = z.object({
  type: z.literal('message'),
  role: z.literal('assistant'),
  model: z.string().min(1),
  stop_reason: z.literal('end_turn'),
  content: z
    .array(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('text'), text: ContentSchema }),
        z.object({ type: z.literal('thinking') }),
        z.object({ type: z.literal('redacted_thinking') }),
      ]),
    )
    .min(1),
});

function invalid(): never {
  throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'the model response was incomplete, refused, or incompatible with the selected protocol');
}

/** Stateless text-only structured calls. Domain validation remains with each caller. */
export async function postLlmJson(
  config: RemoteModelTransportConfig & LlmConnectionOptions,
  request: LlmJsonRequest,
  options: CognitionModelCallOptions,
  inputBudgetTokens: number,
): Promise<{ readonly model: string; readonly content: string; readonly fingerprint: string | null; readonly responseCount: number }> {
  const protocol = config.adapterKind ?? 'OPENAI_COMPATIBLE';
  const jsonOnly = config.structuredOutput === 'json_object';
  const schemaInstruction =
    'Return one JSON object matching this exact JSON Schema. No Markdown fences or explanatory text.\n' + JSON.stringify(request.schema.schema);
  const messages = jsonOnly
    ? [
        { role: 'system' as const, content: [...request.messages.filter((m) => m.role === 'system').map((m) => m.content), schemaInstruction].join('\n') },
        ...request.messages.filter((m) => m.role !== 'system'),
      ]
    : request.messages;
  let body: unknown;
  switch (protocol) {
    case 'OPENAI_COMPATIBLE':
      body = {
        model: request.model,
        messages,
        temperature: 0,
        stream: false,
        max_tokens: request.outputTokens,
        response_format: jsonOnly ? { type: 'json_object' } : { type: 'json_schema', json_schema: { ...request.schema, strict: true } },
      };
      break;
    case 'OPENAI_RESPONSES':
      body = {
        model: request.model,
        input: messages,
        stream: false,
        store: false,
        background: false,
        max_output_tokens: request.outputTokens,
        text: { format: jsonOnly ? { type: 'json_object' } : { type: 'json_schema', ...request.schema, strict: true } },
      };
      break;
    case 'ANTHROPIC_MESSAGES':
      body = {
        model: request.model,
        system: messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n'),
        messages: messages.filter((m) => m.role !== 'system'),
        stream: false,
        max_tokens: request.outputTokens,
        ...(jsonOnly ? {} : { output_config: { format: { type: 'json_schema', schema: request.schema.schema } } }),
      };
      break;
    default:
      throw new CognitionModelPermanentFailure('MODEL_ENDPOINT_INVALID', 'unknown model protocol');
  }
  const envelope = await postRemoteModelJson(
    { ...config, authentication: protocol === 'ANTHROPIC_MESSAGES' ? 'anthropic' : 'bearer' },
    body,
    options,
    inputBudgetTokens,
    request.outputTokens,
  );
  let model: string;
  let content: string;
  let fingerprint: string | null = null;
  let responseCount = 1;
  switch (protocol) {
    case 'OPENAI_COMPATIBLE': {
      const parsed = ChatEnvelopeSchema.safeParse(envelope);
      if (!parsed.success) return invalid();
      model = parsed.data.model;
      responseCount = parsed.data.choices.length;
      content = parsed.data.choices[0]!.message.content;
      // Compatible providers may explicitly report no optional fingerprint.
      // Required model identity is still checked independently below.
      fingerprint = parsed.data.system_fingerprint || null;
      break;
    }
    case 'OPENAI_RESPONSES': {
      const parsed = ResponsesEnvelopeSchema.safeParse(envelope);
      if (!parsed.success) return invalid();
      const output = parsed.data.output.filter((item) => item.type === 'message');
      if (output.length !== 1) return invalid();
      model = parsed.data.model;
      content = output[0]!.content.map((item) => item.text).join('');
      break;
    }
    case 'ANTHROPIC_MESSAGES': {
      const parsed = MessagesEnvelopeSchema.safeParse(envelope);
      if (!parsed.success) return invalid();
      model = parsed.data.model;
      content = parsed.data.content
        .filter((item) => item.type === 'text')
        .map((item) => item.text)
        .join('');
      break;
    }
  }
  if (model !== request.model) throw new CognitionModelPermanentFailure('MODEL_IDENTITY_DRIFT', 'the endpoint answered for a different model identity');
  if (!content || !ContentSchema.safeParse(content).success) return invalid();
  return { model, content, fingerprint, responseCount };
}
