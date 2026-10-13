import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CapabilityStatusSchema } from '../../adapters/loopback-http/contracts/capability.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import type { RunningCore, startCore } from '../../composition/root.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CapabilityDependencyRef } from '../evolution/capability-revision.js';
import { EvolutionConfiguration } from '../evolution/evolution-configuration.js';

const productionStart = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
const { QuickJsCapabilityRuntime: ProductionRuntime } = await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js');

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture(model = false) {
  let dependency: CapabilityDependencyRef | null = null;
  const f = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () => {
      const value = syntheticCapabilityBuild();
      if (dependency === null)
        return model
          ? {
              ...value,
              specification: {
                ...value.specification,
                programs: [],
                workflow: [
                  { nodeId: 1, kind: 'read_evidence', next: 2 },
                  {
                    nodeId: 2,
                    kind: 'infer',
                    input: { nodeId: 1 },
                    instruction: 'Count the provided evidence.',
                    outputSchemaJson: value.specification.outputSchemaJson,
                    next: 3,
                  },
                  { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
                ],
              },
            }
          : value;
      return {
        kind: 'BUILT',
        specification: {
          ...value.specification,
          title: 'Synthetic composition',
          programs: [],
          dependencies: [dependency],
          workflow: [
            { nodeId: 1, kind: 'read_evidence', next: 2 },
            {
              nodeId: 2,
              kind: 'invoke_capability',
              dependencyRevisionId: dependency.revisionId,
              input: { nodeId: 1 },
              outputSchemaJson: value.specification.outputSchemaJson,
              next: 3,
            },
            { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
          ],
        },
      };
    },
    undefined,
    undefined,
    async (request) => {
      const input = JSON.parse(request.inputJson);
      return { count: input.evidence.length, aliases: input.evidence.map((item: { alias: string }) => item.alias) };
    },
  );
  const store = new SqliteActionExecutionStore(f.core.stack.db, new ReadModelStore(f.core.stack.db));
  const rowFor = (id: string) =>
    f.core.stack.db.get<{ candidate_id: string; evaluation_id: string }>(
      'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      id,
    )!;
  const qualify = (evaluationId: string) =>
    f.core.stack.db.run(
      "UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
      JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_NESTED_OWNER_FIXTURE' }),
      evaluationId,
    );
  // Qualification is an explicit mechanism fixture; this count composition establishes no L2 benefit.
  const activate = async (row: ReturnType<typeof rowFor>, slot: number) => {
    qualify(row.evaluation_id);
    const result = await f.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
      commandId: randomUUID(),
      evaluationId: row.evaluation_id,
      expectedSlotRevision: slot,
      expectedUcChoiceRevision: slot,
    });
    expect(result.status, result.body).toBe(200);
    return JSON.parse(result.body) as { capabilityId: string };
  };
  if (model)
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
  const first = await f.learn(await f.create(), randomUUID(), model ? 90 : undefined);
  await f.generate();
  await f.train();
  const child = rowFor(first.attempt.learningAttemptId);
  const active = await activate(child, 0);
  dependency = {
    capabilityId: active.capabilityId,
    revisionId: child.candidate_id,
    digest: f.core.stack.db.get<{ manifest_digest: string }>('SELECT manifest_digest FROM ev_capability_bodies WHERE candidate_id = ?', child.candidate_id)!
      .manifest_digest,
  };
  const second = await f.learn(await f.create(), randomUUID(), model ? 90 : undefined);
  await f.generate();
  await f.train();
  const parent = rowFor(second.attempt.learningAttemptId);
  const setDependency = (ref: CapabilityDependencyRef) => {
    dependency = ref;
  };
  return { ...f, store, parent, child, active, activate, dependency, setDependency, first, second };
}

async function run(core: RunningCore, executionId: string) {
  for (let index = 0; index < 7; index += 1) {
    let work = core.stack.action.work('MAINTENANCE');
    let claim = work.claimDue(Date.now(), 1)[0];
    if (!claim) {
      work = core.stack.action.work('MODEL');
      claim = work.claimDue(Date.now(), 1)[0];
    }
    if (!claim) throw new Error('Missing nested claim');
    expect(claim.workId).toBe(executionId);
    await work.executeClaim(claim, new AbortController().signal);
  }
}

it('finishes fixture training after one permitted pure computation retry', async () => {
  const f = await startCapabilityLearningHttpFixture(roots, cores);
  const learned = await f.learn(await f.create());
  await f.generate();
  const compute = vi.spyOn(ProductionRuntime.prototype, 'execute');
  compute.mockResolvedValueOnce({ status: 'FAILED', code: 'CHILD_FAILED', elapsedMs: 1 });
  try {
    await f.train();
    expect((await f.read(learned.attempt.learningAttemptId)).state).toBe('PREVIEW_READY');
    expect(compute).toHaveBeenCalledTimes(2);
  } finally {
    compute.mockRestore();
  }
}, 30_000);

it('rejects fixture training when both permitted pure computation attempts fail', async () => {
  const f = await startCapabilityLearningHttpFixture(roots, cores);
  const learned = await f.learn(await f.create());
  await f.generate();
  const compute = vi.spyOn(ProductionRuntime.prototype, 'execute').mockResolvedValue({ status: 'FAILED', code: 'CHILD_FAILED', elapsedMs: 1 });
  try {
    await expect(f.train()).rejects.toThrow('Training execution did not succeed');
    expect((await f.read(learned.attempt.learningAttemptId)).state).toBe('FAILED');
    expect(compute).toHaveBeenCalledTimes(2);
  } finally {
    compute.mockRestore();
  }
}, 30_000);

it('retains an exact completed dependency while an active parent needs its body, without a previous-slot pin', async () => {
  const f = await fixture(),
    db = f.core.stack.db;
  await f.activate(f.parent, 1);
  db.run(`UPDATE ev_policy_state SET previous_candidate_id = NULL, previous_evaluation_id = NULL
    WHERE slot_kind = 'TASK_CAPABILITY'`);
  const repository = new SqliteEvolutionRepository(db, new EvolutionConfiguration(new SqliteConfigurationRepository(db)), f.core.stack.sourceEvidence);
  expect(repository.reclaimEvaluationHistoryQuantum(100, true)).toBe('BLOCKED');
  expect(db.get('SELECT content_state FROM ev_capability_bodies WHERE candidate_id = ?', f.child.candidate_id)).toEqual({ content_state: 'AVAILABLE' });
  expect(db.get('SELECT retention_class FROM ev_evaluations WHERE evaluation_id = ?', f.child.evaluation_id)).toEqual({ retention_class: 'MATERIALIZED' });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it.each(['WRONG_DIGEST', 'OUTSIDE_FROZEN_LIBRARY', 'THIRD_LAYER'] as const)(
  'rejects %s before publishing a composed body or creating its Action execution',
  async (fault) => {
    const f = await fixture(),
      db = f.core.stack.db;
    let dependency = f.dependency;
    if (fault === 'WRONG_DIGEST') dependency = { ...dependency, digest: '0'.repeat(64) };
    if (fault === 'OUTSIDE_FROZEN_LIBRARY') dependency = { ...dependency, revisionId: randomUUID() };
    if (fault === 'THIRD_LAYER') {
      await f.activate(f.parent, 1);
      dependency = {
        capabilityId: f.active.capabilityId,
        revisionId: f.parent.candidate_id,
        digest: db.get<{ manifest_digest: string }>('SELECT manifest_digest FROM ev_capability_bodies WHERE candidate_id = ?', f.parent.candidate_id)!
          .manifest_digest,
      };
    } else {
      const current = await f.read(f.second.attempt.learningAttemptId);
      f.core.stack.capabilityLearning.cancel(current.learningAttemptId, current.revision);
    }
    f.setDependency(dependency);
    const next = await f.learn(await f.create());
    const authorities = db.get('SELECT count(*) AS count FROM dl_data_use_grants');
    const executions = db.get('SELECT count(*) AS count FROM ac_executions');
    await f.generate();
    expect(db.get('SELECT state,reason_code,execution_id FROM ev_learning_attempts WHERE learning_attempt_id = ?', next.attempt.learningAttemptId)).toEqual({
      state: 'FAILED',
      reason_code: 'CAPABILITY_DEPENDENCY_BINDING_INVALID',
      execution_id: null,
    });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 2 });
    expect(db.get('SELECT count(*) AS count FROM ac_executions')).toEqual(executions);
    expect(db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(authorities);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30_000,
);

it('uses the same execution and root budget for an exact dependency during TRAIN preview and ordinary TASK', async () => {
  const f = await fixture();
  expect((await f.read(f.second.attempt.learningAttemptId)).preview?.output).toEqual({ count: 1, aliases: ['e0'] });
  const request = f.requests[1]!;
  expect(request.availableCapabilities).toEqual([expect.objectContaining(f.dependency)]);
  expect(JSON.stringify(request.availableCapabilities)).not.toContain('sourceUtf8');
  const training = f.store.frozen(
    f.core.stack.db.get<{ execution_id: string }>(
      'SELECT execution_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      f.second.attempt.learningAttemptId,
    )!.execution_id,
  )!;
  expect(f.core.stack.db.all('SELECT node_id FROM ac_execution_steps WHERE execution_id = ? ORDER BY node_id', training.executionId)).toEqual(
    [1, 2, 3, 25, 26, 27].map((node_id) => ({ node_id })),
  );
  await f.activate(f.parent, 1);
  const problem = await f.create();
  const accepted = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: f.active.capabilityId,
  });
  expect(accepted.status, accepted.body).toBe(202);
  const executionId = (JSON.parse(accepted.body) as { executionId: string }).executionId;
  const count = f.core.stack.db.get('SELECT count(*) AS count FROM ac_executions');
  await run(f.core, executionId);
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM ac_executions')).toEqual(count);
  const status = CapabilityStatusSchema.parse(f.core.stack.capabilityCommands.readStatus('WORKSHOP', executionId));
  expect(status).toMatchObject({ state: 'SUCCEEDED', analysisResult: { methodResult: { output: { count: 1 } } } });
  expect(status.steps.map((item) => item.kind)).toEqual(['read_evidence', 'invoke_capability', 'read_evidence', 'compute', 'emit_result', 'emit_result']);
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM ac_execution_steps WHERE execution_id = ? AND result_json IS NOT NULL', executionId)).toEqual({
    count: 0,
  });
  const receipt = f.core.stack.db.get<{ input_refs_json: string }>(
    'SELECT input_refs_json FROM se_capability_output_receipts WHERE execution_id = ?',
    executionId,
  )!;
  expect(JSON.parse(receipt.input_refs_json)).toHaveLength(3);
  expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it('keeps a nested EVALUATE call in the original arm with no production Source, Cognition episode or extra model budget', async () => {
  const f = await fixture();
  const db = f.core.stack.db;
  const selected = db.get<{ case_id: string }>(
    "SELECT case_id FROM ev_capability_cases WHERE evaluation_id = ? AND split = 'VERIFICATION' ORDER BY case_id LIMIT 1",
    f.parent.evaluation_id,
  )!;
  const counts = [
    db.get('SELECT count(*) AS count FROM se_sources'),
    db.get('SELECT count(*) AS count FROM cg_problem_episodes'),
    db.get('SELECT count(*) AS count FROM ev_model_attempts'),
  ];
  const executionId = f.core.stack.capabilityTrialExecution.issueTrial({
    evaluationId: f.parent.evaluation_id,
    caseId: selected.case_id,
    arm: 'C',
    repeatIndex: 0,
  });
  await run(f.core, executionId);
  expect(f.store.frozen(executionId)).toMatchObject({ purpose: 'EVALUATE', state: 'SUCCEEDED', outputSourceId: null });
  expect([
    db.get('SELECT count(*) AS count FROM se_sources'),
    db.get('SELECT count(*) AS count FROM cg_problem_episodes'),
    db.get('SELECT count(*) AS count FROM ev_model_attempts'),
  ]).toEqual(counts);
  expect(db.get('SELECT count(DISTINCT trial_id) AS count FROM ev_capability_trial_artifacts WHERE execution_id = ?', executionId)).toEqual({ count: 1 });
  expect(db.get('SELECT count(*) AS count FROM ac_executions WHERE invocation_id = ?', f.store.frozen(executionId)!.invocationId)).toEqual({ count: 1 });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it('invalidates an unfinished root TASK and clears both method bodies when its dependency source is deleted', async () => {
  const f = await fixture();
  await f.activate(f.parent, 1);
  const problem = await f.create();
  const response = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: f.active.capabilityId,
  });
  expect(response.status, response.body).toBe(202);
  const executionId = (JSON.parse(response.body) as { executionId: string }).executionId;
  const work = f.core.stack.action.work('MAINTENANCE');
  const claim = work.claimDue(Date.now(), 1)[0]!;
  await work.executeClaim(claim, new AbortController().signal);
  const source = f.core.stack.db.get<{ source_id: string }>(
    'SELECT source_id FROM ev_learning_source_refs WHERE learning_attempt_id = ? LIMIT 1',
    f.first.attempt.learningAttemptId,
  )!;
  f.core.stack.sourceDeletionCommands.request({ sourceId: source.source_id, expectedSourceGeneration: 1 });
  for (let pass = 0; pass < 8; pass += 1) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  expect(f.store.frozen(executionId)).toMatchObject({ state: 'INVALIDATED', failureCode: 'SOURCE_DELETED' });
  expect(
    f.core.stack.db.all(
      'SELECT content_state FROM ev_capability_bodies WHERE candidate_id IN (?,?) ORDER BY candidate_id',
      f.child.candidate_id,
      f.parent.candidate_id,
    ),
  ).toEqual([{ content_state: 'CLEARED' }, { content_state: 'CLEARED' }]);
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM se_capability_output_receipts WHERE execution_id = ?', executionId)).toEqual({ count: 0 });
  expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it('reopens actual Core after child commits and reuses the exact committed steps before the parent result', async () => {
  const f = await fixture();
  await f.activate(f.parent, 1);
  const problem = await f.create();
  const response = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: f.active.capabilityId,
  });
  expect(response.status, response.body).toBe(202);
  const executionId = (JSON.parse(response.body) as { executionId: string }).executionId;
  const work = f.core.stack.action.work('MAINTENANCE');
  await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  // Interrupt the parent commit after the real child transactions have completed.
  f.core.stack.db.exec(`CREATE TRIGGER interrupt_parent_commit BEFORE UPDATE OF state ON ac_execution_steps
    WHEN OLD.node_id = 2 AND NEW.state = 'RESULT_COMMITTED' AND
      (SELECT purpose FROM ac_executions WHERE execution_id = OLD.execution_id) = 'TASK'
    BEGIN SELECT RAISE(ABORT,'TEST_PARENT_INTERRUPTION'); END`);
  for (let i = 0; i < 4; i++) await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  const claim = work.claimDue(Date.now(), 1)[0]!;
  await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('TEST_PARENT_INTERRUPTION');
  const before = f.core.stack.db.all(
    'SELECT node_id,attempt_no,state,result_ref,measurements_json FROM ac_execution_steps WHERE execution_id = ? AND node_id > 12 ORDER BY node_id',
    executionId,
  );
  expect(before).toHaveLength(3);
  f.core.stack.db.exec('DROP TRIGGER interrupt_parent_commit');
  const root = roots.at(-1)!;
  await f.core.close();
  cores.splice(cores.indexOf(f.core), 1);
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
  const store = new SqliteActionExecutionStore(restarted.stack.db, new ReadModelStore(restarted.stack.db));
  store.recoverExpired(claim.leaseUntilMs);
  const resumed = restarted.stack.action.work('MAINTENANCE');
  for (let step = 0; step < 2; step += 1) await resumed.executeClaim(resumed.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  expect(store.frozen(executionId)?.state).toBe('SUCCEEDED');
  expect(
    restarted.stack.db.all(
      'SELECT node_id,attempt_no,state,result_ref,measurements_json FROM ac_execution_steps WHERE execution_id = ? AND node_id > 12 ORDER BY node_id',
      executionId,
    ),
  ).toEqual(before);
  expect(restarted.stack.db.get('SELECT count(*) AS count FROM se_capability_output_receipts WHERE execution_id = ?', executionId)).toEqual({ count: 1 });
  expect(restarted.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it('stops at the cumulative root computation limit without granting a child budget or emitting a production result', async () => {
  const f = await fixture();
  await f.activate(f.parent, 1);
  const problem = await f.create();
  const response = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: f.active.capabilityId,
  });
  expect(response.status, response.body).toBe(202);
  const executionId = (JSON.parse(response.body) as { executionId: string }).executionId;
  const work = f.core.stack.action.work('MAINTENANCE');
  await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  // Fault injection into the recorded elapsed measurement tests the budget boundary, not wall-clock performance.
  f.core.stack.db.exec(`CREATE TRIGGER exhaust_root_budget AFTER UPDATE OF compute_elapsed_ms ON ac_execution_steps
    WHEN NEW.node_id = 26 AND NEW.compute_elapsed_ms IS NOT NULL
    BEGIN UPDATE ac_execution_steps SET compute_elapsed_ms = 10000
      WHERE execution_id = NEW.execution_id AND node_id = NEW.node_id AND attempt_no = NEW.attempt_no; END`);
  const count = f.core.stack.db.get('SELECT count(*) AS count FROM dl_data_use_grants');
  for (let i = 0; i < 2; i++) await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  const claim = work.claimDue(Date.now(), 1)[0]!;
  await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
  work.failClaim(claim, { errorCode: 'ACTION_COMPUTATION_BUDGET_EXHAUSTED' });
  expect(f.store.frozen(executionId)).toMatchObject({ state: 'FAILED', failureCode: 'ACTION_COMPUTATION_BUDGET_EXHAUSTED' });
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(count);
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM se_capability_output_receipts WHERE execution_id = ?', executionId)).toEqual({ count: 0 });
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM ac_execution_steps WHERE execution_id = ? AND result_json IS NOT NULL', executionId)).toEqual({
    count: 0,
  });
  f.core.stack.db.exec('DROP TRIGGER exhaust_root_budget');
}, 30_000);

it('executes a nested model node on the MODEL lane in the same TASK and shared physical-call budget', async () => {
  const f = await fixture(true);
  await f.activate(f.parent, 1);
  const problem = await f.create();
  const accepted = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: f.active.capabilityId,
  });
  expect(accepted.status, accepted.body).toBe(202);
  const { executionId } = JSON.parse(accepted.body);
  await run(f.core, executionId);
  expect(f.store.frozen(executionId)?.state).toBe('SUCCEEDED');
  expect(f.core.stack.db.all('SELECT node_id,state FROM ac_model_attempts WHERE execution_id=?', executionId)).toEqual([
    { node_id: 26, state: 'RESULT_COMMITTED' },
  ]);
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id=?', executionId)).toEqual({ n: 1 });
}, 30000);
