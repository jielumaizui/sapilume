import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS } from './capability-evaluation-protocol.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe.runIf(capabilityRuntimePlatformSupported)('fixed capability evaluation through real EV and Action owners', () => {
  it('collects all eight TRAINING results per candidate, revises at most three times in one gap, and never consumes hidden verification', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const problem = await f.create();
    const { attempt, command } = await f.learn(problem);
    const frozenProtocol = f.core.stack.db.get<{ protocol_json: string }>('SELECT protocol_json FROM ev_capability_protocols')!.protocol_json;
    expect(JSON.parse(frozenProtocol)).toMatchObject({
      candidateRepeatPolicy: 'EFFECT_KIND_V1',
      effectEnvelope: 'DETERMINISTIC_ONLY',
      repeats: { C: 1, ABLATION: 1 },
      budget: { maxModelCalls: CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS },
    });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 0 });
    await f.generate();
    expect(f.core.stack.db.get<{ protocol_json: string }>('SELECT protocol_json FROM ev_capability_protocols')!.protocol_json).toBe(frozenProtocol);
    await f.train();
    const db = f.core.stack.db;
    const sourceCount = db.get('SELECT count(*) AS count FROM se_sources');
    const original = db.get<{ permission_id: string; valid_until_ms: number }>(
      `SELECT learning.permission_id, evaluation.valid_until_ms FROM ev_learning_attempts AS learning JOIN ev_evaluations AS evaluation ON
  evaluation.evaluation_id = learning.evaluation_id`,
    )!;
    f.core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: f.core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: f.active.profileId,
        profileGeneration: f.active.generation,
        modelRole: 'LLM',
        modelPurpose: 'PROBLEM_ANALYSIS',
        destinationFingerprint: f.active.destinationFingerprint,
      }),
    });
    const evaluationId = db.get<{ evaluation_id: string }>(
      'SELECT evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      attempt.learningAttemptId,
    )!.evaluation_id;
    const evaluationWork = f.core.stack.capabilityEvaluationWork;
    const dispatch: { caseId: string; arm: string; repeatIndex: number }[] = [];
    for (let quantum = 0; quantum < 1000; quantum += 1) {
      const parentClaim = evaluationWork.claimDue(Date.now(), 1)[0];
      if (parentClaim !== undefined) {
        await evaluationWork.executeClaim(parentClaim, new AbortController().signal);
        expect(db.get('SELECT claim_token FROM ev_work WHERE work_id = ?', parentClaim.workId)).toEqual({ claim_token: null });
        const row = db.get<{ caseId: string; arm: string; repeatIndex: number }>(`SELECT case_id AS caseId, arm, repeat_index AS repeatIndex
          FROM ev_capability_trial_results WHERE execution_id IN (SELECT execution_id FROM ac_executions WHERE state = 'ACCEPTED')`);
        if (row !== undefined) dispatch.push(row);
      }
      if (db.get<{ state: string }>('SELECT state FROM ev_capability_gaps')!.state === 'EXHAUSTED') break;
      const buildClaim = f.core.stack.capabilityLearning.claimDue(Date.now(), 1)[0];
      if (buildClaim !== undefined) await f.core.stack.capabilityLearning.executeClaim(buildClaim, new AbortController().signal);
      for (const lane of ['MODEL', 'MAINTENANCE'] as const) {
        const work = f.core.stack.action.work(lane),
          claim = work.claimDue(Date.now(), 1)[0];
        if (claim !== undefined) await work.executeClaim(claim, new AbortController().signal);
      }
      const waiting = db.get<{ execution_id: string }>("SELECT execution_id FROM ac_executions WHERE purpose = 'EVALUATE' AND failure_code = 'WAIT_NEXT_DAY'");
      if (waiting !== undefined) {
        // Simulate a new daily window through the original quota owner; physical attempts remain intact.
        db.run('UPDATE ev_programme SET budget_day = ?', new Date(Date.now() - 86400000).toISOString().slice(0, 10));
        db.run('UPDATE ac_executions SET due_at_ms = 0, failure_code = NULL WHERE execution_id = ?', waiting.execution_id);
      }
    }
    const parent = db.get<{ state: string; result_json: string }>('SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?', evaluationId)!;
    expect(parent.state).toBe('FAIL');
    expect(JSON.parse(parent.result_json)).toMatchObject({
      reasonCode: 'TRAINING_FAILED',
      trainingGroups: 8,
      correctTrainingGroups: 0,
      usage: { modelCalls: 1, tokens: 140 },
    });
    expect(dispatch).toHaveLength(24);
    expect(dispatch.every((row) => row.arm === 'C' && row.repeatIndex === 0)).toBe(true);
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_results WHERE evaluation_id = ?', evaluationId)).toEqual({ count: 8 });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_results WHERE evaluation_id = ? AND score_json IS NULL', evaluationId)).toEqual({
      count: 0,
    });
    expect(
      db.get(
        "SELECT count(*) AS count FROM ev_capability_cases WHERE evaluation_id = ? AND split != 'TRAINING' AND consumption_state = 'CONSUMED'",
        evaluationId,
      ),
    ).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM se_sources')).toEqual(sourceCount);
    expect(db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 3 });
    expect(
      db.get("SELECT count(*) AS count FROM ac_executions WHERE purpose = 'TRAIN' AND experiment_permit_id IS NOT NULL AND output_source_id IS NULL"),
    ).toEqual({ count: 24 });
    expect(f.core.stack.capabilityLearning.read(attempt.learningAttemptId)).toMatchObject({ state: 'FAILED', reasonCode: 'TRAINING_FAILED' });
    expect(f.requests).toHaveLength(3);
    expect(db.get('SELECT candidate_count, state FROM ev_capability_gaps')).toEqual({ candidate_count: 3, state: 'EXHAUSTED' });
    expect(db.get('SELECT count(DISTINCT root_learning_attempt_id) AS count FROM ev_learning_attempts')).toEqual({ count: 1 });
    expect(db.get('SELECT count(DISTINCT capability_id) AS count FROM ev_capability_bodies')).toEqual({ count: 1 });
    expect(db.all('SELECT permission_id, authorization_operation_id FROM ev_learning_attempts')).toEqual(
      Array.from({ length: 3 }, () => ({ permission_id: original.permission_id, authorization_operation_id: attempt.learningAttemptId })),
    );
    expect(db.all('SELECT valid_until_ms FROM ev_evaluations')).toEqual(Array.from({ length: 3 }, () => ({ valid_until_ms: original.valid_until_ms })));
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE split != 'TRAINING' AND consumption_state = 'CONSUMED'")).toEqual({ count: 0 });
    expect(f.requests[0]!.revisionFeedback).toBeUndefined();
    for (const request of f.requests.slice(1)) {
      expect(request.revisionFeedback).toMatchObject({ failureCode: 'TRAINING_FAILED', previousSpecification: { title: 'Synthetic evidence count' } });
      expect(request.revisionFeedback!.trainingResults).toHaveLength(8);
      expect(request.trainingExamples).toEqual([]);
      expect(request.revisionFeedback!.trainingResults.every((row) => row.failureCode === 'TRAINING_RESULT_MISMATCH')).toBe(true);
      const serialized = JSON.stringify(request);
      for (const hidden of db.all<{ case_id: string; input_json: string }>("SELECT case_id,input_json FROM ev_capability_cases WHERE split != 'TRAINING'")) {
        expect(serialized).not.toContain(hidden.case_id);
        expect(request.revisionFeedback!.trainingResults.some((row) => row.inputJson === hidden.input_json)).toBe(false);
      }
    }
    expect((await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, requestId: 'duplicate-goal-new-id' })).status).toBe(409);
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(evaluationWork.claimDue(Date.now(), 1)).toEqual([]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  }, 60000);

  it('invalidates an expired protocol before dispatch without consuming a hidden group or sending another request', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    const db = f.core.stack.db;
    db.run('UPDATE ev_evaluations SET valid_until_ms = 1');
    const work = f.core.stack.capabilityEvaluationWork;
    const claim = work.claimDue(Date.now(), 1)[0]!;
    await work.executeClaim(claim, new AbortController().signal);
    expect(db.get('SELECT state FROM ev_evaluations')).toEqual({ state: 'INVALIDATED' });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_results')).toEqual({ count: 0 });
    expect(f.requests).toHaveLength(1);
  });
});
