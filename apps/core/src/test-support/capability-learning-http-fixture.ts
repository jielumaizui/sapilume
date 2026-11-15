import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ModelTransport } from '../adapters/cognition-model/cognition-json-adapter.js';
import { CapabilityLearningViewSchema, ProblemThreadSchema } from '../adapters/loopback-http/contracts/capability.js';
import type { RunningCore } from '../composition/root.js';
import { CAPABILITY_COMPUTATION_BUDGET } from '../modules/action/action-method-port.js';
import type { ProblemSourceRef } from '../modules/cognition/problem-thread.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { CapabilityBuildRequest } from '../modules/evolution/capability-build-model.js';
import type { LearningMethodBuildRequest } from '../modules/evolution/learning-method-model.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import { syntheticCapabilityGuardSource } from './capability-applicability-fixture.js';
import { readyProblemResult } from './capability-http-fixture.js';
import { loopbackHttp } from './core-start-fixture.js';
import { startJudgmentHttpFixture } from './judgment-http-fixture.js';

const object = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const string = { type: 'string', maxLength: 4000 };
const evidence = { type: 'array', maxItems: 22, items: object({ alias: string, role: string, quote: string }) };
const output = object({ count: { type: 'number' }, aliases: { type: 'array', maxItems: 22, items: string } });

/** Engineering-only synthetic provider output; this is not real model capability evidence. */
export function syntheticCapabilityBuild(
  sourceUtf8 = 'function transform(input) { return {count:input.evidence.length,aliases:input.evidence.map(item=>item.alias)}; }',
) {
  return {
    kind: 'BUILT',
    specification: {
      title: 'Synthetic evidence count',
      problemClass: 'CHANGE_EXPLANATION_V1',
      inputSchemaJson: JSON.stringify(object({ evidence })),
      outputSchemaJson: JSON.stringify(output),
      applicability: {
        requiredInputs: ['Evidence records'],
        conditions: ['Synthetic mechanism validation'],
        exclusions: ['Production qualification'],
        guard: syntheticCapabilityGuardSource(),
      },
      workflow: [
        { nodeId: 1, kind: 'read_evidence', next: 2 },
        { nodeId: 2, kind: 'compute', programId: 'count_evidence', input: { nodeId: 1 }, outputSchemaJson: JSON.stringify(output), next: 3 },
        { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
      ],
      programs: [{ programId: 'count_evidence', sourceUtf8, abi: 'JSON_PURE_V1' }],
      view: {
        components: [
          { kind: 'card', title: 'Observation', fields: [{ label: 'Evidence count', path: '/count' }] },
          { kind: 'evidence', title: 'Exact training evidence', path: '/aliases' },
        ],
      },
      changeExplanation: 'Synthetic provider response changes the training step to a JSON computation. It supplies no independent validation.',
    },
  };
}

export async function startCapabilityLearningHttpFixture(
  roots: string[],
  cores: RunningCore[],
  build: (request: CapabilityBuildRequest) => Promise<unknown> = async () => syntheticCapabilityBuild(),
  builtUiDir?: string,
  buildLearner?: (request: LearningMethodBuildRequest) => Promise<unknown>,
  inferTask?: (request: import('../modules/action/task-inference.js').TaskInferenceRequest) => Promise<unknown>,
  conversationHistoryReaders?: readonly ConversationHistoryReader[],
) {
  const requests: CapabilityBuildRequest[] = [];
  const learnerRequests: LearningMethodBuildRequest[] = [];
  const transport: ModelTransport = async (_url, init) => {
    const body = JSON.parse(init.body) as { model: string; messages: { content: string }[]; response_format: { json_schema: { name: string } } };
    let result: unknown;
    if (body.response_format.json_schema.name === 'sapilume_cognition_interpretation_batch')
      result = JSON.parse(readFileSync(new URL('../../test-fixtures/cognition-model/valid-batch.json', import.meta.url), 'utf8'));
    else if (body.response_format.json_schema.name === 'sapilume_task_inference' && inferTask !== undefined)
      result = { result: await inferTask(JSON.parse(body.messages[1]!.content)) };
    else if (body.response_format.json_schema.name === 'sapilume_problem_analysis') result = { result: readyProblemResult };
    else if (body.response_format.json_schema.name === 'sapilume_learning_method_build' && buildLearner !== undefined) {
      const request = JSON.parse(body.messages[1]!.content) as LearningMethodBuildRequest;
      learnerRequests.push(request);
      result = { result: await buildLearner(request) };
    } else {
      if (body.response_format.json_schema.name !== 'sapilume_capability_build') throw new Error('Unexpected model purpose');
      const request = JSON.parse(body.messages[1]!.content) as CapabilityBuildRequest;
      requests.push(request);
      result = { result: await build(request) };
    }
    return Response.json({
      model: body.model,
      usage: { prompt_tokens: 100, completion_tokens: 40 },
      choices: [{ message: { content: JSON.stringify(result) } }],
    });
  };
  const fixture = await startJudgmentHttpFixture(roots, cores, undefined, transport, builtUiDir, conversationHistoryReaders);
  const { core, commandHeaders, readHeaders } = fixture;
  await core.stack.stopBackgroundWork();
  const saved = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'synthetic-capability-model',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 16000, outputBudgetTokens: 8192, timeoutMs: 5000 },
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
      modelPurpose: 'CAPABILITY_BUILD',
      destinationFingerprint: active.destinationFingerprint,
    }),
  });
  core.stack.evolution.configure({
    commandId: randomUUID(),
    expectedRevision: core.stack.evolution.summary().revision,
    mode: 'BOUNDED_AUTO' as const,
    remoteAttemptBudget: 8,
  });
  const post = (path: string, body: unknown) => loopbackHttp({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(body) });
  const create = async (
    sourceRefs: readonly ProblemSourceRef[] = [],
    problemClass?: import('../modules/cognition/problem-thread.js').ProblemClass,
    question = 'Count the supplied evidence records.',
  ) => {
    const response = await post('/api/v1/problems', {
      requestId: randomUUID(),
      question,
      sourceRefs,
      ...(problemClass === undefined ? {} : { problemClass }),
    });
    if (response.status !== 201) throw new Error(response.body);
    return ProblemThreadSchema.parse(JSON.parse(response.body));
  };
  const learn = async (problem: Awaited<ReturnType<typeof create>>, requestId = randomUUID(), evaluationWindowDays?: number) => {
    const command = {
      requestId,
      ...(evaluationWindowDays === undefined ? {} : { evaluationWindowDays }),
      target: {
        kind: 'USER_REQUEST',
        problemId: problem.problemId,
        goalEvidenceRefs: [{ sourceId: problem.goalSourceId, sourceRevisionId: problem.goalSourceRevisionId, evidenceSpanId: problem.goalEvidenceSpanId }],
      },
    };
    const response = await post('/api/v1/improvements/capability-learning-attempts', command);
    if (response.status !== 202) throw new Error(response.body);
    return { command, attempt: CapabilityLearningViewSchema.parse(JSON.parse(response.body)) };
  };
  const read = async (id: string) => {
    const response = await loopbackHttp({ port: core.port, path: `/api/v1/improvements/capability-learning-attempts/${id}`, headers: readHeaders });
    if (response.status !== 200) throw new Error(response.body);
    return CapabilityLearningViewSchema.parse(JSON.parse(response.body));
  };
  const generate = async () => {
    const claim = core.stack.capabilityLearning.claimDue(Date.now(), 1)[0];
    if (claim === undefined) throw new Error('Missing build claim');
    await core.stack.capabilityLearning.executeClaim(claim, new AbortController().signal);
  };
  const train = async () => {
    let executionId: string | undefined;
    // The fixture has read/compute/emit nodes; computation retains the production attempt bound.
    for (let step = 0; step < 156 * (CAPABILITY_COMPUTATION_BUDGET.maxComputeAttempts + 1); step += 1) {
      let work = core.stack.action.work('MAINTENANCE');
      let claim = work.claimDue(Date.now(), 1)[0];
      if (claim === undefined) {
        work = core.stack.action.work('MODEL');
        claim = work.claimDue(Date.now(), 1)[0];
      }
      if (claim === undefined) throw new Error('Missing training claim');
      executionId ??= claim.workId;
      if (claim.workId !== executionId) throw new Error('Unexpected training execution');
      try {
        await work.executeClaim(claim, new AbortController().signal);
      } catch (error) {
        work.failClaim(claim, { errorCode: error instanceof Error ? error.message : 'TEST_FAILURE' });
        throw error;
      }
      const result = core.stack.db.get<{ state: string; failure_code: string | null }>(
        'SELECT state,failure_code FROM ac_executions WHERE execution_id = ?',
        executionId,
      );
      if (result?.state === 'SUCCEEDED') return;
      if (result?.state !== 'RUNNING') throw new Error(`Training execution did not succeed: ${JSON.stringify(result)}`);
    }
    throw new Error('Training execution exceeded the bounded fixture workflow');
  };
  return { ...fixture, transport, active, remoteGrant, requests, learnerRequests, post, create, learn, read, generate, train };
}
