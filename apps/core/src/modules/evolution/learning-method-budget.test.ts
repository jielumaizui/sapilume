import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import { EvolutionConfiguration } from './evolution-configuration.js';
import { LearningMethodProtocolSchema } from './learning-method-protocol.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import type { startCore } from '../../composition/root.js';
import { AutonomyPolicy } from '../user-control/autonomy-policy.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../user-control/autonomy-envelope.js';
import { afterEach, it, expect, vi } from 'vitest';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { syntheticLearningMethodBuild } from '../../test-support/learning-method-fixture.js';
import type { RunningCore } from '../../composition/root.js';
const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cores.splice(0)) await c.close();
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
async function prepare(initial = 20, build: () => Promise<unknown> = async () => syntheticCapabilityBuild(), windowDays = 1000) {
  let builds = 0;
  const f = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () =>
      ++builds <= 3 ? { kind: 'INSUFFICIENT_INPUT', reason: 'No comparable observations.', question: 'Which windows and units are comparable?' } : build(),
    undefined,
    async () => syntheticLearningMethodBuild(),
  );
  const configure = (remoteAttemptBudget: number) =>
    f.core.stack.evolution.configure({
      commandId: randomUUID(),
      expectedRevision: f.core.stack.evolution.summary().revision,
      mode: 'BOUNDED_AUTO',
      remoteAttemptBudget,
    });
  for (let i = 0; i < 3; i++) {
    await f.learn(await f.create());
    await f.generate();
  }
  configure(initial);
  const goal = await f.create([], undefined, 'Improve the executable input check using previous independent learning attempts.');
  const response = await f.post('/api/v1/improvements/capability-learning-attempts', {
    requestId: randomUUID(),
    evaluationWindowDays: windowDays,
    target: {
      kind: 'LEARNING_METHOD',
      problemId: goal.problemId,
      goalEvidenceRefs: [{ sourceId: goal.goalSourceId, sourceRevisionId: goal.goalSourceRevisionId, evidenceSpanId: goal.goalEvidenceSpanId }],
    },
  });
  expect(response.status, response.body).toBe(202);
  const id = JSON.parse(response.body).learningAttemptId,
    db = f.core.stack.db;
  const outer = db.get<{ evaluation_id: string }>('SELECT evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id=?', id)!.evaluation_id;
  const frozen = db.get<{ execution_binding_json: string }>(
    'SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id=?',
    outer,
  )!.execution_binding_json;
  const protocol = LearningMethodProtocolSchema.parse(JSON.parse(frozen).learningMethodProtocol);
  expect(protocol.budget.dailyModelCalls).toBe(initial);
  expect(protocol.budget.availableEvaluationSlots).toBeGreaterThanOrEqual(91);
  expect(protocol.budget.evidenceAvailability).toBe(initial === 4 ? 'EVIDENCE_UNAVAILABLE' : 'AVAILABLE');
  expect(Math.ceil(protocol.budget.maxModelCalls / 20)).toBeLessThan(windowDays);
  await f.generate();
  const repository = new SqliteEvolutionRepository(db, new EvolutionConfiguration(new SqliteConfigurationRepository(db)), f.core.stack.sourceEvidence);
  const work = f.core.stack.capabilityEvaluationWork;
  const execute = async () => {
    const claim = work.claimDue(Date.now(), 1)[0];
    expect(claim).toBeDefined();
    await work.executeClaim(claim!, new AbortController().signal);
    return claim!;
  };
  return { f, id, db, outer, frozen, protocol, repository, work, configure, execute };
}

it.each([4, 20])(
  'EVS02 real L3 producer frozen daily %s then raised/current20 before execution',
  async (initial) => {
    const c = await prepare(initial);
    c.configure(20);
    await c.execute();
    expect(c.db.get('SELECT state,result_json FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ state: 'QUEUED', result_json: null });
    expect(c.db.get('SELECT COUNT(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 1 });
    expect(await c.f.read(c.id)).toMatchObject({ state: 'TRAINING', qualification: 'UNQUALIFIED' });
    expect(c.db.get('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ execution_binding_json: c.frozen });
    expect(c.db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30000,
);

type Context = Awaited<ReturnType<typeof prepare>>;
function waitRow(c: Context) {
  return c.db.get<{ state: string; wait_reason: string | null; next_due_at_ms: number; claim_token: string | null }>(
    'SELECT state,wait_reason,next_due_at_ms,claim_token FROM ev_work WHERE evaluation_id=?',
    c.outer,
  )!;
}

it('retains the frozen model effect envelope and its649-call planning weight while current daily budget changes', async () => {
  const c = await prepare(20, async () => syntheticCapabilityBuild(), 3650);
  expect(c.protocol).toMatchObject({ effectEnvelope: 'BOUNDED_MODEL', budget: { maxModelCalls: 1 + 6 * 3 + 24 * 3 * 649 } });
  // Advance the synthetic quota day so this checks remaining capacity, not an already exhausted daily bucket.
  c.db.run('UPDATE ev_programme SET budget_day=?', new Date(Date.now() - 86400000).toISOString().slice(0, 10));
  c.configure(4);
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const previous = await c.execute();
  expect(waitRow(c)).toMatchObject({ state: 'PENDING', wait_reason: 'BUDGET_CONFIGURATION_REQUIRED', next_due_at_ms: now + 60000 });
  expect(c.db.get('SELECT COUNT(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 0 });
  c.configure(20);
  const resumed = await c.execute();
  expect(resumed.workId).toBe(previous.workId);
  expect(c.db.get('SELECT COUNT(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 1 });
  expect(c.f.learnerRequests).toHaveLength(1);
  expect(c.db.get('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ execution_binding_json: c.frozen });
  expect(c.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30000);

function fillSlots(c: Context, free: number) {
  const ids: string[] = [];
  while (c.repository.availableEvaluationSlots() > free) {
    const id = randomUUID();
    ids.push(id);
    c.db.run(
      `INSERT INTO ev_evaluations (evaluation_id,programme_id,mode,intent,target,state,metric_version,valid_until_ms,
      restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
      SELECT ?,programme_id,'OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','NO_CANDIDATE','SYNTHETIC_SLOT',valid_until_ms,
      restore_epoch,'{}','{}','{}',created_at_ms,updated_at_ms FROM ev_evaluations WHERE evaluation_id=?`,
      id,
      c.outer,
    );
  }
  return ids;
}
function configureEnvelope(c: Context, overrides: { dailyModelCalls?: number; dailyTokens?: number; dailyComputeMs?: number }) {
  const policy = new AutonomyPolicy(new SqliteConfigurationRepository(c.db));
  policy.configure({
    mode: 'BOUNDED_AUTO',
    expectedRevision: policy.readEffective().revision,
    envelope: {
      version: 'autonomy-envelope-v1',
      sourceScope: { kind: 'ALL_CURRENT_AND_FUTURE' },
      agentRegistrationIds: [],
      models: [{ role: 'LLM', profileId: c.f.active.profileId, generation: c.f.active.generation, purposes: ['CAPABILITY_BUILD', 'PROBLEM_ANALYSIS'] }],
      capabilityLearning: true,
      useQualifiedCapabilities: true,
      automaticActivation: false,
      publicSearchAuthorization: null,
      ...AUTONOMY_RECOMMENDED_BUDGET,
      ...overrides,
    },
  });
  c.configure(20);
}

it.each([4, 0])(
  'persists bounded outer wait at current daily %s and wakes the same work on configuration',
  async (daily) => {
    const c = await prepare();
    c.configure(daily);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const stale = await c.execute(),
      wait = waitRow(c);
    expect(wait).toEqual({
      state: 'PENDING',
      wait_reason: daily === 4 ? 'WAIT_NEXT_DAY' : 'BUDGET_CONFIGURATION_REQUIRED',
      next_due_at_ms: daily === 4 ? Date.parse(new Date(now).toISOString().slice(0, 10) + 'T00:00:00.000Z') + 86400000 : now + 60000,
      claim_token: null,
    });
    expect(c.work.claimDue(now, 1)).toEqual([]);
    expect(await c.f.read(c.id)).toMatchObject({ learningMethod: { budgetWait: true, minimumDays: c.protocol.budget.minimumDays } });
    c.configure(20);
    const current = c.work.claimDue(now, 1)[0]!;
    expect(current.workId).toBe(stale.workId);
    c.repository.releaseCapabilityEvaluation(stale, { reason: 'BUDGET_CONFIGURATION_REQUIRED', nextDueAtMs: now + 50000 });
    expect(waitRow(c)).toMatchObject({ state: 'CLAIMED', claim_token: current.claimToken });
    expect(() => c.work.executeClaim(stale, new AbortController().signal)).toThrow('CAPABILITY_EVALUATION_CLAIM_STALE');
    await c.work.executeClaim(current, new AbortController().signal);
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 1 });
    expect(c.db.get('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ execution_binding_json: c.frozen });
  },
  30000,
);

it('uses effective envelope8 despite payload20 and permits claim-time increase without a second build', async () => {
  const c = await prepare(4);
  configureEnvelope(c, { dailyModelCalls: 8 });
  expect(c.f.core.stack.evolution.summary().remoteAttemptBudget).toBe(8);
  await c.execute();
  expect(waitRow(c).wait_reason).toBe('BUDGET_CONFIGURATION_REQUIRED');
  configureEnvelope(c, { dailyModelCalls: 20 });
  const claim = c.work.claimDue(Date.now(), 1)[0]!;
  c.configure(20);
  await c.work.executeClaim(claim, new AbortController().signal);
  expect(c.f.learnerRequests).toHaveLength(1);
  expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 1 });
}, 30000);

it.each([89, 90])(
  'requires only future90 evaluation slots after outer allocation, available %s',
  async (free) => {
    const c = await prepare();
    fillSlots(c, free);
    await c.execute();
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: free === 90 ? 1 : 0 });
    expect(waitRow(c).wait_reason).toBe(free === 90 ? null : 'BUDGET_CONFIGURATION_REQUIRED');
    expect(c.db.get('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ execution_binding_json: c.frozen });
  },
  30000,
);

it.each([0, 2])(
  'retains the actual/future UTC model bucket at offset %s and does not hot-loop',
  async (offset) => {
    const c = await prepare(),
      now = Date.now(),
      day = new Date(now + offset * 86400000).toISOString().slice(0, 10);
    vi.spyOn(Date, 'now').mockReturnValue(now);
    c.db.run('UPDATE ev_programme SET budget_day=?,budget_attempts=20', day);
    await c.execute();
    const due = Date.parse(day + 'T00:00:00.000Z') + 86400000;
    expect(waitRow(c)).toMatchObject({ state: 'PENDING', wait_reason: 'WAIT_NEXT_DAY', next_due_at_ms: due });
    expect(c.work.claimDue(due - 1, 1)).toEqual([]);
    vi.mocked(Date.now).mockReturnValue(due);
    await c.execute();
    expect(c.f.learnerRequests).toHaveLength(1);
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 1 });
  },
  30000,
);

it.each(['UNKNOWN', 'EXPIRED', 'RUNTIME', 'SCHEMA'] as const)(
  'checks %s before temporary resource waiting',
  async (change) => {
    const c = await prepare();
    c.configure(0);
    if (change === 'UNKNOWN')
      c.db.run(
        `UPDATE ev_model_attempts SET input_tokens=NULL WHERE work_id IN
    (SELECT work_id FROM ev_work WHERE learning_attempt_id=?)`,
        c.id,
      );
    if (change === 'EXPIRED') vi.spyOn(Date, 'now').mockReturnValue(c.protocol.validUntilMs + 1);
    // Inject a changed runtime dependency in the real owner; keep the protected protocol immutable.
    if (change === 'RUNTIME') c.work['learningMethods']['dependencies'].runtimeDigest = 'f'.repeat(64);
    if (change === 'SCHEMA') c.db.run('UPDATE sl_schema_metadata SET schema_version=schema_version+1 WHERE metadata_id=1');
    await c.execute();
    expect(c.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({
      state: change === 'UNKNOWN' ? 'INSUFFICIENT' : 'INVALIDATED',
    });
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 0 });
  },
  30000,
);

it.each(['ZERO_TOKEN', 'UNKNOWN_DAY_TOKEN', 'COMPUTE_ZERO'] as const)(
  'keeps %s at its original resource owner',
  async (change) => {
    const c = await prepare();
    configureEnvelope(c, { dailyModelCalls: 20, dailyTokens: change === 'ZERO_TOKEN' ? 0 : 4000, dailyComputeMs: change === 'COMPUTE_ZERO' ? 0 : 60000 });
    if (change === 'UNKNOWN_DAY_TOKEN') c.db.run('UPDATE ev_programme SET budget_tokens=NULL,budget_day=?', new Date().toISOString().slice(0, 10));
    await c.execute();
    expect(waitRow(c).wait_reason).toBe(change === 'ZERO_TOKEN' ? 'BUDGET_CONFIGURATION_REQUIRED' : change === 'UNKNOWN_DAY_TOKEN' ? 'WAIT_NEXT_DAY' : null);
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({
      n: change === 'COMPUTE_ZERO' ? 1 : 0,
    });
  },
  30000,
);

it('reopens a waiting real Core and resumes one existing outer after configuration', async () => {
  const c = await prepare(4);
  await c.execute();
  const before = waitRow(c),
    root = roots.at(-1)!;
  await c.f.core.close();
  cores.splice(cores.indexOf(c.f.core), 1);
  const productionStart = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
  const reopened = await productionStart({
    dataDir: join(root, 'data'),
    uiDir: join(root, 'ui'),
    platform: c.f.platform,
    port: await freePort(),
    autoOpen: false,
    modelTransport: c.f.transport,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(reopened);
  await reopened.stack.stopBackgroundWork();
  expect(reopened.stack.db.get('SELECT state,wait_reason,next_due_at_ms,claim_token FROM ev_work WHERE evaluation_id=?', c.outer)).toEqual(before);
  reopened.stack.evolution.configure({
    commandId: randomUUID(),
    expectedRevision: reopened.stack.evolution.summary().revision,
    mode: 'BOUNDED_AUTO',
    remoteAttemptBudget: 20,
  });
  await reopened.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  expect(reopened.stack.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 1 });
  expect(c.f.learnerRequests).toHaveLength(1);
  expect(reopened.stack.db.get('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({
    execution_binding_json: c.frozen,
  });
}, 30000);

it('settles expiry crossed during resource reads as INVALIDATED through the real runner', async () => {
  const c = await prepare();
  c.configure(0);
  let now = c.protocol.validUntilMs - 1;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const get = c.db.get.bind(c.db);
  vi.spyOn(c.db, 'get').mockImplementation((...args: Parameters<typeof c.db.get>) => {
    const result = get(...args);
    if (args[0].includes('COALESCE(SUM(COALESCE(step.compute_elapsed_ms')) now = c.protocol.validUntilMs;
    return result;
  });
  await c.f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  expect(c.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ state: 'INVALIDATED' });
  expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 0 });
  expect(waitRow(c).claim_token).toBeNull();
}, 30000);

it('persists a valid due that just expired and lets the next original runner invalidate it', async () => {
  const c = await prepare(),
    now = c.protocol.validUntilMs - 1;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const claim = c.work.claimDue(now, 1)[0]!;
  vi.mocked(Date.now).mockReturnValue(c.protocol.validUntilMs);
  expect(() =>
    c.repository.releaseCapabilityEvaluation(claim, { reason: 'BUDGET_CONFIGURATION_REQUIRED', nextDueAtMs: c.protocol.validUntilMs }),
  ).not.toThrow();
  expect(waitRow(c)).toMatchObject({ state: 'PENDING', next_due_at_ms: c.protocol.validUntilMs });
  await c.f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  expect(c.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ state: 'INVALIDATED' });
  expect(c.work.claimDue(Date.now(), 1)).toEqual([]);
}, 30000);

it.each(['FAIL_CLAIM', 'PRODUCER', 'ACTION', 'EVALUATION'] as const)(
  'preserves a known %s failure and fees when its L3 successor has no evaluation slot, then creates exactly one successor',
  async (entry) => {
    const expectedCode =
      entry === 'FAIL_CLAIM'
        ? 'MODEL_OUTPUT_INVALID'
        : entry === 'PRODUCER'
          ? 'CAPABILITY_PROBLEM_CLASS_MISMATCH'
          : entry === 'ACTION'
            ? 'INVALID_OUTPUT'
            : 'TRAINING_FAILED';
    const c = await prepare(20, async () => {
      if (entry === 'FAIL_CLAIM') return { kind: 'BUILT', specification: {} };
      const result = syntheticCapabilityBuild(
        entry === 'ACTION'
          ? 'function transform(input) { return undefined; }'
          : entry === 'EVALUATION'
            ? 'function transform(input) { return {count:0,aliases:["e0"]}; }'
            : undefined,
      );
      if (entry === 'PRODUCER') result.specification.problemClass = 'GENERAL';
      return result;
    });
    await c.execute();
    const child = c.db.get<{ learning_attempt_id: string; evaluation_id: string; gap_id: string }>(
      'SELECT learning_attempt_id,evaluation_id,gap_id FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?',
      c.outer,
    )!;
    const foreign = fillSlots(c, 0);
    expect(c.repository.availableEvaluationSlots()).toBe(0);
    // The ordinary runner must preserve a physically completed bad model response before failClaim asks for a successor.
    await c.f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    for (
      let quantum = 0;
      quantum < 120 &&
      c.db.get<{ state: string }>('SELECT state FROM ev_learning_attempts WHERE learning_attempt_id=?', child.learning_attempt_id)!.state !== 'FAILED';
      quantum++
    ) {
      const evaluation = c.work.claimDue(Date.now(), 1)[0];
      if (evaluation !== undefined) await c.work.executeClaim(evaluation, new AbortController().signal);
      const action = c.f.core.stack.action.work('MAINTENANCE'),
        claim = action.claimDue(Date.now(), 1)[0];
      if (claim !== undefined) {
        try {
          await action.executeClaim(claim, new AbortController().signal);
        } catch (error) {
          action.failClaim(claim, { errorCode: error instanceof Error ? error.message : 'TEST_FAILURE' });
        }
      }
    }
    const failed = c.db.get('SELECT state,reason_code FROM ev_learning_attempts WHERE learning_attempt_id=?', child.learning_attempt_id);
    expect(failed).toEqual({ state: 'FAILED', reason_code: expectedCode });
    expect(c.db.get('SELECT candidate_count FROM ev_capability_gaps WHERE gap_id=?', child.gap_id)).toEqual({ candidate_count: 1 });
    expect(waitRow(c)).toMatchObject({ state: 'PENDING', wait_reason: 'BUDGET_CONFIGURATION_REQUIRED' });
    expect(waitRow(c).next_due_at_ms).toBeGreaterThan(Date.now());
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE orchestrator_evaluation_id=?', c.outer)).toEqual({ n: 1 });
    const costs = c.db.all('SELECT * FROM ev_model_attempts ORDER BY attempt_id'),
      calls = c.f.requests.length,
      grants = c.db.get('SELECT count(*) AS n FROM dl_data_use_grants');
    expect(c.f.core.stack.capabilityLearning.comparisonRetries(child.evaluation_id, expectedCode)).toBe(2);
    expect(c.f.core.stack.capabilityLearning.revise(child.evaluation_id, expectedCode)).toBe('DEFERRED');
    expect(c.db.all('SELECT * FROM ev_model_attempts ORDER BY attempt_id')).toEqual(costs);
    expect(c.db.get('SELECT count(*) AS n FROM dl_data_use_grants')).toEqual(grants);
    // Simulate the independent synthetic evaluations releasing their slots without deleting their identities or the failed child.
    for (const id of foreign) c.db.run("UPDATE ev_evaluations SET state='INVALIDATED',retention_class='IDENTITY_ONLY' WHERE evaluation_id=?", id);
    c.configure(20);
    await c.execute();
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE retry_of_learning_attempt_id=?', child.learning_attempt_id)).toEqual({ n: 1 });
    expect(c.db.get('SELECT candidate_count FROM ev_capability_gaps WHERE gap_id=?', child.gap_id)).toEqual({ candidate_count: 2 });
    expect(c.db.get('SELECT state,reason_code FROM ev_learning_attempts WHERE learning_attempt_id=?', child.learning_attempt_id)).toEqual(failed);
    expect(c.db.all('SELECT * FROM ev_model_attempts ORDER BY attempt_id')).toEqual(costs);
    expect(c.f.requests).toHaveLength(calls);
    expect(c.f.core.stack.capabilityLearning.revise(child.evaluation_id, expectedCode)).toBe('NONE');
    expect(c.db.get('SELECT count(*) AS n FROM ev_learning_attempts WHERE retry_of_learning_attempt_id=?', child.learning_attempt_id)).toEqual({ n: 1 });
    expect(c.db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  60000,
);

it.each(['AT_LIMIT', 'OVER_TOKENS', 'OVER_ELAPSED', 'UNKNOWN'] as const)(
  'synthetic qualification tests the actual activation consumer at %s without changing initial unavailable evidence',
  async (boundary) => {
    const c = await prepare(4);
    // This intentionally supplies a synthetic terminal result, solely for the activation usage boundary.
    // The full comparison suite independently proves all six training and 24 verification roots.
    c.db.run(
      "UPDATE ev_evaluations SET state='PASS',result_json=? WHERE evaluation_id=?",
      JSON.stringify({ state: 'QUALIFIED', metrics: { completedAttempts: 24 }, syntheticFixture: true }),
      c.outer,
    );
    c.db.run("UPDATE ev_learning_attempts SET state='PREVIEW_READY' WHERE learning_attempt_id=?", c.id);
    c.db.run(
      `UPDATE ev_model_attempts SET input_tokens=?,output_tokens=0,latency_ms=? WHERE work_id IN
      (SELECT work_id FROM ev_work WHERE learning_attempt_id=?)`,
      boundary === 'UNKNOWN' ? null : c.protocol.budget.maxTokens + (boundary === 'OVER_TOKENS' ? 1 : 0),
      c.protocol.budget.maxElapsedMs + (boundary === 'OVER_ELAPSED' ? 1 : 0),
      c.id,
    );
    c.configure(0);
    fillSlots(c, 0);
    const subject = c.repository.learningMethodActivationSubject(c.f.core.stack.userControl.getState().userId, c.outer);
    if (boundary === 'AT_LIMIT') expect(subject).not.toBeNull();
    else expect(subject).toBeNull();
    expect(c.db.get('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id=?', c.outer)).toEqual({ execution_binding_json: c.frozen });
  },
  30000,
);
