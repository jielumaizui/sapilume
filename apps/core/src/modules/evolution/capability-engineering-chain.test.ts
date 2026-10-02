import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunningCore, startCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { CapabilityStatusSchema } from '../../adapters/loopback-http/contracts/capability.js';

// This suite verifies the positive owner transitions with a synthetic scoring boundary.
// It neither supplies a change-analysis solver nor establishes L2 benefit or natural-day evidence.
vi.mock('../../../dist/modules/evolution/change-analysis-cases.js', async (original) => {
  const actual = await original<typeof import('./change-analysis-cases.js')>();
  return {
    ...actual,
    scoreChangeAnalysisReport: (output: unknown) => ({
      score: typeof output === 'object' && output !== null && 'count' in output && output.count === 1 ? 1 : 0,
      criticalFailure: false,
    }),
  };
});

const productionStart = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

it('MOCK_SCORER_ENGINEERING_ONLY: follows diagnosed gap, generation, all frozen trials, HTTP activation, new TASK and actual restart', async () => {
  const f = await startCapabilityLearningHttpFixture(roots, cores, async (request) => {
    const value = syntheticCapabilityBuild();
    // Two deliberately different synthetic provider outcomes exercise C/B comparisons.
    // B has no training material; no hidden oracle is read by either producer.
    if (request.trainingExamples.length > 0) return value;
    return {
      ...value,
      specification: {
        ...value.specification,
        programs: [{ ...value.specification.programs[0]!, sourceUtf8: 'function transform(input) { return { count: 0, aliases: ["e0"] }; }' }],
      },
    };
  });
  const core = f.core,
    db = core.stack.db,
    commands = core.stack.capabilityCommands;
  const userId = core.stack.userControl.getState().userId;
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: f.active.profileId,
      profileGeneration: f.active.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: f.active.destinationFingerprint,
    }),
  });
  for (let group = 0; group < 3; group += 1) {
    const problem = await f.create([], 'CHANGE_EXPLANATION_V1');
    const task = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'BASELINE' });
    for (let pass = 0; pass < 6; pass += 1) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
    const current = commands.readProblem(problem.problemId)!;
    commands.reportOutcome('WORKSHOP', problem.problemId, {
      requestId: randomUUID(),
      episodeId: current.latestEpisodeId!,
      executionId: task.executionId,
      expectedProblemRevision: current.revision,
      answer: { kind: 'USER_TEXT', text: '问题没有解决' },
    });
  }
  const programmeId = db.get<{ programme_id: string }>('SELECT programme_id FROM ev_programme')!.programme_id;
  core.stack.dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId, scope: exactDataUseScope({ operation: programmeId }) });
  core.stack.evolution.scanFeedback(Date.now(), false);
  const gap = db.get<{ gap_id: string; revision: number; state: string }>('SELECT gap_id,revision,state FROM ev_capability_gaps')!;
  expect(gap.state).toBe('READY');
  const response = await f.post('/api/v1/improvements/capability-learning-attempts', {
    requestId: randomUUID(),
    target: { kind: 'GAP_REF', gapId: gap.gap_id, expectedRevision: gap.revision },
  });
  expect(response.status, response.body).toBe(202);
  const learningAttemptId = (JSON.parse(response.body) as { learningAttemptId: string }).learningAttemptId;
  await f.generate();
  await f.train();
  const row = db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    learningAttemptId,
  )!;
  const before = [db.get('SELECT count(*) AS count FROM se_sources'), db.get('SELECT count(*) AS count FROM cg_problem_episodes')];
  const parent = core.stack.capabilityEvaluationWork;
  let simulatedDailyWindows = 0;
  for (let quantum = 0; quantum < 2000; quantum += 1) {
    const claim = parent.claimDue(Date.now(), 1)[0];
    if (claim !== undefined) await parent.executeClaim(claim, new AbortController().signal);
    const state = db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', row.evaluation_id)!.state;
    if (!['QUEUED', 'RUNNING'].includes(state)) break;
    for (const lane of ['MODEL', 'MAINTENANCE'] as const) {
      const work = core.stack.action.work(lane),
        child = work.claimDue(Date.now(), 1)[0];
      if (child !== undefined) {
        try {
          await work.executeClaim(child, new AbortController().signal);
        } catch (error) {
          work.failClaim(child, { errorCode: error instanceof Error ? error.message : 'TEST_FAILURE' });
        }
      }
    }
    const waiting = db.get<{ execution_id: string }>("SELECT execution_id FROM ac_executions WHERE purpose = 'EVALUATE' AND failure_code = 'WAIT_NEXT_DAY'");
    if (waiting !== undefined) {
      // Mechanism simulation preserves every physical attempt; it is no natural-day receipt.
      db.run('UPDATE ev_programme SET budget_day = ?', new Date(Date.now() - 86400000).toISOString().slice(0, 10));
      db.run('UPDATE ac_executions SET due_at_ms = 0,failure_code = NULL WHERE execution_id = ?', waiting.execution_id);
      simulatedDailyWindows += 1;
    }
  }
  const result = db.get<{ state: string; result_json: string }>('SELECT state,result_json FROM ev_evaluations WHERE evaluation_id = ?', row.evaluation_id)!;
  expect(result.state, result.result_json).toBe('PASS');
  expect(JSON.parse(result.result_json)).toMatchObject({ state: 'QUALIFIED', metrics: { means: { A: 0, B: 0, C: 1, ABLATION: 0 }, confirmationPasses: 10 } });
  expect(core.stack.evolution.evaluationDetail(row.evaluation_id, -1)!.evaluation.usage).toEqual({
    attempts: 121,
    knownInputTokens: 12100,
    knownOutputTokens: 4840,
    unknownUsage: 0,
  });
  expect(simulatedDailyWindows).toBeGreaterThan(0);
  expect(db.all('SELECT arm,count(*) AS count FROM ev_capability_trial_results WHERE evaluation_id = ? GROUP BY arm ORDER BY arm', row.evaluation_id)).toEqual([
    { arm: 'A', count: 60 },
    { arm: 'ABLATION', count: 20 },
    { arm: 'B', count: 60 },
    { arm: 'C', count: 38 },
  ]);
  expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE evaluation_id = ? AND consumption_state = 'CONSUMED'", row.evaluation_id)).toEqual({
    count: 30,
  });
  expect(
    db.get(
      "SELECT count(*) AS count FROM ev_capability_cases WHERE evaluation_id = ? AND split = 'TRAINING' AND consumption_state = 'UNSEEN'",
      row.evaluation_id,
    ),
  ).toEqual({ count: 8 });
  expect([db.get('SELECT count(*) AS count FROM se_sources'), db.get('SELECT count(*) AS count FROM cg_problem_episodes')]).toEqual(before);
  expect(db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 1 });
  expect(
    db.get(`SELECT count(*) AS count FROM ev_capability_trial_results AS trial JOIN ac_executions AS execution
    ON execution.execution_id = trial.execution_id WHERE trial.arm = 'B' AND execution.state = 'SUCCEEDED'`),
  ).toEqual({ count: 60 });
  expect(f.requests.filter((request) => request.trainingExamples.length > 0)).toHaveLength(1);
  expect(f.requests.filter((request) => request.trainingExamples.length === 0)).toHaveLength(60);
  const activation = await f.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: row.evaluation_id,
    expectedSlotRevision: 0,
    expectedUcChoiceRevision: 0,
  });
  expect(activation.status, activation.body).toBe(200);
  const capabilityId = (JSON.parse(activation.body) as { capabilityId: string }).capabilityId;
  const nextProblem = await f.create();
  const task = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: nextProblem.problemId, inputRefs: [], method: capabilityId });
  const taskWork = core.stack.action.work('MAINTENANCE');
  await taskWork.executeClaim(taskWork.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  const calls = db.get('SELECT count(*) AS count FROM ev_model_attempts');
  const root = roots.at(-1)!;
  await core.close();
  cores.splice(cores.indexOf(core), 1);
  const restarted = await productionStart({
    dataDir: join(root, 'data'),
    uiDir: join(root, 'ui'),
    platform: f.platform,
    port: await freePort(),
    autoOpen: false,
    modelTransport: f.transport,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(restarted);
  await restarted.stack.stopBackgroundWork();
  const resumed = restarted.stack.action.work('MAINTENANCE');
  for (let step = 0; step < 2; step += 1) await resumed.executeClaim(resumed.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  expect(CapabilityStatusSchema.parse(restarted.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId))).toMatchObject({
    state: 'SUCCEEDED',
    outcomeState: 'UNKNOWN',
    analysisResult: { methodResult: { output: { count: 1 } } },
  });
  expect(restarted.stack.db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual(calls);
  expect(restarted.stack.db.get('SELECT count(*) AS count FROM se_capability_output_receipts WHERE execution_id = ?', task.executionId)).toEqual({ count: 1 });
  const restoredDb = restarted.stack.db;
  const source = restoredDb.get<{ source_id: string; source_generation: number }>(
    'SELECT source_id,source_generation FROM ev_learning_source_refs WHERE learning_attempt_id = ? ORDER BY ordinal LIMIT 1',
    learningAttemptId,
  )!;
  const fees = restoredDb.all('SELECT attempt_id,state,input_tokens,output_tokens FROM ev_model_attempts ORDER BY attempt_id');
  restarted.stack.sourceDeletionCommands.request({ sourceId: source.source_id, expectedSourceGeneration: source.source_generation });
  for (let pass = 0; pass < 100; pass += 1) {
    await restarted.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    if (
      restoredDb.get<{ count: number }>('SELECT count(*) AS count FROM ev_learning_source_refs WHERE learning_attempt_id = ?', learningAttemptId)!.count === 0
    )
      break;
  }
  expect(restoredDb.get('SELECT content_state FROM ev_capability_bodies WHERE candidate_id = ?', row.candidate_id)).toEqual({ content_state: 'CLEARED' });
  expect
    .soft(
      restoredDb.get('SELECT count(*) AS count FROM ev_learning_source_refs WHERE learning_attempt_id = ?', learningAttemptId),
      JSON.stringify(restoredDb.all('SELECT * FROM dl_lifecycle_participant_results')),
    )
    .toEqual({ count: 0 });
  expect.soft(restoredDb.get('SELECT count(*) AS count FROM ev_capability_trial_artifacts')).toEqual({ count: 0 });
  expect.soft(restoredDb.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
  expect(restoredDb.get("SELECT count(*) AS count FROM ev_capability_cases WHERE consumption_state = 'CONSUMED'")).toEqual({ count: 30 });
  expect(restoredDb.all('SELECT attempt_id,state,input_tokens,output_tokens FROM ev_model_attempts ORDER BY attempt_id')).toEqual(fees);
  expect(restarted.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)).toMatchObject({ output: null, analysisResult: null });
  expect(restarted.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 60_000);
