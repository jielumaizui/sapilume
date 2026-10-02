import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ModelTransport } from '../adapters/cognition-model/cognition-json-adapter.js';
import { ActionExecutionSchema, ProblemThreadSchema } from '../adapters/loopback-http/contracts/capability.js';
import type { RunningCore } from '../composition/root.js';
import type { ProblemAnalysisRequest, ProblemAnalysisResult } from '../modules/action/problem-analysis-model.js';
import type { CognitionInterpretationBatch, CognitionModelRequest } from '../modules/cognition/cognition-model-port.js';
import type { ReviewQuestionRequest, ReviewQuestionResult } from '../modules/cognition/review-question-contract.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import { loopbackHttp } from './core-start-fixture.js';
import { startJudgmentHttpFixture } from './judgment-http-fixture.js';

export const readyProblemResult: ProblemAnalysisResult = {
  kind: 'READY_RESULT',
  counterEvidence: [],
  limits: [],
  summary: 'Only the explicit goal is known.',
  hypotheses: [],
  claims: [{ kind: 'OBSERVED', conditions: [], text: 'The user asks about a change.', evidenceAliases: ['e0'] }],
  unknowns: ['The cause is unknown.'],
};

export async function startCapabilityHttpFixture(
  roots: string[],
  cores: RunningCore[],
  analyze: (input: ProblemAnalysisRequest) => Promise<ProblemAnalysisResult> = async () => readyProblemResult,
  builtUiDir?: string,
  question?: (request: ReviewQuestionRequest) => Promise<ReviewQuestionResult>,
  cognition?: (request: CognitionModelRequest) => CognitionInterpretationBatch,
  conversationHistoryReaders?: readonly ConversationHistoryReader[],
) {
  const requests: ProblemAnalysisRequest[] = [];
  const transport: ModelTransport = async (_url, init) => {
    const body = JSON.parse(init.body) as { model: string; messages: { content: string }[]; response_format: { json_schema: { name: string } } };
    let output: unknown;
    if (body.response_format.json_schema.name === 'sapilume_cognition_interpretation_batch') {
      const request = JSON.parse(body.messages[1]!.content) as CognitionModelRequest;
      output =
        cognition !== undefined && request.triggerKind !== 'PROFILE_SMOKE'
          ? cognition(request)
          : JSON.parse(readFileSync(new URL('../../test-fixtures/cognition-model/valid-batch.json', import.meta.url), 'utf8'));
    } else if (body.response_format.json_schema.name === 'sapilume_review_question' && question !== undefined) {
      output = await question(JSON.parse(body.messages[1]!.content) as ReviewQuestionRequest);
    } else if (body.response_format.json_schema.name === 'sapilume_problem_analysis') {
      const request = JSON.parse(body.messages[1]!.content) as ProblemAnalysisRequest;
      requests.push(request);
      output = { result: await analyze(request) };
    } else throw new Error(`Unexpected model purpose: ${body.response_format.json_schema.name}`);
    return Response.json({
      model: body.model,
      usage: { prompt_tokens: 100, completion_tokens: 40 },
      choices: [{ message: { content: JSON.stringify(output) } }],
    });
  };
  const fixture = await startJudgmentHttpFixture(roots, cores, undefined, transport, builtUiDir, conversationHistoryReaders);
  const { core, commandHeaders } = fixture;
  await core.stack.stopBackgroundWork();
  const saved = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'problem-model',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 16000, outputBudgetTokens: 2048, timeoutMs: 5000 },
  });
  const verified = await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: saved.generation });
  const active = await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: verified.generation });
  const remoteGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: active.profileId,
      profileGeneration: active.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: active.destinationFingerprint,
    }),
  });
  const create = async (question = 'What changed?', problemClass?: import('../modules/cognition/problem-thread.js').ProblemClass) => {
    const response = await loopbackHttp({
      port: core.port,
      path: '/api/v1/problems',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: randomUUID(), question, sourceRefs: [], ...(problemClass === undefined ? {} : { problemClass }) }),
    });
    if (response.status !== 201) throw new Error(response.body);
    return ProblemThreadSchema.parse(JSON.parse(response.body));
  };
  const accept = async (problemId: string) => {
    const response = await loopbackHttp({
      port: core.port,
      path: '/api/v1/capability-executions',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: randomUUID(), problemId, inputRefs: [], method: 'AUTO' }),
    });
    if (response.status !== 202) throw new Error(response.body);
    return ActionExecutionSchema.parse(JSON.parse(response.body));
  };
  const run = async (passes = 6) => {
    for (let pass = 0; pass < passes; pass += 1) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
  };
  return { ...fixture, requests, remoteGrant, active, transport, create, accept, run };
}
