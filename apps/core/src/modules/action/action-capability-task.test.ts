import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CapabilityStatusSchema } from '../../adapters/loopback-http/contracts/capability.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import type { RunningCore, startCore } from '../../composition/root.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

const productionStart = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
const ProductionRuntime = (await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js')).QuickJsCapabilityRuntime;
const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const f = await startCapabilityLearningHttpFixture(roots, cores);
  const { attempt } = await f.learn(await f.create());
  await f.generate();
  await f.train();
  const row = f.core.stack.db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    attempt.learningAttemptId,
  )!;
  // This isolates ordinary TASK mechanics. Qualification here is a unit fixture, not learning benefit evidence.
  f.core.stack.db.run(
    "UPDATE ev_evaluations SET state = 'PASS', result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_TASK_OWNER_FIXTURE' }),
    row.evaluation_id,
  );
  const activation = await f.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: row.evaluation_id,
    expectedSlotRevision: 0,
    expectedUcChoiceRevision: 0,
  });
  expect(activation.status, activation.body).toBe(200);
  const { capabilityId } = JSON.parse(activation.body) as { capabilityId: string };
  const accept = async (method = capabilityId) => {
    const problem = await f.create();
    const response = await f.post('/api/v1/capability-executions', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method });
    expect(response.status, response.body).toBe(202);
    return JSON.parse(response.body) as { executionId: string };
  };
  const store = new SqliteActionExecutionStore(f.core.stack.db, new ReadModelStore(f.core.stack.db));
  return { ...f, capabilityId, row, accept, store, learningAttemptId: attempt.learningAttemptId };
}

async function step(core: RunningCore, executionId: string) {
  const work = core.stack.action.work('MAINTENANCE');
  const claim = work.claimDue(Date.now(), 1)[0];
  expect(claim?.workId).toBe(executionId);
  await work.executeClaim(claim!, new AbortController().signal);
}

it('runs the exact activated method on a new TASK and persists only one final SE body with method lineage', async () => {
  const f = await fixture();
  const task = await f.accept();
  const db = f.core.stack.db;
  const frozen = f.store.frozen(task.executionId)!;
  expect(frozen).toMatchObject({ purpose: 'TASK', methodKind: 'LEARNED', capabilityRevisionId: f.row.candidate_id, modelSnapshot: null });
  expect(frozen.initialCut.capabilityUse).toMatchObject({ evaluationId: f.row.evaluation_id });
  const publicExecution = f.store.find(task.executionId, frozen.userId)!;
  expect(f.store.findForStatus(task.executionId, frozen.userId)).toEqual({ execution: publicExecution, frozen });
  expect(f.store.findForStatus(task.executionId, frozen.userId, frozen.callerKey)).toEqual({ execution: publicExecution, frozen });
  expect(f.store.findForStatus(task.executionId, 'foreign-user')).toBeNull();
  expect(f.store.findForStatus(task.executionId, frozen.userId, 'foreign-caller')).toBeNull();
  expect(f.core.stack.capabilityCommands.readStatus('FOREIGN_AGENT', task.executionId)).toBeNull();
  const training = db.get<{ execution_id: string }>("SELECT execution_id FROM ac_executions WHERE purpose = 'TRAIN' AND user_id = ? LIMIT 1", frozen.userId)!;
  expect(training).toBeDefined();
  expect(f.store.findForStatus(training.execution_id, frozen.userId)).toBeNull();
  expect(f.core.stack.capabilityCommands.readStatus('WORKSHOP', training.execution_id)).toBeNull();
  const reads = vi.spyOn(db, 'get');
  try {
    const presented = f.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
    expect(reads.mock.calls.filter(([sql, id]) => /^SELECT\s+\*\s+FROM\s+ac_executions\b/u.test(sql) && id === task.executionId)).toHaveLength(1);
    for (const key of ['initialCut', 'currentRefs', 'permissionId', 'permissionGeneration', 'modelSnapshot', 'graphJson', 'budgetJson', 'claimToken']) {
      expect(presented).not.toHaveProperty(key);
    }
    expect(presented).toMatchObject(publicExecution);
  } finally {
    reads.mockRestore();
  }
  const modelCalls = db.get('SELECT COUNT(*) AS count FROM ev_model_attempts');
  for (let index = 0; index < 3; index += 1) await step(f.core, task.executionId);
  const status = CapabilityStatusSchema.parse(f.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId));
  expect(status).toMatchObject({ state: 'SUCCEEDED', outcomeState: 'UNKNOWN', analysisResult: { methodResult: { output: { count: 1, aliases: ['e0'] } } } });
  expect(status.steps.map((item) => item.kind)).toEqual(['read_evidence', 'compute', 'emit_result']);
  expect(status.output?.text).toBe('Synthetic evidence count');
  expect(db.get('SELECT COUNT(*) AS count FROM ev_model_attempts')).toEqual(modelCalls);
  expect(db.get('SELECT COUNT(*) AS count FROM ac_model_attempts WHERE execution_id = ?', task.executionId)).toEqual({ count: 0 });
  const usage = db.get<{ compute_elapsed_ms: number }>(
    'SELECT compute_elapsed_ms FROM ac_execution_steps WHERE execution_id = ? AND node_id = 2',
    task.executionId,
  )!;
  expect(usage.compute_elapsed_ms).toBeGreaterThan(0);
  const guardUsage = db.get<{ charged: number; pending: number }>(
    'SELECT SUM(guard_charged_compute_ms) AS charged, COUNT(guard_reservation_token) AS pending FROM ac_execution_steps WHERE execution_id = ?',
    task.executionId,
  )!;
  expect(guardUsage.charged).toBeGreaterThan(0);
  expect(guardUsage.pending).toBe(0);
  expect(f.core.stack.autonomySetup.read().usage.tasks).toEqual({ calls: 0, actualTokens: 0, computeMs: usage.compute_elapsed_ms + guardUsage.charged });
  db.run('UPDATE ac_execution_steps SET compute_elapsed_ms = NULL WHERE execution_id = ? AND node_id = 2', task.executionId);
  expect(f.core.stack.autonomySetup.read().usage.tasks.computeMs).toBeNull();
  expect(db.get('SELECT COUNT(*) AS count FROM ac_execution_steps WHERE execution_id = ? AND result_json IS NOT NULL', task.executionId)).toEqual({ count: 0 });
  const output = db.get<{ input_refs_json: string }>('SELECT input_refs_json FROM se_capability_output_receipts WHERE execution_id = ?', task.executionId)!;
  expect(JSON.parse(output.input_refs_json)).toHaveLength(2);
  expect(db.get('SELECT COUNT(*) AS count FROM se_capability_output_receipts WHERE execution_id = ?', task.executionId)).toEqual({ count: 1 });
  expect(db.get('SELECT output_source_revision_id FROM cg_problem_episodes WHERE execution_id = ?', task.executionId)).toEqual({
    output_source_revision_id: status.output?.sourceRevisionId,
  });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it('resumes the pinned method after a Core restart without reconstructing an activation or issuing model calls', async () => {
  const f = await fixture();
  const task = await f.accept();
  await step(f.core, task.executionId);
  const approvals = f.core.stack.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals');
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
  await step(restarted, task.executionId);
  await step(restarted, task.executionId);
  const status = CapabilityStatusSchema.parse(restarted.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId));
  expect(status).toMatchObject({ state: 'SUCCEEDED', analysisResult: { methodResult: { output: { count: 1 } } } });
  expect(restarted.stack.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual(approvals);
  expect(restarted.stack.evolution.capabilityActivationView(f.row.evaluation_id)).toMatchObject({ active: true, usable: true });
}, 30_000);

it('refuses an explicit stale method while AUTO retains the baseline when applicability has not been established', async () => {
  const f = await fixture();
  const task = await f.accept('AUTO');
  expect(f.store.frozen(task.executionId)).toMatchObject({ methodKind: 'BUILTIN_BASELINE' });
  const problem = await f.create();
  const before = f.core.stack.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants');
  const response = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: randomUUID(),
  });
  expect(response.status, response.body).toBe(422);
  expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual(before);
  expect(f.store.hasOpenProblem(problem.problemId)).toBe(false);
}, 30_000);

it('uses AUTO within the user-selected problem class and retains qualified use while learning is paused', async () => {
  const f = await fixture();
  f.core.stack.evolution.configure({
    commandId: randomUUID(),
    expectedRevision: f.core.stack.evolution.summary().revision,
    mode: 'LEARNING_PAUSED',
    remoteAttemptBudget: 8,
  });
  const created = await f.post('/api/v1/problems', {
    requestId: randomUUID(),
    question: 'Why did the count change?',
    sourceRefs: [],
    problemClass: 'CHANGE_EXPLANATION_V1',
  });
  expect(created.status, created.body).toBe(201);
  const problem = JSON.parse(created.body) as { problemId: string; problemClass: string };
  expect(problem.problemClass).toBe('CHANGE_EXPLANATION_V1');
  const accepted = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: 'AUTO',
  });
  expect(accepted.status, accepted.body).toBe(202);
  const { executionId } = JSON.parse(accepted.body) as { executionId: string };
  expect(f.store.frozen(executionId)).toMatchObject({ methodKind: 'LEARNED', capabilityRevisionId: f.row.candidate_id });
  for (let node = 0; node < 3; node += 1) await step(f.core, executionId);
  expect(f.store.frozen(executionId)?.state).toBe('SUCCEEDED');
}, 30_000);

it('drains an existing pinned TASK after a regular replacement and uses the new revision for the next TASK', async () => {
  const f = await fixture();
  const second = await f.learn(await f.create());
  await f.generate();
  await f.train();
  const db = f.core.stack.db;
  const next = db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    second.attempt.learningAttemptId,
  )!;
  db.run(
    "UPDATE ev_evaluations SET state = 'PASS', result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_TASK_OWNER_FIXTURE' }),
    next.evaluation_id,
  );
  const oldTask = await f.accept();
  await step(f.core, oldTask.executionId);
  const response = await f.post(`/api/v1/improvements/capabilities/${next.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: next.evaluation_id,
    expectedSlotRevision: 1,
    expectedUcChoiceRevision: 1,
  });
  expect(response.status, response.body).toBe(200);
  await step(f.core, oldTask.executionId);
  await step(f.core, oldTask.executionId);
  expect(f.store.frozen(oldTask.executionId)).toMatchObject({ state: 'SUCCEEDED', capabilityRevisionId: f.row.candidate_id });
  const newTask = await f.accept();
  expect(f.store.frozen(newTask.executionId)).toMatchObject({ capabilityRevisionId: next.candidate_id });
  for (let index = 0; index < 3; index += 1) await step(f.core, newTask.executionId);
  expect(f.store.frozen(newTask.executionId)?.state).toBe('SUCCEEDED');
}, 30_000);

it.each(['MODEL', 'SCHEMA'] as const)(
  'settles one accepted real compute after an ordinary %s change and refuses its next step',
  async (dependency) => {
    const f = await fixture(),
      task = await f.accept();
    await step(f.core, task.executionId);
    const execute = ProductionRuntime.prototype.execute;
    vi.spyOn(ProductionRuntime.prototype, 'execute').mockImplementation(async function (this: InstanceType<typeof ProductionRuntime>, input) {
      const result = await execute.call(this, input);
      expect(result.status).toBe('COMPLETED');
      if (dependency === 'SCHEMA') f.core.stack.db.run('UPDATE sl_schema_metadata SET schema_version = schema_version + 1 WHERE metadata_id = 1');
      else {
        const profile = await f.core.stack.modelProfiles.saveModelProfile({
          role: 'LLM',
          endpointUrl: 'https://models.example.test/v1/chat/completions',
          modelId: 'changed-model',
          credential: { action: 'clear' },
          limits: { kind: 'LLM', inputBudgetTokens: 16000, outputBudgetTokens: 8192, timeoutMs: 5000 },
        });
        const verified = await f.core.stack.modelProfiles.smokeModelProfile({
          role: 'LLM',
          profileId: profile.profileId,
          expectedGeneration: profile.generation,
        });
        await f.core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: verified.generation });
      }
      return result;
    });
    await step(f.core, task.executionId);
    expect(f.core.stack.db.get('SELECT state FROM ac_execution_steps WHERE execution_id = ? AND node_id = 2', task.executionId)).toEqual({
      state: 'RESULT_COMMITTED',
    });
    expect(f.store.frozen(task.executionId)?.stepCursor).toBe(3);
    expect(f.core.stack.evolution.selectTaskCapabilityCandidate({ evidence: [] }, f.capabilityId)).toBeNull();
    const work = f.core.stack.action.work('MAINTENANCE'),
      claim = work.claimDue(Date.now(), 1)[0]!;
    await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('ACTION_METHOD_BINDING_INVALID');
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id = ?', task.executionId)).toEqual({ n: 0 });
  },
  30_000,
);

it('blocks the next TASK step after capability-use revocation and clears intermediate content on cancellation', async () => {
  const f = await fixture();
  const task = await f.accept();
  await step(f.core, task.executionId);
  const frozen = f.store.frozen(task.executionId)!;
  f.core.stack.dataLifecycle.revokeGrant(frozen.initialCut.capabilityUse!.permissionId);
  expect(f.core.stack.evolution.capabilityActivationView(f.row.evaluation_id)).toMatchObject({ active: true, usable: false });
  const work = f.core.stack.action.work('MAINTENANCE');
  const claim = work.claimDue(Date.now(), 1)[0]!;
  await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('ACTION_METHOD_BINDING_INVALID');
  f.core.stack.capabilityCommands.cancelTask('WORKSHOP', task.executionId, f.store.frozen(task.executionId)!.revision);
  expect(f.store.frozen(task.executionId)?.state).toBe('CANCELLED');
  expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_execution_steps WHERE execution_id = ? AND result_json IS NOT NULL', task.executionId)).toEqual({
    count: 0,
  });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM se_capability_output_receipts WHERE execution_id = ?', task.executionId)).toEqual({ count: 0 });
}, 30_000);

it('closes and removes the sole generated report when a Source used to build its method is deleted', async () => {
  const f = await fixture();
  const task = await f.accept();
  for (let index = 0; index < 3; index += 1) await step(f.core, task.executionId);
  const status = f.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
  const source = f.core.stack.db.get<{ source_id: string }>(
    'SELECT source_id FROM ev_learning_source_refs WHERE learning_attempt_id = ? LIMIT 1',
    f.learningAttemptId,
  )!;
  f.core.stack.sourceDeletionCommands.request({ sourceId: source.source_id, expectedSourceGeneration: 1 });
  expect(f.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)).toMatchObject({ output: null, analysisResult: null });
  for (let pass = 0; pass < 8; pass += 1) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  expect(f.core.stack.db.get('SELECT lifecycle_state FROM se_sources WHERE source_id = ?', status.output!.sourceId)).toEqual({
    lifecycle_state: 'CONTENT_REMOVED',
  });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_execution_steps WHERE execution_id = ? AND result_json IS NOT NULL', task.executionId)).toEqual({
    count: 0,
  });
  expect(
    f.core.stack.db.get(
      'SELECT payload FROM se_content_objects WHERE content_id = (SELECT content_id FROM se_source_revisions WHERE source_revision_id = ?)',
      status.output!.sourceRevisionId,
    ),
  ).toEqual({ payload: null });
  expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it('preserves a qualified method for explicitly granted TASK use after withdrawing future learning analysis', async () => {
  const f = await fixture();
  const permission = f.core.stack.db.get<{ permission_id: string }>(
    'SELECT permission_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    f.learningAttemptId,
  )!;
  f.core.stack.dataLifecycle.revokeGrant(permission.permission_id);
  expect(f.core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', f.row.evaluation_id)).toEqual({ state: 'PASS' });
  expect(f.core.stack.evolution.capabilityActivationView(f.row.evaluation_id)).toMatchObject({ active: true, usable: true });
  const task = await f.accept();
  for (let index = 0; index < 3; index += 1) await step(f.core, task.executionId);
  expect(f.store.frozen(task.executionId)?.state).toBe('SUCCEEDED');
}, 30_000);

it.each(['valid', 'expired', 'revoked'] as const)(
  'restores only a %s previous method through the original slot lifecycle',
  async (previousState) => {
    const f = await fixture(),
      db = f.core.stack.db;
    const previousGrant = db.get<{ permissionId: string }>(
      `SELECT json_extract(expected_revisions_json,'$.permissionId') AS permissionId FROM uc_behavior_approvals WHERE evaluation_id = ?`,
      f.row.evaluation_id,
    )!.permissionId;
    const second = await f.learn(await f.create());
    await f.generate();
    await f.train();
    const next = db.get<{ candidate_id: string; evaluation_id: string }>(
      'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      second.attempt.learningAttemptId,
    )!;
    db.run(
      "UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
      JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_TASK_OWNER_FIXTURE' }),
      next.evaluation_id,
    );
    expect(
      (
        await f.post(`/api/v1/improvements/capabilities/${next.candidate_id}/activate`, {
          commandId: randomUUID(),
          evaluationId: next.evaluation_id,
          expectedSlotRevision: 1,
          expectedUcChoiceRevision: 1,
        })
      ).status,
    ).toBe(200);
    db.run('UPDATE ev_evaluations SET valid_until_ms = 1 WHERE evaluation_id = ?', next.evaluation_id);
    if (previousState === 'expired') db.run('UPDATE ev_evaluations SET valid_until_ms = 1 WHERE evaluation_id = ?', f.row.evaluation_id);
    if (previousState === 'revoked') f.core.stack.dataLifecycle.revokeGrant(previousGrant);
    const before = db.get('SELECT count(*) AS count FROM dl_data_use_grants');
    f.core.stack.evolution.recoverExpiredClaims(Date.now());
    const slot = db.get<{ state: string; active_candidate_id: string | null; revision: number }>(
      "SELECT state,active_candidate_id,revision FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'",
    )!;
    expect(slot).toMatchObject({
      state: previousState === 'valid' ? 'ACTIVE' : 'BASELINE',
      active_candidate_id: previousState === 'valid' ? f.row.candidate_id : null,
      revision: 3,
    });
    expect(db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(before);
    const problem = await f.create();
    const response = await f.post('/api/v1/capability-executions', {
      requestId: randomUUID(),
      problemId: problem.problemId,
      inputRefs: [],
      method: f.capabilityId,
    });
    if (previousState === 'valid') {
      expect(response.status, response.body).toBe(202);
      const id = (JSON.parse(response.body) as { executionId: string }).executionId;
      expect(f.store.frozen(id)?.capabilityRevisionId).toBe(f.row.candidate_id);
      for (let node = 0; node < 3; node += 1) await step(f.core, id);
      expect(f.store.frozen(id)?.state).toBe('SUCCEEDED');
    } else {
      expect(response.status, response.body).toBe(422);
      expect(f.store.hasOpenProblem(problem.problemId)).toBe(false);
    }
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30_000,
);
