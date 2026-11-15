import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { capabilityRuntimeFingerprint } from '../../../dist/adapters/capability-runtime/quickjs-runtime.js';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { syntheticLearningMethodBuild } from '../../test-support/learning-method-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { LearningMethodProtocolSchema, learningMethodSequence } from './learning-method-protocol.js';

// The synthetic scorer tests orchestration and consumer transitions, never L2/L3 benefit.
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
const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
type Fixture = Awaited<ReturnType<typeof startCapabilityLearningHttpFixture>>;

async function comparison(retryOld = false, initial = 8) {
  let requests = 0;
  const f = await startCapabilityLearningHttpFixture(
      roots,
      cores,
      async (request) => {
        if (requests++ < 3) return { kind: 'INSUFFICIENT_INPUT', reason: 'No comparable observations.', question: 'Which windows and units are comparable?' };
        const correct =
          (request.trainingExamples.length > 0 || request.revisionFeedback?.trainingResults.length === 8) &&
          (!retryOld || request.producerInputJson !== undefined || request.revisionFeedback !== undefined);
        return syntheticCapabilityBuild(correct ? undefined : 'function transform(input) { return {count:0,aliases:["e0"]}; }');
      },
      undefined,
      async () => syntheticLearningMethodBuild(),
    ),
    db = f.core.stack.db;
  for (let index = 0; index < 3; index++) {
    await f.learn(await f.create());
    await f.generate();
  }
  const configure = (remoteAttemptBudget: number) =>
    f.core.stack.evolution.configure({
      commandId: randomUUID(),
      expectedRevision: f.core.stack.evolution.summary().revision,
      mode: 'BOUNDED_AUTO',
      remoteAttemptBudget,
    });
  configure(initial);
  const goal = await f.create([], undefined, 'Improve input checks and candidate construction using the independent settled learning attempts.');
  const accepted = await f.post('/api/v1/improvements/capability-learning-attempts', {
    requestId: randomUUID(),
    evaluationWindowDays: initial === 4 ? 1000 : 2000,
    target: {
      kind: 'LEARNING_METHOD',
      problemId: goal.problemId,
      goalEvidenceRefs: [{ sourceId: goal.goalSourceId, sourceRevisionId: goal.goalSourceRevisionId, evidenceSpanId: goal.goalEvidenceSpanId }],
    },
  });
  expect(accepted.status, accepted.body).toBe(202);
  const id = (JSON.parse(accepted.body) as { learningAttemptId: string }).learningAttemptId;
  if (initial === 4) configure(20);
  await f.generate();
  const outer = db.get<{ evaluation_id: string; candidate_id: string }>(
      'SELECT evaluation_id,candidate_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      id,
    )!,
    protocol = LearningMethodProtocolSchema.parse(
      JSON.parse(
        db.get<{ execution_binding_json: string }>('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id = ?', outer.evaluation_id)!
          .execution_binding_json,
      ).learningMethodProtocol,
    );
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
  return { f, id, outer, protocol };
}

async function tick(f: Fixture) {
  const work = f.core.stack.capabilityEvaluationWork,
    parent = work.claimDue(Date.now(), 1)[0];
  if (parent !== undefined) await work.executeClaim(parent, new AbortController().signal);
  const build = f.core.stack.capabilityLearning,
    buildClaim = build.claimDue(Date.now(), 1)[0];
  if (buildClaim !== undefined) {
    try {
      await build.executeClaim(buildClaim, new AbortController().signal);
    } catch (error) {
      console.error('SYNTHETIC_LEARNING_BUILD_ERROR', error);
      build.failClaim(buildClaim, { errorCode: error instanceof Error ? error.message : 'TEST_FAILURE' });
      if (!(error instanceof Error) || !/EVOLUTION_.*BUDGET/u.test(error.message)) throw error;
    }
  }
  for (const lane of ['MODEL', 'MAINTENANCE'] as const) {
    const actions = f.core.stack.action.work(lane),
      claim = actions.claimDue(Date.now(), 1)[0];
    if (claim === undefined) continue;
    try {
      await actions.executeClaim(claim, new AbortController().signal);
    } catch (error) {
      actions.failClaim(claim, { errorCode: error instanceof Error ? error.message : 'TEST_FAILURE' });
      if (!(error instanceof Error) || !/EVOLUTION_.*BUDGET/u.test(error.message)) throw error;
    }
  }
  const db = f.core.stack.db;
  if (
    db.get("SELECT 1 FROM ac_executions WHERE failure_code = 'WAIT_NEXT_DAY'") !== undefined ||
    db.get("SELECT 1 FROM ev_work WHERE wait_reason = 'WAIT_NEXT_DAY'") !== undefined
  ) {
    // Simulate the next quota day while keeping all physical fee rows. This is no natural-day receipt.
    db.run('UPDATE ev_programme SET budget_day = ?', new Date(Date.now() - 86400000).toISOString().slice(0, 10));
    db.run("UPDATE ac_executions SET due_at_ms = 0,failure_code = NULL WHERE failure_code = 'WAIT_NEXT_DAY'");
    db.run("UPDATE ev_work SET next_due_at_ms = 0,wait_reason = NULL WHERE wait_reason = 'WAIT_NEXT_DAY'");
  }
}

function occupySlots(f: Fixture, outerId: string, free: number) {
  const ids: string[] = [],
    db = f.core.stack.db;
  while (db.get<{ n: number }>("SELECT 100-count(*) AS n FROM ev_evaluations WHERE retention_class='MATERIALIZED'")!.n > free) {
    const id = randomUUID();
    ids.push(id);
    db.run(
      `INSERT INTO ev_evaluations (evaluation_id,programme_id,mode,intent,target,state,metric_version,valid_until_ms,
      restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
      SELECT ?,programme_id,'OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','NO_CANDIDATE','SYNTHETIC_SLOT',valid_until_ms,
      restore_epoch,'{}','{}','{}',created_at_ms,updated_at_ms FROM ev_evaluations WHERE evaluation_id=?`,
      id,
      outerId,
    );
  }
  return ids;
}

async function verifyComparison(initial: number) {
  const { f, id, outer, protocol } = await comparison(true, initial),
    db = f.core.stack.db;
  const frozen = db.get<{ execution_binding_json: string }>(
    'SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id = ?',
    outer.evaluation_id,
  )!.execution_binding_json;
  expect(protocol.budget.evidenceAvailability).toBe(initial === 4 ? 'EVIDENCE_UNAVAILABLE' : 'AVAILABLE');
  const sourceCount = db.get('SELECT count(*) AS count FROM se_sources');
  const configure = (remoteAttemptBudget: number) =>
    f.core.stack.evolution.configure({
      commandId: randomUUID(),
      expectedRevision: f.core.stack.evolution.summary().revision,
      mode: 'BOUNDED_AUTO',
      remoteAttemptBudget,
    });
  const foreign: string[] = [];
  let lastCount = 0,
    resumedMidway = false,
    pureEndpoint = false;
  for (let quantum = 0; quantum < 18000; quantum++) {
    if (
      initial === 4 &&
      lastCount === 1 &&
      !resumedMidway &&
      db.get(
        `SELECT 1 FROM ev_learning_attempts AS learning
      JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id=learning.evaluation_id
      WHERE learning.orchestrator_evaluation_id=? AND evaluation.state='PASS'`,
        outer.evaluation_id,
      )
    ) {
      const fees = db.all('SELECT * FROM ev_model_attempts ORDER BY attempt_id');
      configure(4);
      const work = f.core.stack.capabilityEvaluationWork,
        claim = work.claimDue(Date.now(), 1)[0]!;
      await work.executeClaim(claim, new AbortController().signal);
      expect(db.get('SELECT state FROM ev_work WHERE work_id=?', claim.workId)).toEqual({ state: 'PENDING' });
      foreign.push(...occupySlots(f, outer.evaluation_id, 86));
      configure(20);
      await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
      expect(db.get('SELECT wait_reason FROM ev_work WHERE work_id=?', claim.workId)).toEqual({ wait_reason: 'BUDGET_CONFIGURATION_REQUIRED' });
      // One completed root needs only 87 future slots, including maximum retries of all uncreated roots.
      db.run("UPDATE ev_evaluations SET state='INVALIDATED',retention_class='IDENTITY_ONLY' WHERE evaluation_id=?", foreign.pop()!);
      configure(20);
      expect(db.all('SELECT * FROM ev_model_attempts ORDER BY attempt_id')).toEqual(fees);
      resumedMidway = true;
    }
    if (
      initial === 4 &&
      lastCount === 30 &&
      !pureEndpoint &&
      !db.get(
        `SELECT 1 FROM ev_learning_attempts AS learning
      JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id=learning.evaluation_id
      WHERE learning.orchestrator_evaluation_id=? AND evaluation.state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT')`,
        outer.evaluation_id,
      )
    ) {
      configure(0);
      foreign.push(...occupySlots(f, outer.evaluation_id, 0));
      pureEndpoint = true;
    }
    await tick(f);
    const count = db.get<{ count: number }>(
      `SELECT count(DISTINCT root_learning_attempt_id) AS count
        FROM ev_learning_attempts WHERE orchestrator_evaluation_id = ?`,
      outer.evaluation_id,
    )!.count;
    if (count !== lastCount) {
      console.info('SYNTHETIC_L3_ROOT_PROGRESS', count);
      lastCount = count;
    }
    const state = db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', outer.evaluation_id)!.state;
    if (!['QUEUED', 'RUNNING'].includes(state)) break;
  }
  const result = db.get<{ state: string; result_json: string }>('SELECT state,result_json FROM ev_evaluations WHERE evaluation_id = ?', outer.evaluation_id)!;
  expect(result.state, result.result_json).toBe('PASS');
  if (initial === 4) {
    expect(resumedMidway).toBe(true);
    expect(pureEndpoint).toBe(true);
  }
  expect(JSON.parse(result.result_json)).toMatchObject({
    state: 'QUALIFIED',
    metrics: { completedAttempts: 24, independentGaps: 6, successGain: 0, reworkReduction: 1 },
  });
  const leaves = db.all<{ evaluationId: string; rootId: string; phase: 'TRAINING' | 'VERIFICATION'; ordinal: number; methodRef: string }>(
    `SELECT evaluation_id AS evaluationId,root_learning_attempt_id AS rootId,comparison_phase AS phase,comparison_ordinal AS ordinal,
      method_ref_json AS methodRef FROM ev_learning_attempts WHERE orchestrator_evaluation_id = ?
      AND NOT EXISTS (SELECT 1 FROM ev_learning_attempts AS next WHERE next.retry_of_learning_attempt_id = ev_learning_attempts.learning_attempt_id)
      ORDER BY comparison_phase,comparison_ordinal`,
    outer.evaluation_id,
  );
  expect(leaves.filter((row) => row.phase === 'TRAINING')).toHaveLength(6);
  expect(leaves.filter((row) => row.phase === 'VERIFICATION')).toHaveLength(24);
  expect(new Set(leaves.map((row) => row.rootId)).size).toBe(30);
  for (const leaf of leaves) {
    const step = learningMethodSequence(protocol, leaf.phase)[leaf.ordinal]!;
    expect(JSON.parse(leaf.methodRef).kind).toBe(step.arm === 'OLD' ? 'BUILTIN_LEARNER' : 'LEARNED');
    const cases = db.all<{ split: string; count: number }>(
      'SELECT split,count(*) AS count FROM ev_capability_cases WHERE evaluation_id = ? GROUP BY split ORDER BY split',
      leaf.evaluationId,
    );
    expect(cases).toEqual([
      { split: 'CONFIRMATION', count: 10 },
      { split: 'TRAINING', count: 8 },
      { split: 'VERIFICATION', count: 20 },
    ]);
    expect(db.get<{ result_json: string }>('SELECT result_json FROM ev_evaluations WHERE evaluation_id = ?', leaf.evaluationId)!.result_json).toContain(
      leaf.phase === 'TRAINING' ? 'TRAINING_ONLY' : 'QUALIFIED',
    );
    const library = db.get<{ protocol_json: string }>(
      'SELECT protocol_json FROM ev_capability_protocols WHERE evaluation_id = ?',
      leaf.evaluationId,
    )!.protocol_json;
    expect(JSON.parse(library).initialLibrary).toEqual([]);
  }
  expect(db.get('SELECT count(*) AS count FROM se_sources')).toEqual(sourceCount);
  expect(db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 0 });
  expect(db.get("SELECT count(*) AS count FROM ev_work WHERE state = 'CLAIMED'")).toEqual({ count: 0 });
  expect(
    (await f.read(id)).learningMethod,
    JSON.stringify({
      frozenRuntime: protocol.runtimeDigest,
      currentRuntime: capabilityRuntimeFingerprint(),
      frozenSchema: protocol.schemaVersion,
      currentSchema: db.get('SELECT schema_version FROM sl_schema_metadata'),
      budget: protocol.budget,
    }),
  ).toMatchObject({
    state: 'QUALIFIED',
    completedTrainingAttempts: 6,
    completedAttempts: 24,
    activation: { active: false, candidateId: outer.candidate_id },
  });
  const activated = await f.post(`/api/v1/improvements/learning-methods/${outer.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: outer.evaluation_id,
    expectedSlotRevision: 0,
  });
  expect(activated.status, activated.body).toBe(200);
  for (const foreignId of foreign) db.run("UPDATE ev_evaluations SET state='INVALIDATED',retention_class='IDENTITY_ONLY' WHERE evaluation_id=?", foreignId);
  configure(initial === 4 ? 20 : initial);
  const next = await f.learn(await f.create());
  expect(next.attempt.methodRef).toMatchObject({ kind: 'LEARNED', capabilityRevisionId: outer.candidate_id });
  const rollback = { commandId: randomUUID(), expectedSlotRevision: 1 },
    rolled = await f.post('/api/v1/improvements/learning-methods/rollback', rollback);
  expect(rolled.status, rolled.body).toBe(200);
  expect(JSON.parse(rolled.body)).toMatchObject({ slotRevision: 2, currentMethod: { kind: 'BUILTIN_LEARNER' } });
  expect((await f.post('/api/v1/improvements/learning-methods/rollback', rollback)).body).toBe(rolled.body);
  expect((await f.read(next.attempt.learningAttemptId)).methodRef).toEqual(next.attempt.methodRef);
  expect(
    db.get<{ execution_binding_json: string }>('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id = ?', outer.evaluation_id)!
      .execution_binding_json,
  ).toBe(frozen);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
}

it(
  'MOCK_SCORER_ENGINEERING_ONLY: completes six training leaves and the fixed 24 independent L2 comparisons through EV and Action',
  () => verifyComparison(8),
  process.platform === 'win32' ? 900000 : 600000,
);
it(
  'MOCK_SCORER_ENGINEERING_ONLY: resumes frozen daily4 at20 through all6 training and24 comparisons, activation and rollback',
  () => verifyComparison(4),
  process.platform === 'win32' ? 900000 : 600000,
);

it('M10: excludes an actual earlier comparison asset from the next leaf producer despite a hostile current slot', async () => {
  const { f, outer } = await comparison(),
    db = f.core.stack.db;
  for (let quantum = 0; quantum < 250; quantum++) {
    await tick(f);
    if (
      db.get(
        `SELECT 1 FROM ev_learning_attempts AS learning JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
      WHERE learning.orchestrator_evaluation_id = ? AND learning.comparison_ordinal = 0 AND evaluation.state = 'PASS'`,
        outer.evaluation_id,
      )
    )
      break;
  }
  const asset = db.get<{ candidateId: string; evaluationId: string; capabilityId: string; programmeId: string }>(
    `SELECT learning.candidate_id AS candidateId,learning.evaluation_id AS evaluationId,body.capability_id AS capabilityId,
      learning.programme_id AS programmeId FROM ev_learning_attempts AS learning JOIN ev_capability_bodies AS body
      ON body.candidate_id = learning.candidate_id WHERE learning.orchestrator_evaluation_id = ? AND comparison_ordinal = 0`,
    outer.evaluation_id,
  )!;
  expect(asset).toBeDefined();
  expect(
    (
      await f.post(`/api/v1/improvements/capabilities/${asset.candidateId}/activate`, {
        commandId: randomUUID(),
        evaluationId: asset.evaluationId,
        expectedSlotRevision: 0,
        expectedUcChoiceRevision: 0,
      })
    ).status,
  ).toBe(409);
  // Hostile fixture state tests the protected lookup even when a prior experiment asset appears current.
  db.run(
    `INSERT INTO ev_policy_state (programme_id,slot_kind,slot_id,state,active_candidate_id,active_evaluation_id,
    active_authorization_id,updated_at_ms,owner_commit_refs_json) VALUES (?,'TASK_CAPABILITY',?,'ACTIVE',?,?,'hostile-fixture',?,'{}')`,
    asset.programmeId,
    asset.capabilityId,
    asset.candidateId,
    asset.evaluationId,
    Date.now(),
  );
  const before = f.requests.length;
  for (let quantum = 0; quantum < 100; quantum++) {
    await tick(f);
    if (f.requests.length > before) break;
  }
  expect(f.requests.length).toBeGreaterThan(before);
  expect(f.requests[before]!.availableCapabilities).toEqual([]);
  expect(JSON.stringify(f.requests[before])).not.toContain(asset.candidateId);
}, 30000);

it.each(['CANCEL', 'EXPIRE'] as const)(
  'stops the outer comparison and active leaf before another model effect after %s',
  async (kind) => {
    const { f, id, outer } = await comparison(),
      db = f.core.stack.db;
    const work = f.core.stack.capabilityEvaluationWork,
      claim = work.claimDue(Date.now(), 1)[0]!;
    await work.executeClaim(claim, new AbortController().signal);
    expect(
      db.get("SELECT count(*) AS count FROM ev_learning_attempts WHERE orchestrator_evaluation_id = ? AND state = 'BUILDING'", outer.evaluation_id),
    ).toEqual({ count: 1 });
    const sent = f.requests.length;
    if (kind === 'CANCEL') {
      const view = await f.read(id),
        result = await f.post(`/api/v1/improvements/capability-learning-attempts/${id}/cancel`, { expectedRevision: view.revision });
      expect(result.status, result.body).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({ state: 'CANCELLED', learningMethod: { state: 'CANCELLED', activation: null } });
    } else {
      db.run('UPDATE ev_evaluations SET valid_until_ms = 1 WHERE evaluation_id = ?', outer.evaluation_id);
      const expired = work.claimDue(Date.now(), 1)[0]!;
      expect(expired).toBeDefined();
      await work.executeClaim(expired, new AbortController().signal);
    }
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(f.requests).toHaveLength(sent);
    expect(db.get('SELECT state FROM ev_policy_state WHERE slot_kind = ?', 'LEARNING_METHOD')).toEqual({ state: 'BASELINE' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  20000,
);
