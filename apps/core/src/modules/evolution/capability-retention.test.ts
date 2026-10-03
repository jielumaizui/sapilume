import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import { EvolutionConfiguration } from './evolution-configuration.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
function repository(core: RunningCore) {
  return new SqliteEvolutionRepository(core.stack.db, new EvolutionConfiguration(new SqliteConfigurationRepository(core.stack.db)), core.stack.sourceEvidence);
}
function hiddenTrial(core: RunningCore) {
  const item = core.stack.db.get<{ evaluation_id: string; case_id: string }>(
    `SELECT evaluation_id,case_id FROM ev_capability_cases WHERE split = 'VERIFICATION'
      AND consumption_state = 'UNSEEN' AND content_state = 'AVAILABLE' ORDER BY rowid DESC LIMIT 1`,
  )!;
  return core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, arm: 'B', repeatIndex: 0 });
}

describe.runIf(capabilityRuntimePlatformSupported)('capability content retention at the original owners', () => {
  it('clears an expired real private method and trial without changing settled fees or consumed identity', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores),
      core = f.core,
      db = core.stack.db;
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    await f.train();
    const executionId = hiddenTrial(core),
      work = core.stack.action.work('MODEL');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    await f.train();
    const fees = db.all('SELECT attempt_id,state,input_tokens,output_tokens FROM ev_model_attempts ORDER BY attempt_id');
    expect(db.get('SELECT temporary_method_json FROM ev_capability_trial_results WHERE execution_id = ?', executionId)).not.toEqual({
      temporary_method_json: null,
    });
    expect(() => db.run('UPDATE ev_capability_trial_results SET score_json = \'{"score":1}\' WHERE execution_id = ?', executionId)).toThrow(
      'CAPABILITY_TRIAL_SETTLEMENT_IMMUTABLE',
    );
    db.run('UPDATE ev_evaluations SET valid_until_ms = 1');
    for (let quantum = 0; quantum < 8; quantum += 1) core.stack.capabilityLearning.claimDue(Date.now(), 1);
    expect(core.stack.capabilityLearning.read(attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', preview: null });
    expect(db.get('SELECT temporary_method_json,result_json,score_json FROM ev_capability_trial_results WHERE execution_id = ?', executionId)).toEqual({
      temporary_method_json: null,
      result_json: null,
      score_json: null,
    });
    expect(db.get('SELECT content_state,protocol_json FROM ev_capability_protocols')).toEqual({ content_state: 'CLEARED', protocol_json: null });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE consumption_state = 'CONSUMED'")).toEqual({ count: 1 });
    expect(db.get('SELECT count(*) AS count FROM ev_training_artifacts')).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_artifacts')).toEqual({ count: 0 });
    expect(db.all('SELECT attempt_id,state,input_tokens,output_tokens FROM ev_model_attempts ORDER BY attempt_id')).toEqual(fees);
    expect(() => db.run("UPDATE ev_capability_trial_results SET result_json = '{}' WHERE execution_id = ?", executionId)).toThrow(
      'CAPABILITY_TRIAL_SETTLEMENT_IMMUTABLE',
    );
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('pins a predecessor while its real repair is pending, then reclaims its body after the successor has generated', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () =>
      f.requests.length === 1 ? syntheticCapabilityBuild('function transform(input) { return {count:"wrong",aliases:[]}; }') : syntheticCapabilityBuild(),
    );
    const core = f.core,
      db = core.stack.db,
      repo = repository(core);
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    const first = db.get<{ candidate_id: string; evaluation_id: string }>(
      'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      attempt.learningAttemptId,
    )!;
    expect(core.stack.capabilityLearning.read(attempt.learningAttemptId)).toMatchObject({ state: 'BUILDING' });
    expect(repo.reclaimEvaluationHistoryQuantum(100, true)).toBe('BLOCKED');
    expect(db.get('SELECT content_state FROM ev_capability_bodies WHERE candidate_id = ?', first.candidate_id)).toEqual({ content_state: 'AVAILABLE' });
    await f.generate();
    await f.train();
    for (let quantum = 0; quantum < 8; quantum += 1) if (repo.reclaimEvaluationHistoryQuantum(100, true) !== 'PROGRESS') break;
    expect(db.get('SELECT retention_class FROM ev_evaluations WHERE evaluation_id = ?', first.evaluation_id)).toEqual({ retention_class: 'IDENTITY_ONLY' });
    expect(db.get('SELECT content_state FROM ev_capability_bodies WHERE candidate_id = ?', first.candidate_id)).toEqual({ content_state: 'CLEARED' });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_bodies WHERE content_state = 'AVAILABLE'")).toEqual({ count: 1 });
    expect(db.get('SELECT count(*) AS count FROM ev_candidates')).toEqual({ count: 2 });
    expect(db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 2 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps creating actual generated bodies beyond 100 histories while rejecting full capacity without partial authority', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores),
      core = f.core,
      db = core.stack.db,
      repo = repository(core);
    const base = Date.now();
    let now = base;
    // Simulated UTC quota days prove maintenance mechanics, not natural-day or real-provider evidence.
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (let ordinal = 0; ordinal < 111; ordinal += 1) {
      now = base + Math.floor(ordinal / 8) * 86_400_000;
      const problem = core.stack.capabilityCommands.createProblem('WORKSHOP', {
        requestId: randomUUID(),
        question: `Synthetic retention task ${ordinal}`,
        sourceRefs: [],
      });
      const command = {
        requestId: randomUUID(),
        evaluationWindowDays: 30,
        target: {
          kind: 'USER_REQUEST' as const,
          problemId: problem.problemId,
          goalEvidenceRefs: [{ sourceId: problem.goalSourceId!, sourceRevisionId: problem.goalSourceRevisionId!, evidenceSpanId: problem.goalEvidenceSpanId! }],
        },
      };
      if (db.get<{ count: number }>("SELECT count(*) AS count FROM ev_evaluations WHERE retention_class = 'MATERIALIZED'")!.count === 100) {
        const authority = db.get('SELECT count(*) AS count FROM dl_data_use_grants');
        expect(() => core.stack.capabilityLearning.accept('WORKSHOP', command)).toThrow('EVOLUTION_EVALUATION_CAPACITY');
        expect(db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(authority);
        for (let quantum = 0; quantum < 12; quantum += 1) if (repo.reclaimEvaluationHistoryQuantum(25) === 'SPACE') break;
      }
      const accepted = core.stack.capabilityLearning.accept('WORKSHOP', command);
      await f.generate();
      await f.train();
      hiddenTrial(core);
      core.stack.capabilityLearning.cancel(accepted.learningAttemptId, core.stack.capabilityLearning.read(accepted.learningAttemptId)!.revision);
    }
    for (let quantum = 0; quantum < 1000; quantum += 1)
      if (repo.reclaimEvaluationHistoryQuantum(100, true) !== 'PROGRESS') {
        if (db.get<{ count: number }>("SELECT count(*) AS count FROM ev_evaluations WHERE retention_class = 'MATERIALIZED'")!.count === 0) break;
      }
    expect(f.requests).toHaveLength(111);
    expect(db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 111 });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_results')).toEqual({ count: 111 });
    expect(db.get("SELECT count(*) AS count FROM ev_evaluations WHERE retention_class = 'IDENTITY_ONLY'")).toEqual({ count: 111 });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE consumption_state = 'CONSUMED'")).toEqual({ count: 111 });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 111 });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_bodies WHERE manifest_json IS NOT NULL')).toEqual({ count: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  }, 120_000);
});
