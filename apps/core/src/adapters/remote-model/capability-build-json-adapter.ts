import { z } from 'zod';
import { type CognitionModelCallOptions, CognitionModelPermanentFailure } from '../../modules/cognition/cognition-model-port.js';
import {
  buildCapabilityBuildRequest,
  CAPABILITY_BUILD_PROMPT,
  CAPABILITY_BUILD_PROMPT_VERSION,
  type CapabilityBuildModelPort,
  type CapabilityBuildRequest,
  CapabilityBuildWireSchema,
  parseCapabilityBuildResult,
} from '../../modules/evolution/capability-build-model.js';
import type { EvidenceAnswerJsonAdapterConfig } from './evidence-answer-json-adapter.js';
import { postLlmJson } from './llm-json-client.js';
import { assertRemoteModelTransportConfig } from './remote-model-transport.js';

const Envelope = z.object({ result: CapabilityBuildWireSchema }).strict();
const OUTPUT_SCHEMA = z.toJSONSchema(Envelope, { unrepresentable: 'any' });

export class CapabilityBuildJsonAdapter implements CapabilityBuildModelPort {
  constructor(private readonly config: EvidenceAnswerJsonAdapterConfig) {
    assertRemoteModelTransportConfig(config);
  }

  async build(request: CapabilityBuildRequest, options: CognitionModelCallOptions) {
    if (request.promptVersion !== CAPABILITY_BUILD_PROMPT_VERSION)
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'capability builder version invalid');
    buildCapabilityBuildRequest(request);
    const response = await postLlmJson(
      this.config,
      {
        model: this.config.modelId,
        messages: [
          { role: 'system', content: CAPABILITY_BUILD_PROMPT },
          { role: 'user', content: JSON.stringify(request) },
        ],
        outputTokens: this.config.outputBudgetTokens,
        schema: { name: 'sapilume_capability_build', schema: OUTPUT_SCHEMA },
      },
      options,
      this.config.inputBudgetTokens,
    );
    if (response.responseCount !== 1 || Buffer.byteLength(response.content) > 270_336)
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'capability build output exceeds its bound');
    try {
      const envelope = Envelope.parse(JSON.parse(response.content) as unknown);
      const result = parseCapabilityBuildResult(envelope.result);
      if (
        result.kind === 'BUILT' &&
        result.specification.programs.some(({ sourceUtf8 }) => request.evidence.some(({ quote }) => quote.length >= 64 && sourceUtf8.includes(quote)))
      ) {
        throw new Error('CAPABILITY_PROGRAM_EMBEDS_TRAINING_TEXT');
      }
      if (result.kind === 'REQUIRES_PRODUCT_CHANGE' && result.proposal.evidenceAliases.some((alias) => !request.evidence.some((item) => item.alias === alias)))
        throw new Error('CAPABILITY_PRODUCT_CHANGE_EVIDENCE_INVALID');
      return result;
    } catch {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'capability build output does not match its schema or lineage contract');
    }
  }
}
