import { z } from 'zod';
import { CognitionModelPermanentFailure, type CognitionModelCallOptions } from '../../modules/cognition/cognition-model-port.js';
import {
  TASK_QUERY_PROMPT,
  TASK_QUERY_PROMPT_VERSION,
  TaskQueryInterpretationSchema,
  type TaskQueryModelPort,
  type TaskQueryModelRequest,
} from '../../modules/context/task-query-model.js';
import { assertRemoteModelTransportConfig } from './remote-model-transport.js';
import type { EvidenceAnswerJsonAdapterConfig } from './evidence-answer-json-adapter.js';
import { postLlmJson } from './llm-json-client.js';

export class TaskQueryJsonAdapter implements TaskQueryModelPort {
  constructor(private readonly config: EvidenceAnswerJsonAdapterConfig) {
    assertRemoteModelTransportConfig(config);
  }
  async interpret(request: TaskQueryModelRequest, options: CognitionModelCallOptions) {
    if (
      request.promptVersion !== TASK_QUERY_PROMPT_VERSION ||
      request.fragments.length > 1024 ||
      request.fragments.reduce((sum, fragment) => sum + fragment.text.length, 0) > 4096
    ) {
      throw new CognitionModelPermanentFailure('MODEL_INPUT_TOO_LARGE', 'query fragments exceed the fixed input bound');
    }
    const envelope = await postLlmJson(
      this.config,
      {
        model: this.config.modelId,
        messages: [
          { role: 'system', content: TASK_QUERY_PROMPT },
          { role: 'user', content: JSON.stringify(request) },
        ],
        outputTokens: Math.min(this.config.outputBudgetTokens, 1024),
        schema: { name: 'sapilume_task_query', schema: z.toJSONSchema(TaskQueryInterpretationSchema) },
      },
      options,
      this.config.inputBudgetTokens,
    );
    let raw: unknown;
    try {
      raw = JSON.parse(envelope.content);
    } catch {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'query output is not JSON');
    }
    const result = TaskQueryInterpretationSchema.safeParse(raw);
    if (!result.success || envelope.responseCount !== 1 || Buffer.byteLength(envelope.content, 'utf8') > 8192) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'query output violates the bounded schema');
    }
    return result.data;
  }
}
