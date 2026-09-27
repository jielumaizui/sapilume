import { z } from 'zod';
import { type CognitionModelCallOptions, CognitionModelPermanentFailure } from '../../modules/cognition/cognition-model-port.js';
import { EVIDENCE_ANSWER_MAX_SPANS, EvidenceAnswerRetrievalModeSchema } from '../../modules/context/evidence-answer-contract.js';
import {
  EvidenceAnswerModelOutputSchema,
  type EvidenceAnswerModelPort,
  type EvidenceAnswerModelRequest,
  type EvidenceAnswerModelResult,
} from '../../modules/context/evidence-answer-model-port.js';
import { OPAQUE_MODEL_REQUEST_ALIAS_PATTERN } from '../../modules/context/opaque-model-request-alias.js';
import type { ModelDestinationPolicy } from '../../modules/user-control/user-control-contract.js';
import { assertRemoteModelTransportConfig, type ModelTransport } from './remote-model-transport.js';

import { postLlmJson, type LlmConnectionOptions } from './llm-json-client.js';

const QUESTION_MAX_UTF8_BYTES = 16 * 1024;
const QUOTE_MAX_UTF8_BYTES = 64 * 1024;

// OpenAI Structured Outputs requires an object at the schema root. Keep the
// domain discriminated union canonical and project it through one strict wire
// property only at this provider boundary.
const EvidenceAnswerWireOutputSchema = z
  .object({
    result: EvidenceAnswerModelOutputSchema,
  })
  .strict();
const EVIDENCE_ANSWER_WIRE_JSON_SCHEMA = z.toJSONSchema(EvidenceAnswerWireOutputSchema);

export interface EvidenceAnswerJsonAdapterConfig extends LlmConnectionOptions {
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly credentialSecret: string | null;
  readonly destination: ModelDestinationPolicy;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
  readonly transport?: ModelTransport | undefined;
}

function invalid(message: string): CognitionModelPermanentFailure {
  return new CognitionModelPermanentFailure('MODEL_ENDPOINT_INVALID', message);
}

/** One bounded Evidence Answer adapter. Canonical IDs never cross this seam. */
export class EvidenceAnswerJsonAdapter implements EvidenceAnswerModelPort {
  constructor(private readonly config: EvidenceAnswerJsonAdapterConfig) {
    assertRemoteModelTransportConfig(config);
    if (
      config.modelId.trim().length === 0 ||
      !Number.isSafeInteger(config.inputBudgetTokens) ||
      config.inputBudgetTokens < 1 ||
      !Number.isSafeInteger(config.outputBudgetTokens) ||
      config.outputBudgetTokens < 1
    )
      throw invalid('evidence answer model identity or budget is invalid');
  }

  async answer(request: EvidenceAnswerModelRequest, options: CognitionModelCallOptions): Promise<EvidenceAnswerModelResult> {
    this.validateRequest(request);
    const envelope = await postLlmJson(
      this.config,
      {
        model: this.config.modelId,
        messages: [
          {
            role: 'system',
            content: [
              'You are the Sapilume evidence answer model.',
              'Use only the supplied evidence aliases and quotes.',
              'Return a JSON answer matching the schema. Every material claim needs one or more supplied aliases.',
              'If the evidence is insufficient, return the structured abstain result.',
              'Never invent identifiers, external facts, sources, or chain of thought.',
            ].join(' '),
          },
          { role: 'user', content: JSON.stringify(request) },
        ],
        outputTokens: this.config.outputBudgetTokens,
        schema: {
          name: 'sapilume_evidence_answer',
          schema: EVIDENCE_ANSWER_WIRE_JSON_SCHEMA,
        },
      },
      options,
      this.config.inputBudgetTokens,
    );
    if (envelope.responseCount !== 1) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'evidence answer requires exactly one response');
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(envelope.content) as unknown;
    } catch {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'evidence answer content was not JSON');
    }
    const wireOutput = EvidenceAnswerWireOutputSchema.safeParse(decoded);
    if (!wireOutput.success) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'invalid evidence answer output');
    }
    const output = wireOutput.data.result;
    this.validateCitations(output, request);
    return {
      output,
      providerModel: envelope.model,
      providerFingerprint: envelope.fingerprint,
    };
  }

  private validateRequest(request: EvidenceAnswerModelRequest): void {
    if (
      Buffer.byteLength(request.question, 'utf8') < 1 ||
      Buffer.byteLength(request.question, 'utf8') > QUESTION_MAX_UTF8_BYTES ||
      !EvidenceAnswerRetrievalModeSchema.safeParse(request.retrievalMode).success ||
      request.evidence.length < 1 ||
      request.evidence.length > EVIDENCE_ANSWER_MAX_SPANS
    )
      throw invalid('evidence answer request is outside its bounds');
    const aliases = new Set<string>();
    for (const evidence of request.evidence) {
      if (
        !OPAQUE_MODEL_REQUEST_ALIAS_PATTERN.test(evidence.alias) ||
        aliases.has(evidence.alias) ||
        Buffer.byteLength(evidence.quote, 'utf8') < 1 ||
        Buffer.byteLength(evidence.quote, 'utf8') > QUOTE_MAX_UTF8_BYTES
      )
        throw invalid('evidence answer alias or quote is invalid');
      aliases.add(evidence.alias);
    }
  }

  private validateCitations(output: z.infer<typeof EvidenceAnswerModelOutputSchema>, request: EvidenceAnswerModelRequest): void {
    if (output.kind === 'ABSTAIN') return;
    const aliases = new Set(request.evidence.map(({ alias }) => alias));
    for (const claim of output.claims) {
      if (new Set(claim.citations).size !== claim.citations.length || claim.citations.some((citation) => !aliases.has(citation))) {
        throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'an evidence answer claim cited an unavailable or duplicate alias');
      }
    }
  }
}
