import { z } from 'zod';
import {
  PROBLEM_ANALYSIS_PROMPT,
  PROBLEM_ANALYSIS_PROMPT_VERSION,
  type ProblemAnalysisModelPort,
  type ProblemAnalysisRequest,
  ProblemAnalysisResultSchema,
} from '../../modules/action/problem-analysis-model.js';
import {
  TASK_INFERENCE_PROMPT,
  TASK_INFERENCE_VERSION,
  type TaskInferenceRequest,
  taskInferenceRequest,
  validateTaskInferenceResult,
} from '../../modules/action/task-inference.js';
import type { CognitionModelCallOptions } from '../../modules/cognition/cognition-model-port.js';
import { CognitionModelPermanentFailure } from '../../modules/cognition/cognition-model-port.js';
import type { EvidenceAnswerJsonAdapterConfig } from './evidence-answer-json-adapter.js';
import { postLlmJson } from './llm-json-client.js';
import { assertRemoteModelTransportConfig } from './remote-model-transport.js';

const WireSchema = z.object({ result: ProblemAnalysisResultSchema }).strict();
const JSON_SCHEMA = z.toJSONSchema(WireSchema);
export class ProblemAnalysisJsonAdapter implements ProblemAnalysisModelPort {
  constructor(private readonly config: EvidenceAnswerJsonAdapterConfig) {
    assertRemoteModelTransportConfig(config);
  }

  async inferTask(request: TaskInferenceRequest, options: CognitionModelCallOptions): Promise<unknown> {
    if (request.version !== TASK_INFERENCE_VERSION) throw new Error('ACTION_INFERENCE_VERSION_INVALID');
    taskInferenceRequest(request.instruction, request.inputJson, request.outputSchema);
    const envelope = await postLlmJson(
      this.config,
      {
        model: this.config.modelId,
        messages: [
          { role: 'system', content: TASK_INFERENCE_PROMPT },
          { role: 'user', content: JSON.stringify(request) },
        ],
        outputTokens: this.config.outputBudgetTokens,
        schema: {
          name: 'sapilume_task_inference',
          schema: { type: 'object', properties: { result: request.outputSchema }, required: ['result'], additionalProperties: false },
        },
      },
      options,
      this.config.inputBudgetTokens,
    );
    if (envelope.responseCount !== 1 || Buffer.byteLength(envelope.content) > 1024 * 1024) throw new Error('ACTION_INFERENCE_OUTPUT_INVALID');
    const parsed: unknown = JSON.parse(envelope.content);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, 'result'))
      throw new Error('ACTION_INFERENCE_OUTPUT_INVALID');
    const result = (parsed as { result: unknown }).result;
    validateTaskInferenceResult(result, request.outputSchema);
    return result;
  }

  async analyze(request: ProblemAnalysisRequest, options: CognitionModelCallOptions) {
    if (
      request.promptVersion !== PROBLEM_ANALYSIS_PROMPT_VERSION ||
      request.evidence.length < 1 ||
      request.evidence.length > 22 ||
      Buffer.byteLength(JSON.stringify(request), 'utf8') > 1024 * 1024
    ) {
      throw new CognitionModelPermanentFailure('MODEL_INPUT_TOO_LARGE', 'problem analysis input is invalid or exceeds its bound');
    }
    const aliases = new Set(request.evidence.map(({ alias }) => alias));
    if (aliases.size !== request.evidence.length || [...aliases].some((alias) => !/^e[0-9]{1,2}$/u.test(alias))) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'problem evidence aliases are invalid');
    }
    const envelope = await postLlmJson(
      this.config,
      {
        model: this.config.modelId,
        messages: [
          { role: 'system', content: PROBLEM_ANALYSIS_PROMPT },
          { role: 'user', content: JSON.stringify(request) },
        ],
        outputTokens: this.config.outputBudgetTokens,
        schema: { name: 'sapilume_problem_analysis', schema: JSON_SCHEMA },
      },
      options,
      this.config.inputBudgetTokens,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(envelope.content);
    } catch {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'problem analysis output is not JSON');
    }
    const result = WireSchema.safeParse(parsed);
    if (!result.success || envelope.responseCount !== 1 || Buffer.byteLength(envelope.content, 'utf8') > 16384) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'problem analysis output does not match the bounded schema');
    }
    if (
      result.data.result.claims.some(
        ({ evidenceAliases }) => new Set(evidenceAliases).size !== evidenceAliases.length || evidenceAliases.some((alias) => !aliases.has(alias)),
      ) ||
      result.data.result.counterEvidence.some(
        (item) => !aliases.has(item.evidenceAlias) || item.affectsClaimIndexes.some((index) => index >= result.data.result.claims.length),
      )
    ) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'problem analysis cited unavailable evidence');
    }
    if (!request.observationAllowed && result.data.result.kind === 'NEEDS_OBSERVATION') {
      const { question, ...analysis } = result.data.result;
      const unknowns =
        analysis.unknowns.length < 12 ? [...analysis.unknowns, question] : [...analysis.unknowns.slice(0, 11), `${analysis.unknowns[11]}\n${question}`];
      const bounded = ProblemAnalysisResultSchema.safeParse({ ...analysis, kind: 'READY_RESULT', unknowns });
      if (!bounded.success) throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'remaining uncertainty exceeds the bounded result');
      return bounded.data;
    }
    return result.data.result;
  }
}
