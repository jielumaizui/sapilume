import { freezeModelDestination, modelDestinationMatches, type ModelDestinationPolicy } from '../../modules/user-control/user-control-contract.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  type CognitionModelCallOptions,
} from '../../modules/cognition/cognition-model-port.js';
import { estimateModelInputTokens } from '../../support/model-token-estimate.js';

/** The outbound seam; production uses global fetch, tests inject a bounded fake. */
export type ModelTransport = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: 'manual';
  },
) => Promise<Response>;

export interface RemoteModelTransportConfig {
  readonly endpointUrl: string;
  readonly destination: ModelDestinationPolicy;
  readonly credentialSecret: string | null;
  readonly transport?: ModelTransport | undefined;
  readonly authentication?: 'bearer' | 'anthropic' | undefined;
}

export const REMOTE_MODEL_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEADLINE_ABORT_REASON = 'sapilume-model-deadline';
const RESPONSE_TOO_LARGE_ABORT_REASON = 'sapilume-model-response-too-large';

export function assertRemoteModelTransportConfig(config: RemoteModelTransportConfig): void {
  if (freezeModelDestination(config.endpointUrl) === null) {
    throw new CognitionModelPermanentFailure('MODEL_ENDPOINT_INVALID', 'endpoint must be a complete HTTPS URL without query, fragment or userinfo');
  }
  if (!modelDestinationMatches(config.endpointUrl, config.destination)) {
    throw new CognitionModelPermanentFailure(
      'MODEL_DESTINATION_DRIFT',
      'the endpoint no longer matches the frozen destination policy; refusing before any body is sent',
    );
  }
}

function responseTooLarge(): CognitionModelPermanentFailure {
  return new CognitionModelPermanentFailure('MODEL_RESPONSE_TOO_LARGE', 'the endpoint response exceeded the transport resource limit');
}

function discardResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

async function readBoundedResponseText(response: Response, controller: AbortController): Promise<string> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    const parsedLength = /^\d+$/.test(declaredLength) ? Number(declaredLength) : Number.NaN;
    if (!Number.isSafeInteger(parsedLength) || parsedLength < 0 || parsedLength > REMOTE_MODEL_MAX_RESPONSE_BYTES) {
      controller.abort(RESPONSE_TOO_LARGE_ABORT_REASON);
      throw responseTooLarge();
    }
  }

  if (response.body === null) return '';
  const reader = response.body.getReader();
  let bytes = Buffer.allocUnsafe(8 * 1024);
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const nextLength = byteLength + value.byteLength;
      if (nextLength > REMOTE_MODEL_MAX_RESPONSE_BYTES) {
        controller.abort(RESPONSE_TOO_LARGE_ABORT_REASON);
        await reader.cancel(RESPONSE_TOO_LARGE_ABORT_REASON).catch(() => undefined);
        throw responseTooLarge();
      }
      if (nextLength > bytes.byteLength) {
        const expanded = Buffer.allocUnsafe(Math.min(REMOTE_MODEL_MAX_RESPONSE_BYTES, Math.max(nextLength, bytes.byteLength * 2)));
        bytes.copy(expanded, 0, 0, byteLength);
        bytes = expanded;
      }
      bytes.set(value, byteLength);
      byteLength = nextLength;
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, byteLength));
  } catch {
    throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'the endpoint response was not valid UTF-8');
  }
}

/**
 * The one remote JSON transport owner for all model roles. It enforces
 * destination equality immediately before send, manual redirects, bounded
 * decoded bytes, deadline/cancel propagation, status classification and a
 * JSON envelope. Role adapters own only their request and response schemas.
 */
export async function postRemoteModelJson(
  config: RemoteModelTransportConfig,
  body: unknown,
  options: CognitionModelCallOptions,
  inputBudgetTokens: number | null,
  maxOutputTokens = 0,
): Promise<unknown> {
  assertRemoteModelTransportConfig(config);
  if (options.signal.aborted) throw new CognitionModelCallAborted();
  const remainingMs = options.deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new CognitionModelTransientFailure('MODEL_REQUEST_TIMEOUT', 'the model call deadline has passed');
  }
  const serializedBody = JSON.stringify(body);
  if (inputBudgetTokens !== null && estimateModelInputTokens(Buffer.byteLength(serializedBody, 'utf8')) > inputBudgetTokens) {
    throw new CognitionModelPermanentFailure('MODEL_INPUT_TOO_LARGE', 'the serialized model request exceeded the configured input budget');
  }

  const controller = new AbortController();
  const onCallerAbort = (): void => controller.abort();
  options.signal.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => controller.abort(DEADLINE_ABORT_REASON), remainingMs);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.authentication === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (config.credentialSecret !== null) headers['x-api-key'] = config.credentialSecret;
  } else if (config.credentialSecret !== null) headers['authorization'] = `Bearer ${config.credentialSecret}`;
  const transport = config.transport ?? ((url, init) => fetch(url, init));
  let state: 'COMPLETED' | 'FAILED' = 'FAILED';
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let errorCode: string | null = null;
  let responseModelId: string | null = null;
  let started = false;
  let startedAtMs = 0;

  try {
    await options.attempt?.beforeSend({ estimatedInputTokens: estimateModelInputTokens(Buffer.byteLength(serializedBody, 'utf8')), maxOutputTokens });
    started = true;
    startedAtMs = performance.now();
    const response = await transport(config.endpointUrl, {
      method: 'POST',
      headers,
      body: serializedBody,
      signal: controller.signal,
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      discardResponseBody(response);
      throw new CognitionModelPermanentFailure(
        'MODEL_ENDPOINT_REDIRECT',
        `the endpoint answered with redirect status ${response.status}; redirects are never followed`,
        response.status,
      );
    }
    if (response.status === 429 || response.status === 408 || response.status >= 500) {
      discardResponseBody(response);
      throw new CognitionModelTransientFailure('MODEL_HTTP_TRANSIENT', `the endpoint answered with transient status ${response.status}`, response.status);
    }
    if (response.status >= 400) {
      discardResponseBody(response);
      throw new CognitionModelPermanentFailure('MODEL_HTTP_PERMANENT', `the endpoint answered with status ${response.status}`, response.status);
    }
    const bodyText = await readBoundedResponseText(response, controller);
    if (controller.signal.aborted) throw new Error('model response arrived after cancellation or deadline');
    try {
      const envelope = JSON.parse(bodyText) as unknown;
      const usage = readModelUsage(envelope, config.authentication === 'anthropic');
      inputTokens = usage.inputTokens;
      outputTokens = usage.outputTokens;
      const modelId = envelope !== null && typeof envelope === 'object' && 'model' in envelope ? envelope.model : null;
      responseModelId = typeof modelId === 'string' && modelId.length > 0 && modelId.length <= 512 ? modelId : null;
      state = 'COMPLETED';
      return envelope;
    } catch {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'the endpoint response was not a JSON envelope');
    }
  } catch (error) {
    if (!started) throw error;
    if (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelCallAborted) {
      errorCode = error.code;
      throw error;
    }
    if (options.signal.aborted) {
      errorCode = 'MODEL_CALL_ABORTED';
      throw new CognitionModelCallAborted();
    }
    if (controller.signal.aborted && controller.signal.reason === DEADLINE_ABORT_REASON) {
      errorCode = 'MODEL_REQUEST_TIMEOUT';
      throw new CognitionModelTransientFailure('MODEL_REQUEST_TIMEOUT', 'the model call exceeded its deadline');
    }
    errorCode = 'MODEL_NETWORK_TRANSIENT';
    throw new CognitionModelTransientFailure('MODEL_NETWORK_TRANSIENT', 'the endpoint connection was interrupted');
  } finally {
    if (started)
      options.attempt?.settle({ state, inputTokens, outputTokens, latencyMs: Math.max(0, performance.now() - startedAtMs), errorCode, responseModelId });
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onCallerAbort);
  }
}

function readModelUsage(envelope: unknown, anthropic: boolean): { readonly inputTokens: number | null; readonly outputTokens: number | null } {
  const usage = envelope !== null && typeof envelope === 'object' && 'usage' in envelope ? envelope.usage : null;
  if (usage === null || typeof usage !== 'object') return { inputTokens: null, outputTokens: null };
  let input = 'prompt_tokens' in usage ? usage.prompt_tokens : 'input_tokens' in usage ? usage.input_tokens : null;
  if (anthropic && Number.isSafeInteger(input) && (input as number) >= 0) {
    const cached = 'cache_read_input_tokens' in usage ? usage.cache_read_input_tokens : 0;
    const created = 'cache_creation_input_tokens' in usage ? usage.cache_creation_input_tokens : 0;
    input =
      Number.isSafeInteger(cached) && (cached as number) >= 0 && Number.isSafeInteger(created) && (created as number) >= 0
        ? (input as number) + (cached as number) + (created as number)
        : null;
  }
  const output = 'completion_tokens' in usage ? usage.completion_tokens : 'output_tokens' in usage ? usage.output_tokens : null;
  return {
    inputTokens: Number.isSafeInteger(input) && (input as number) >= 0 ? (input as number) : null,
    outputTokens: Number.isSafeInteger(output) && (output as number) >= 0 ? (output as number) : null,
  };
}
