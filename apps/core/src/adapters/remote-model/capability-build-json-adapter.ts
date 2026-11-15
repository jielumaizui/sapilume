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
import {
  LEARNING_METHOD_BUILD_PROMPT,
  type LearningMethodBuildRequest,
  LearningMethodBuildRequestSchema,
  LearningMethodBuildWireSchema,
  parseLearningMethodBuildResult,
} from '../../modules/evolution/learning-method-model.js';
import type { EvidenceAnswerJsonAdapterConfig } from './evidence-answer-json-adapter.js';
import { postLlmJson } from './llm-json-client.js';
import { assertRemoteModelTransportConfig } from './remote-model-transport.js';

const Envelope = z.object({ result: CapabilityBuildWireSchema }).strict();
const OUTPUT_SCHEMA = z.toJSONSchema(Envelope, { unrepresentable: 'any' });
const LearningEnvelope = z.object({ result: LearningMethodBuildWireSchema }).strict();
const LEARNING_OUTPUT_SCHEMA = z.toJSONSchema(LearningEnvelope, { unrepresentable: 'any' });

export class CapabilityBuildJsonAdapter implements CapabilityBuildModelPort {
  constructor(private readonly config: EvidenceAnswerJsonAdapterConfig) {
    assertRemoteModelTransportConfig(config);
  }

  async build(request: CapabilityBuildRequest, options: CognitionModelCallOptions) {
    if (request.promptVersion !== CAPABILITY_BUILD_PROMPT_VERSION)
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'capability builder version invalid');
    buildCapabilityBuildRequest(request);
    const response = await this.requestOutput(request, CAPABILITY_BUILD_PROMPT, 'sapilume_capability_build', OUTPUT_SCHEMA, options);
    try {
      const envelope = Envelope.parse(JSON.parse(response.content) as unknown);
      const result = parseCapabilityBuildResult(envelope.result);
      if (
        result.kind === 'BUILT' &&
        [result.specification.applicability.guard, ...result.specification.programs].some(({ sourceUtf8 }) =>
          request.evidence.some(({ quote }) => quote.length >= 64 && sourceUtf8.includes(quote)),
        )
      )
        throw new Error('CAPABILITY_PROGRAM_EMBEDS_TRAINING_TEXT');
      if (result.kind === 'REQUIRES_PRODUCT_CHANGE' && result.proposal.evidenceAliases.some((alias) => !request.evidence.some((item) => item.alias === alias)))
        throw new Error('CAPABILITY_PRODUCT_CHANGE_EVIDENCE_INVALID');
      return result;
    } catch {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'capability build output does not match its schema or lineage contract');
    }
  }

  async buildLearningMethod(request: LearningMethodBuildRequest, options: CognitionModelCallOptions) {
    LearningMethodBuildRequestSchema.parse(request);
    const response = await this.requestOutput(request, LEARNING_METHOD_BUILD_PROMPT, 'sapilume_learning_method_build', LEARNING_OUTPUT_SCHEMA, options);
    try {
      const result = parseLearningMethodBuildResult(LearningEnvelope.parse(JSON.parse(response.content)).result);
      if (
        result.kind === 'BUILT' &&
        request.question.length >= 64 &&
        [result.specification.applicability.guard, ...result.specification.programs].some((program) => program.sourceUtf8.includes(request.question))
      )
        throw new Error('CAPABILITY_PROGRAM_EMBEDS_TRAINING_TEXT');
      return result;
    } catch {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'learning method output violates the executable producer contract');
    }
  }

  private async requestOutput(
    request: CapabilityBuildRequest | LearningMethodBuildRequest,
    prompt: string,
    name: string,
    schema: Readonly<Record<string, unknown>>,
    options: CognitionModelCallOptions,
  ) {
    const response = await postLlmJson(
      this.config,
      {
        model: this.config.modelId,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: JSON.stringify(request) },
        ],
        outputTokens: this.config.outputBudgetTokens,
        schema: { name, schema },
      },
      options,
      this.config.inputBudgetTokens,
    );
    if (response.responseCount !== 1 || Buffer.byteLength(response.content) > 303_104)
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'capability build output exceeds its bound');
    return response;
  }
}
