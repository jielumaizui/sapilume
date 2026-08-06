import { z } from 'zod';
import { classifyModelEndpoint } from '../../modules/user-control/user-control-contract.js';
import {
  COGNITION_MODEL_MAX_STRUCTURED_REPAIRS,
  COGNITION_MODEL_TOTAL_ATTEMPT_BUDGET,
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  type CognitionInterpretationBatch,
  type CognitionModelCallOptions,
  type CognitionModelPort,
  type CognitionModelRequest,
} from '../../modules/cognition/cognition-model-port.js';
import {
  COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA,
  CognitionInterpretationBatchSchema,
} from './model-output-schema.js';

/**
 * The bounded OpenAI-compatible CognitionModel adapter (implementation plan
 * §9.3). One `interpret` is one logical call: every outbound request —
 * initial, bounded transient retry or the single structured repair — shares
 * the fixed total budget of 3. There is no fallback to another provider, no
 * redirect following, no streaming and no telemetry of prompt or model
 * bodies; failures are classified transient (the operation owner retries)
 * or permanent (definite).
 */

export interface OpenAiCompatibleAdapterConfig {
  /** The profile's complete /v1/chat/completions URL. */
  readonly endpointUrl: string;
  readonly modelId: string;
  /** Resolved by the caller from the SecureCredentialStore; never logged. */
  readonly credentialSecret: string | null;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
}

interface ChatMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

/** The wire envelope: only `choices[0].message.content` is ever read. */
const ChatCompletionEnvelopeSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string(),
        }),
      }),
    )
    .min(1),
});

type OutputValidation =
  | { readonly ok: true; readonly batch: CognitionInterpretationBatch }
  | { readonly ok: false; readonly issues: readonly string[] };

const DEADLINE_ABORT_REASON = 'sapilume-model-deadline';

export class OpenAiCompatibleCognitionModelAdapter implements CognitionModelPort {
  constructor(private readonly adapterConfig: OpenAiCompatibleAdapterConfig) {
    if (classifyModelEndpoint(adapterConfig.endpointUrl) === null) {
      throw new CognitionModelPermanentFailure(
        'MODEL_ENDPOINT_INVALID',
        'endpoint must be a complete http(s) /v1/chat/completions URL without query, fragment or userinfo; REMOTE requires HTTPS',
      );
    }
    if (
      adapterConfig.modelId.trim().length === 0 ||
      !Number.isInteger(adapterConfig.inputBudgetTokens) ||
      adapterConfig.inputBudgetTokens < 1 ||
      !Number.isInteger(adapterConfig.outputBudgetTokens) ||
      adapterConfig.outputBudgetTokens < 1
    ) {
      throw new CognitionModelPermanentFailure(
        'MODEL_ENDPOINT_INVALID',
        'model id and budgets are outside their bounds',
      );
    }
  }

  async interpret(
    request: CognitionModelRequest,
    options: CognitionModelCallOptions,
  ): Promise<CognitionInterpretationBatch> {
    let budget = COGNITION_MODEL_TOTAL_ATTEMPT_BUDGET;
    let repairsLeft = COGNITION_MODEL_MAX_STRUCTURED_REPAIRS;
    let messages = this.buildMessages(request);
    while (budget > 0) {
      budget -= 1;
      let content: string;
      try {
        content = await this.postOnce(messages, options);
      } catch (error) {
        if (error instanceof CognitionModelTransientFailure && budget > 0) {
          continue;
        }
        throw error;
      }
      const validation = this.validateOutput(content, request);
      if (validation.ok) {
        return validation.batch;
      }
      if (repairsLeft > 0 && budget > 0) {
        repairsLeft -= 1;
        messages = [...messages, this.buildRepairMessage(validation.issues)];
        continue;
      }
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        `the model returned unusable structured output (${validation.issues[0] ?? 'invalid'})`,
      );
    }
    // Unreachable: the loop either returns or throws, but keep the bound explicit.
    throw new CognitionModelTransientFailure('MODEL_HTTP_TRANSIENT', 'attempt budget exhausted');
  }

  private buildMessages(request: CognitionModelRequest): ChatMessage[] {
    const system: ChatMessage = {
      role: 'system',
      content: [
        'You are the Sapilume cognition interpretation model.',
        `Input budget: ${this.adapterConfig.inputBudgetTokens} tokens. Output budget: ${this.adapterConfig.outputBudgetTokens} tokens.`,
        'Return ONLY a JSON document matching the provided JSON Schema.',
        'Reference only the span and revision IDs explicitly listed in the request; never invent IDs.',
      ].join(' '),
    };
    const user: ChatMessage = {
      role: 'user',
      content: JSON.stringify({
        requestId: request.requestId,
        triggerKind: request.triggerKind,
        allowedTypes: request.allowedTypes,
        spans: request.spans.map((span) => ({
          spanId: span.spanId,
          sourceRevisionId: span.sourceRevisionId,
          role: span.role,
          text: span.bodyText,
        })),
        candidateRevisions: request.candidateRevisions,
      }),
    };
    return [system, user];
  }

  /** The repair turn carries validator issue codes only — never model or prompt bodies. */
  private buildRepairMessage(issues: readonly string[]): ChatMessage {
    return {
      role: 'user',
      content: JSON.stringify({
        repair: true,
        validationIssues: issues,
        instruction:
          'The previous output failed validation. Return ONLY a corrected JSON document matching the same JSON Schema and referencing only listed IDs.',
      }),
    };
  }

  private validateOutput(content: string, request: CognitionModelRequest): OutputValidation {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch {
      return { ok: false, issues: ['content-not-json'] };
    }
    const parsed = CognitionInterpretationBatchSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return {
        ok: false,
        issues: parsed.error.issues
          .slice(0, 4)
          .map((issue) => `schema:${issue.path.join('.')}:${issue.code}`),
      };
    }
    const spanWindow = new Set(request.spans.map((span) => span.spanId));
    const revisionWindow = new Set([
      ...request.spans.map((span) => span.sourceRevisionId),
      ...request.candidateRevisions.map((candidate) => candidate.revisionId),
    ]);
    const typeWindow = new Set(request.allowedTypes);
    for (const interpretation of parsed.data.interpretations) {
      if (!typeWindow.has(interpretation.type)) {
        return { ok: false, issues: ['type-not-allowed'] };
      }
      if (interpretation.targetSpanIds.some((spanId) => !spanWindow.has(spanId))) {
        return { ok: false, issues: ['span-reference-out-of-window'] };
      }
      if (interpretation.sourceRevisionIds.some((revisionId) => !revisionWindow.has(revisionId))) {
        return { ok: false, issues: ['revision-reference-out-of-window'] };
      }
    }
    return { ok: true, batch: parsed.data };
  }

  /** One outbound POST. Throws classified failures; never follows redirects. */
  private async postOnce(
    messages: readonly ChatMessage[],
    options: CognitionModelCallOptions,
  ): Promise<string> {
    if (options.signal.aborted) {
      throw new CognitionModelCallAborted();
    }
    const remainingMs = options.deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new CognitionModelTransientFailure(
        'MODEL_REQUEST_TIMEOUT',
        'the model call deadline has passed',
      );
    }
    const controller = new AbortController();
    const onCallerAbort = (): void => controller.abort();
    options.signal.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => controller.abort(DEADLINE_ABORT_REASON), remainingMs);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.adapterConfig.credentialSecret !== null) {
      headers['authorization'] = `Bearer ${this.adapterConfig.credentialSecret}`;
    }
    try {
      const response = await fetch(this.adapterConfig.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.adapterConfig.modelId,
          messages,
          temperature: 0,
          stream: false,
          max_tokens: this.adapterConfig.outputBudgetTokens,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'sapilume_cognition_interpretation_batch',
              strict: true,
              schema: COGNITION_INTERPRETATION_BATCH_JSON_SCHEMA,
            },
          },
        }),
        signal: controller.signal,
        redirect: 'manual',
      });
      if (response.status >= 300 && response.status < 400) {
        throw new CognitionModelPermanentFailure(
          'MODEL_ENDPOINT_REDIRECT',
          `the endpoint answered with redirect status ${response.status}; redirects are never followed`,
          response.status,
        );
      }
      if (response.status === 429 || response.status === 408 || response.status >= 500) {
        throw new CognitionModelTransientFailure(
          'MODEL_HTTP_TRANSIENT',
          `the endpoint answered with transient status ${response.status}`,
          response.status,
        );
      }
      if (response.status >= 400) {
        throw new CognitionModelPermanentFailure(
          'MODEL_HTTP_PERMANENT',
          `the endpoint answered with status ${response.status}`,
          response.status,
        );
      }
      const bodyText = await response.text();
      let envelope: unknown;
      try {
        envelope = JSON.parse(bodyText);
      } catch {
        throw new CognitionModelPermanentFailure(
          'MODEL_OUTPUT_INVALID',
          'the endpoint response was not a JSON chat completion envelope',
        );
      }
      const parsedEnvelope = ChatCompletionEnvelopeSchema.safeParse(envelope);
      if (!parsedEnvelope.success) {
        throw new CognitionModelPermanentFailure(
          'MODEL_OUTPUT_INVALID',
          'the endpoint response did not carry choices[0].message.content',
        );
      }
      return parsedEnvelope.data.choices[0]?.message.content ?? '';
    } catch (error) {
      if (
        error instanceof CognitionModelTransientFailure ||
        error instanceof CognitionModelPermanentFailure ||
        error instanceof CognitionModelCallAborted
      ) {
        throw error;
      }
      if (options.signal.aborted) {
        throw new CognitionModelCallAborted();
      }
      if (controller.signal.aborted && controller.signal.reason === DEADLINE_ABORT_REASON) {
        throw new CognitionModelTransientFailure(
          'MODEL_REQUEST_TIMEOUT',
          'the model call exceeded its deadline',
        );
      }
      throw new CognitionModelTransientFailure(
        'MODEL_NETWORK_TRANSIENT',
        'the endpoint connection was interrupted',
      );
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onCallerAbort);
    }
  }
}
