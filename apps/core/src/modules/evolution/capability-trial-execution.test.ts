import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { EvolutionConfiguration } from './evolution-configuration.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe.runIf(capabilityRuntimePlatformSupported)('protected C experiment through the real Action executor', () => {
  it('durably consumes the hidden group before dispatch and keeps inputs, artifacts and failed scores out of Source and Workshop', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    const db = f.core.stack.db;
    const sourceCount = db.get('SELECT count(*) AS count FROM se_sources');
    const item = db.get<{ evaluation_id: string; case_id: string; root_group_id: string }>(
      "SELECT evaluation_id, case_id, root_group_id FROM ev_capability_cases WHERE split = 'VERIFICATION' ORDER BY case_id LIMIT 1",
    )!;
    const id = f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, repeatIndex: 0, arm: 'C' });
    expect(f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, repeatIndex: 0, arm: 'C' })).toBe(id);
    expect(db.get('SELECT consumption_state, first_consumed_at_ms FROM ev_capability_cases WHERE case_id = ?', item.case_id)).toMatchObject({
      consumption_state: 'CONSUMED',
      first_consumed_at_ms: expect.any(Number),
    });
    expect(db.get('SELECT state, purpose, output_source_id FROM ac_executions WHERE execution_id = ?', id)).toEqual({
      state: 'ACCEPTED',
      purpose: 'EVALUATE',
      output_source_id: null,
    });
    const execution = f.core.stack.db.get<{ user_id: string }>('SELECT user_id FROM ac_executions WHERE execution_id = ?', id)!;
    const binding = db.get<{ permit_id: string }>('SELECT permit_id FROM ev_capability_trial_results WHERE execution_id = ?', id)!;
    const store = new SqliteEvolutionRepository(db, new EvolutionConfiguration(new SqliteConfigurationRepository(db)));
    const read = store.capabilityTrialBinding(binding.permit_id, id, execution.user_id)!;
    expect(read).not.toBeNull();
    expect(Object.keys(read)).not.toContain('oracleJson');
    expect(Object.keys(read)).not.toContain('generatorSeed');
    expect(store.capabilityTrialBinding(binding.permit_id, 'other-execution', execution.user_id)).toBeNull();
    expect(store.capabilityTrialBinding(binding.permit_id, id, 'other-user')).toBeNull();
    const status = await loopbackHttp({ port: f.core.port, path: `/api/v1/capability-executions/${id}`, headers: f.readHeaders });
    expect(status.status).toBe(404);
    await expect(f.train()).resolves.toBeUndefined();
    expect(db.get('SELECT state, purpose, output_source_id, output_artifact_ref FROM ac_executions WHERE execution_id = ?', id)).toMatchObject({
      state: 'SUCCEEDED',
      purpose: 'EVALUATE',
      output_source_id: null,
      output_artifact_ref: expect.any(String),
    });
    expect(
      JSON.parse(db.get<{ score_json: string }>('SELECT score_json FROM ev_capability_trial_results WHERE execution_id = ?', id)!.score_json),
    ).toMatchObject({
      score: 0,
      criticalFailure: false,
      tokens: 0,
    });
    expect(db.get('SELECT count(*) AS count FROM se_sources')).toEqual(sourceCount);
    expect(db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM ct_context_packs')).toEqual({ count: 0 });
    expect(f.requests).toHaveLength(1);
    expect(store.capabilityTrialBinding(binding.permit_id, id, execution.user_id)).toBeNull();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('uses the existing baseline model purpose with one EV physical fee record and no private Source or Context publication', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    const db = f.core.stack.db;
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
    const item = db.get<{ evaluation_id: string; case_id: string }>(
      "SELECT evaluation_id, case_id FROM ev_capability_cases WHERE split = 'VERIFICATION' ORDER BY case_id LIMIT 1",
    )!;
    const id = f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, arm: 'A', repeatIndex: 0 });
    const sources = db.get('SELECT count(*) AS count FROM se_sources');
    for (const lane of ['MAINTENANCE', 'MAINTENANCE', 'MODEL', 'MAINTENANCE'] as const) {
      const work = f.core.stack.action.work(lane);
      const claim = work.claimDue(Date.now(), 1)[0]!;
      await work.executeClaim(claim, new AbortController().signal);
    }
    expect(db.get('SELECT state, output_source_id FROM ac_executions WHERE execution_id = ?', id)).toEqual({ state: 'SUCCEEDED', output_source_id: null });
    expect(db.get('SELECT state, call_kind, input_tokens, output_tokens FROM ev_model_attempts WHERE action_execution_id = ?', id)).toEqual({
      state: 'COMPLETED',
      call_kind: 'PROBLEM_ANALYSIS',
      input_tokens: 100,
      output_tokens: 40,
    });
    expect(db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 2 });
    expect(db.get('SELECT count(*) AS count FROM ac_model_attempts')).toEqual({ count: 0 });
    expect(
      JSON.parse(db.get<{ score_json: string }>('SELECT score_json FROM ev_capability_trial_results WHERE execution_id = ?', id)!.score_json),
    ).toMatchObject({ score: 0, tokens: 140 });
    expect(db.get('SELECT count(*) AS count FROM se_sources')).toEqual(sources);
    expect(db.get('SELECT count(*) AS count FROM ct_context_packs')).toEqual({ count: 0 });
    expect(() => db.run("UPDATE ev_capability_trial_results SET case_id = 'another' WHERE execution_id = ?", id)).toThrow(
      'CAPABILITY_TRIAL_IDENTITY_IMMUTABLE',
    );
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('builds B only from its current case, runs the real guest and keeps its temporary method out of the persistent library', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    const db = f.core.stack.db;
    const item = db.get<{ evaluation_id: string; case_id: string }>(
      "SELECT evaluation_id, case_id FROM ev_capability_cases WHERE split = 'VERIFICATION' LIMIT 1",
    )!;
    const sources = db.get('SELECT count(*) AS count FROM se_sources');
    const id = f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, arm: 'B', repeatIndex: 0 });
    const work = f.core.stack.action.work('MODEL');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0]!.trainingExamples).toHaveLength(8);
    expect(f.requests[1]!.trainingExamples).toEqual([]);
    expect(f.requests[1]!.evidence).toHaveLength(1);
    const encoded = JSON.stringify(f.requests[1]);
    expect(encoded).not.toContain('generatorSeed');
    expect(encoded).not.toContain('expectedJson');
    expect(encoded).not.toContain('count_evidence');
    expect(encoded).not.toContain(item.case_id);
    expect(db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 1 });
    const temporary = db.get<{ temporary_method_json: string }>('SELECT temporary_method_json FROM ev_capability_trial_results WHERE execution_id = ?', id)!;
    expect(JSON.parse(temporary.temporary_method_json)).toMatchObject({ role: 'TASK_METHOD', specification: { title: 'Synthetic evidence count' } });
    expect(() =>
      db.run('UPDATE ev_capability_trial_results SET temporary_method_json = ? WHERE execution_id = ?', temporary.temporary_method_json, id),
    ).toThrow('CAPABILITY_TEMPORARY_METHOD_IMMUTABLE');
    await f.train();
    expect(db.get('SELECT state, method_kind, output_source_id FROM ac_executions WHERE execution_id = ?', id)).toEqual({
      state: 'SUCCEEDED',
      method_kind: 'TEMPORARY',
      output_source_id: null,
    });
    expect(
      JSON.parse(db.get<{ score_json: string }>('SELECT score_json FROM ev_capability_trial_results WHERE execution_id = ?', id)!.score_json),
    ).toMatchObject({ score: 0, tokens: 140 });
    expect(db.get('SELECT call_kind, state FROM ev_model_attempts WHERE action_execution_id = ?', id)).toEqual({
      call_kind: 'CAPABILITY_BUILD',
      state: 'COMPLETED',
    });
    expect(db.get('SELECT count(*) AS count FROM se_sources')).toEqual(sources);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('removes the frozen first compute step through Action and counts the resulting output-contract failure', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    const db = f.core.stack.db;
    const item = db.get<{ evaluation_id: string; case_id: string }>(
      "SELECT evaluation_id, case_id FROM ev_capability_cases WHERE split = 'VERIFICATION' LIMIT 1",
    )!;
    const id = f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, arm: 'ABLATION', repeatIndex: 0 });
    for (let step = 0; step < 2; step += 1) {
      const work = f.core.stack.action.work('MAINTENANCE');
      await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    }
    expect(db.get('SELECT state, failure_code FROM ac_executions WHERE execution_id = ?', id)).toEqual({ state: 'FAILED', failure_code: 'INVALID_OUTPUT' });
    expect(
      JSON.parse(db.get<{ score_json: string }>('SELECT score_json FROM ev_capability_trial_results WHERE execution_id = ?', id)!.score_json),
    ).toMatchObject({ score: 0, tokens: 0 });
    expect(f.requests).toHaveLength(1);
    expect(db.get('SELECT count(*) AS count FROM se_capability_output_receipts')).toEqual({ count: 0 });
  });

  it('parks one unsent B effect under the original daily quota and resumes the same consumed trial after the budget window', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    f.core.stack.evolution.configure({
      commandId: randomUUID(),
      expectedRevision: f.core.stack.evolution.summary().revision,
      mode: 'BOUNDED_AUTO',
      remoteAttemptBudget: 1,
    });
    const db = f.core.stack.db;
    const item = db.get<{ evaluation_id: string; case_id: string }>(
      "SELECT evaluation_id, case_id FROM ev_capability_cases WHERE split = 'VERIFICATION' LIMIT 1",
    )!;
    const id = f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, arm: 'B', repeatIndex: 0 });
    const work = f.core.stack.action.work('MODEL');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(db.get('SELECT state, step_cursor, failure_code, claim_token FROM ac_executions WHERE execution_id = ?', id)).toEqual({
      state: 'RUNNING',
      step_cursor: 0,
      failure_code: 'WAIT_NEXT_DAY',
      claim_token: null,
    });
    expect(f.requests).toHaveLength(1);
    expect(db.get('SELECT count(*) AS count FROM ev_model_attempts WHERE action_execution_id = ?', id)).toEqual({ count: 0 });
    expect(work.claimDue(Date.now(), 1)).toEqual([]);
    for (let pause = 0; pause < 3; pause += 1) {
      db.run('UPDATE ac_executions SET due_at_ms = 0 WHERE execution_id = ?', id);
      await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
      expect(db.all('SELECT state, attempt_no FROM ac_execution_steps WHERE execution_id = ?', id)).toEqual([{ state: 'READY', attempt_no: 1 }]);
      expect(f.requests).toHaveLength(1);
    }
    const previousDay = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    db.run('UPDATE ev_programme SET budget_day = ?', previousDay);
    db.run('UPDATE ac_executions SET due_at_ms = 0 WHERE execution_id = ?', id);
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    await f.train();
    expect(db.get('SELECT state FROM ac_executions WHERE execution_id = ?', id)).toEqual({ state: 'SUCCEEDED' });
    expect(f.requests).toHaveLength(2);
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_results WHERE execution_id = ?', id)).toEqual({ count: 1 });
    expect(db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 1 });
  });
});
