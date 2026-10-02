import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe('Workshop problem commands', () => {
  it('captures one exact USER goal and Cognition problem atomically, with request conflict and paginated read', async () => {
    const { core, commandHeaders, readHeaders } = await startJudgmentHttpFixture(roots, cores);
    const input = { requestId: randomUUID(), question: 'What changed in the release?', sourceRefs: [] };
    const post = (body: unknown) =>
      loopbackHttp({
        port: core.port,
        path: '/api/v1/problems',
        method: 'POST',
        headers: commandHeaders,
        body: JSON.stringify(body),
      });
    const created = await post(input);
    expect(created.status).toBe(201);
    const problem = JSON.parse(created.body) as { problemId: string; goalEvidenceSpanId: string; revision: number };
    expect(problem.revision).toBe(1);
    expect((await post(input)).status).toBe(201);
    expect((await post({ ...input, question: 'A different goal' })).status).toBe(409);
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'PROBLEM_GOAL_V1'")).toEqual({ count: 1 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_threads')).toEqual({ count: 1 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    const span = core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [problem.goalEvidenceSpanId] }).spans[0];
    expect(span).toMatchObject({ role: 'USER', quote: input.question });
    const list = await loopbackHttp({ port: core.port, path: '/api/v1/problems?limit=1', headers: readHeaders });
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body)).toMatchObject({ items: [{ problemId: problem.problemId }], nextCursor: null });
    const detail = await loopbackHttp({ port: core.port, path: `/api/v1/problems/${problem.problemId}`, headers: readHeaders });
    expect(JSON.parse(detail.body)).toMatchObject({ problemId: problem.problemId, sourceRefs: [] });
  });

  it('rolls back capture and grant when an exact selected source is unavailable', async () => {
    const { core, commandHeaders } = await startJudgmentHttpFixture(roots, cores);
    const response = await loopbackHttp({
      port: core.port,
      path: '/api/v1/problems',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({
        requestId: randomUUID(),
        question: 'What is missing?',
        sourceRefs: [{ sourceId: randomUUID(), sourceRevisionId: randomUUID(), evidenceSpanId: randomUUID() }],
      }),
    });
    expect(response.status).toBe(422);
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'PROBLEM_GOAL_V1'")).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_threads')).toEqual({ count: 0 });
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'USER_COMMAND_CAPTURE'")).toEqual({ count: 0 });
  });

  it('freezes one exact local execution grant and cancels by revision without restarting on refresh', async () => {
    const { core, commandHeaders, readHeaders } = await startJudgmentHttpFixture(roots, cores);
    const problemResponse = await loopbackHttp({
      port: core.port,
      path: '/api/v1/problems',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: randomUUID(), question: 'Explain the change', sourceRefs: [] }),
    });
    const problemId = (JSON.parse(problemResponse.body) as { problemId: string }).problemId;
    const task = { requestId: randomUUID(), problemId, inputRefs: [], method: 'AUTO' };
    const accept = (body: unknown) =>
      loopbackHttp({
        port: core.port,
        path: '/api/v1/capability-executions',
        method: 'POST',
        headers: commandHeaders,
        body: JSON.stringify(body),
      });
    const accepted = await accept(task);
    expect(accepted.status).toBe(202);
    const execution = JSON.parse(accepted.body) as { executionId: string; state: string; revision: number };
    expect(execution).toMatchObject({ state: 'ACCEPTED', revision: 1 });
    expect(JSON.parse((await accept(task)).body)).toMatchObject({ executionId: execution.executionId });
    expect((await accept({ ...task, method: 'BASELINE' })).status).toBe(409);
    const scope = core.stack.db.get<{ scope_json: string }>("SELECT scope_json FROM dl_data_use_grants WHERE use_kind = 'CAPABILITY_EXECUTION'");
    expect(JSON.parse(scope!.scope_json)).toMatchObject({ operation: { mode: 'EXACT', value: execution.executionId }, source: { mode: 'EXACT' } });
    const status = await loopbackHttp({ port: core.port, path: `/api/v1/capability-executions/${execution.executionId}`, headers: readHeaders });
    expect(JSON.parse(status.body)).toMatchObject({ executionId: execution.executionId, state: 'ACCEPTED' });
    const cancel = (expectedRevision: number) =>
      loopbackHttp({
        port: core.port,
        path: `/api/v1/capability-executions/${execution.executionId}/cancel`,
        method: 'POST',
        headers: commandHeaders,
        body: JSON.stringify({ expectedRevision }),
      });
    expect(JSON.parse((await cancel(1)).body)).toMatchObject({ state: 'CANCELLED', revision: 2 });
    expect(JSON.parse((await cancel(1)).body)).toMatchObject({ state: 'CANCELLED', revision: 2 });
    expect(core.stack.db.get("SELECT COUNT(*) AS count FROM ac_executions WHERE state = 'CANCELLED'")).toEqual({ count: 1 });
  });
  it.each(['READY_RESULT', 'NEEDS_OBSERVATION'] as const)(
    'runs $0 through the real Context worker and transport, with bounded continuation and exact outcome feedback',
    async (mode) => {
      const calls: string[] = [];
      const { core, commandHeaders } = await startJudgmentHttpFixture(roots, cores, undefined, async (_url, init) => {
        const body = JSON.parse(init.body) as { model: string; response_format: { json_schema: { name: string } } };
        const purpose = body.response_format.json_schema.name;
        calls.push(purpose);
        const output =
          purpose === 'sapilume_cognition_interpretation_batch'
            ? JSON.parse(readFileSync(new URL('../../../test-fixtures/cognition-model/valid-batch.json', import.meta.url), 'utf8'))
            : {
                result: {
                  kind: mode,
                  counterEvidence: [],
                  limits: [],
                  ...(mode === 'NEEDS_OBSERVATION' ? { question: 'What changed in the observed result?' } : {}),
                  summary: 'Only the stated goal is available.',
                  hypotheses: [],
                  claims: [{ kind: 'OBSERVED', conditions: [], text: 'The user asks for a change analysis.', evidenceAliases: ['e0'] }],
                  unknowns:
                    mode === 'NEEDS_OBSERVATION'
                      ? Array.from({ length: 12 }, (_, index) => `Unresolved condition ${index}.`)
                      : ['No change records were selected.'],
                },
              };
        return Response.json({
          model: body.model,
          usage: { prompt_tokens: 100, completion_tokens: 40 },
          choices: [{ message: { content: JSON.stringify(output) } }],
        });
      });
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
      core.stack.dataLifecycle.grantUse({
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
      const post = async (path: string, body: unknown) => {
        const result = await loopbackHttp({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(body) });
        expect(result.status).toBeLessThan(300);
        return JSON.parse(result.body);
      };
      const problem = await post('/api/v1/problems', { requestId: randomUUID(), question: 'Explain what changed', sourceRefs: [] });
      const task = await post('/api/v1/capability-executions', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'AUTO' });
      for (let pass = 0; pass < 5; pass += 1) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
      if (mode === 'NEEDS_OBSERVATION') {
        const waiting = core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
        const waitingProblem = core.stack.capabilityCommands.readProblem(problem.problemId)!;
        expect(waiting.state).toBe('WAITING_OBSERVATION');
        const continuation = {
          requestId: randomUUID(),
          problemId: problem.problemId,
          requestRef: waiting.observationRequestRef,
          expectedExecutionRevision: waiting.revision,
          expectedProblemRevision: waitingProblem.revision,
          answer: { kind: 'USER_TEXT', text: 'The observed count rose from 3 to 5.' },
        };
        const continued = await post(`/api/v1/capability-executions/${task.executionId}/continue`, continuation);
        expect(continued.state).toBe('RUNNING');
        expect((await post(`/api/v1/capability-executions/${task.executionId}/continue`, continuation)).executionId).toBe(task.executionId);
        for (let pass = 0; pass < 3; pass += 1) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
        expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ac_continuation_cuts')).toEqual({ count: 1 });
        expect(core.stack.db.get("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'PROBLEM_OBSERVATION_V1'")).toEqual({ count: 1 });
      }
      const status = core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
      expect(status, JSON.stringify(status)).toMatchObject({ state: 'SUCCEEDED', stepCursor: 6, outcomeState: 'UNKNOWN' });
      if (mode === 'NEEDS_OBSERVATION') {
        const report = JSON.stringify(core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!.analysisResult!.unresolved);
        expect(report).toContain('Unresolved condition 11.');
        expect(report).toContain('What changed in the observed result?');
      }
      expect(calls.filter((name) => name === 'sapilume_problem_analysis')).toHaveLength(mode === 'NEEDS_OBSERVATION' ? 2 : 1);
      expect(core.stack.db.all('SELECT consumer_kind, run_id, execution_id FROM ct_context_packs')).toEqual([
        { consumer_kind: 'WORKSHOP_ANALYSIS', run_id: null, execution_id: task.executionId },
      ]);
      expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ar_run_coordination_records')).toEqual({ count: 0 });
      expect(core.stack.db.get('SELECT outcome_state FROM cg_problem_episodes')).toEqual({ outcome_state: 'UNKNOWN' });
      expect(core.stack.db.all('SELECT result_json, state FROM ac_model_attempts')).toEqual(
        Array.from({ length: mode === 'NEEDS_OBSERVATION' ? 2 : 1 }, () => ({ result_json: null, state: 'RESULT_COMMITTED' })),
      );
      const output = core.stack.sourceEvidence.inspectSource(status.outputSourceId!, { limit: 1 })!;
      expect(output.source.sourceKind).toBe('CAPABILITY_OUTPUT');
      expect(output.spans[0]).toMatchObject({ role: 'AGENT_GENERATED' });
      expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
      const modelAttempts = core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ac_model_attempts')!.count;
      expect(core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)).toEqual(status);
      await core.stack.durableWorkRunner.runDueNow();
      expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ac_model_attempts')).toEqual({ count: modelAttempts });
      const finishedProblem = core.stack.capabilityCommands.readProblem(problem.problemId)!;
      const outcome = {
        requestId: randomUUID(),
        episodeId: finishedProblem.latestEpisodeId,
        executionId: task.executionId,
        expectedProblemRevision: finishedProblem.revision,
        answer: { kind: 'USER_TEXT', text: '问题没有解决' },
      };
      expect((await post(`/api/v1/problems/${problem.problemId}/outcomes`, outcome)).outcomeState).toBe('UNSATISFIED');
      expect((await post(`/api/v1/problems/${problem.problemId}/outcomes`, outcome)).outcomeState).toBe('UNSATISFIED');
      expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
      expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_outcomes')).toEqual({ count: 1 });
      expect(core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)?.outcomeState).toBe('UNSATISFIED');
    },
  );
});
