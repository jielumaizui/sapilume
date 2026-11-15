import { randomUUID } from 'node:crypto';
import { closeSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, expect, it, vi } from 'vitest';
import { capabilityRuntimeFencePath } from '../../adapters/capability-runtime/quickjs-fence.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import type { RunningCore } from '../../composition/root.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { syntheticCapabilityGuardSource } from '../../test-support/capability-applicability-fixture.js';
import { syntheticEurGuardCases, syntheticEurGuardSource } from '../../test-support/capability-eur-guard-fixture.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { EvolutionConfiguration } from '../evolution/evolution-configuration.js';
import { decodeGuardReceipt } from './applicability-guard-receipt.js';

const ProductionRuntime = (await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js')).QuickJsCapabilityRuntime;
const productionRuntimeFingerprint = (await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js')).capabilityRuntimeFingerprint;
const ProductionTaskMethods = (await import('../../../dist/modules/action/action-task-methods.js')).ActionTaskMethods;
const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function step(core: RunningCore, executionId: string) {
  const work = core.stack.action.work('MAINTENANCE');
  const claim = work.claimDue(Date.now(), 1)[0];
  expect(claim?.workId).toBe(executionId);
  try {
    await work.executeClaim(claim!, new AbortController().signal);
  } catch (error) {
    work.failClaim(claim!, { errorCode: error instanceof Error ? error.message : 'TEST_FAILURE' });
  }
}

async function eurFixture() {
  const f = await startCapabilityLearningHttpFixture(roots, cores, async () => {
    const built = syntheticCapabilityBuild();
    built.specification.title = 'Synthetic EUR-only evidence count';
    built.specification.applicability = {
      requiredInputs: ['Revenue for both compared periods in EUR'],
      conditions: ['Both compared monetary amounts are stated in EUR.'],
      exclusions: ['Non-EUR monetary amounts without a verified conversion rate.'],
      guard: syntheticCapabilityGuardSource(syntheticEurGuardSource),
    };
    return built;
  });
  const { attempt } = await f.learn(await f.create([], 'CHANGE_EXPLANATION_V1', syntheticEurGuardCases[0][1]));
  await f.generate();
  await f.train();
  const db = f.core.stack.db;
  const row = db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id=?',
    attempt.learningAttemptId,
  )!;
  // Preserve the original repro boundary: real admission/activation/output owners, explicit engineering qualification only.
  db.run(
    "UPDATE ev_evaluations SET state='PASS',result_json=? WHERE evaluation_id=?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_CR02_SCOPE_FIXTURE' }),
    row.evaluation_id,
  );
  const activated = await f.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: row.evaluation_id,
    expectedSlotRevision: 0,
    expectedUcChoiceRevision: 0,
  });
  expect(activated.status, activated.body).toBe(200);
  const store = new SqliteActionExecutionStore(db, new ReadModelStore(db));
  const repository = new SqliteEvolutionRepository(db, new EvolutionConfiguration(new SqliteConfigurationRepository(db)), f.core.stack.sourceEvidence);
  return { ...f, row, store, repository };
}

it.each(['CANCEL', 'REVOKE_INPUT', 'REVOKE_METHOD', 'DELETE_INPUT', 'INVALIDATE_QUALIFICATION'] as const)(
  'settles the actual guard fee once but rejects its PASS and all BODY effects after %s',
  async (change) => {
    const f = await eurFixture(),
      db = f.core.stack.db;
    const problem = await f.create([], 'CHANGE_EXPLANATION_V1', syntheticEurGuardCases[0][1]);
    const response = await f.post('/api/v1/capability-executions', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'AUTO' });
    expect(response.status, response.body).toBe(202);
    const id = (JSON.parse(response.body) as { executionId: string }).executionId;
    const execute = ProductionRuntime.prototype.execute;
    let elapsedMs: number | null = null;
    const runtime = vi.spyOn(ProductionRuntime.prototype, 'execute').mockImplementation(async function (this: InstanceType<typeof ProductionRuntime>, request) {
      const result = await execute.call(this, request);
      if (request.purpose === 'GUARD') {
        expect(result.status).toBe('COMPLETED');
        elapsedMs = result.elapsedMs;
        const frozen = f.store.frozen(id)!;
        if (change === 'CANCEL') expect(f.core.stack.capabilityCommands.cancelTask('WORKSHOP', id, frozen.revision)?.state).toBe('CANCELLED');
        else if (change === 'REVOKE_INPUT') f.core.stack.dataLifecycle.revokeGrant(frozen.permissionId);
        else if (change === 'REVOKE_METHOD') f.core.stack.dataLifecycle.revokeGrant(frozen.initialCut.capabilityUse!.permissionId);
        else if (change === 'DELETE_INPUT') f.core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
        else
          f.repository.invalidateDependencies({
            owner: 'SE',
            refKind: 'SOURCE',
            refId: db.get<{ source_id: string }>(
              "SELECT ref_id AS source_id FROM ev_dependencies WHERE evaluation_id=? AND owner='SE' AND ref_kind='SOURCE' LIMIT 1",
              f.row.evaluation_id,
            )!.source_id,
            reasonCode: 'SYNTHETIC_SOURCE_INVALIDATION',
            nowMs: Date.now(),
          });
      }
      return result;
    });
    await step(f.core, id);
    expect(runtime.mock.calls.map(([request]) => request.purpose)).toEqual(['GUARD']);
    expect(elapsedMs).toBeGreaterThan(0);
    const fee = Math.ceil(elapsedMs!);
    const row = db.get<{ guard_receipt_json: string; guard_charged_compute_ms: number; guard_reservation_token: string | null }>(
      'SELECT guard_receipt_json,guard_charged_compute_ms,guard_reservation_token FROM ac_execution_steps WHERE execution_id=? AND node_id=1',
      id,
    )!;
    expect(row).toMatchObject({ guard_charged_compute_ms: fee, guard_reservation_token: null });
    expect(decodeGuardReceipt(row.guard_receipt_json)).toMatchObject({ bodyStarted: false, scopes: [{ result: null, attempts: 1 }] });
    expect(f.store.frozen(id)!.state).toBe(change === 'CANCEL' ? 'CANCELLED' : change === 'DELETE_INPUT' ? 'INVALIDATED' : 'FAILED');
    expect(db.get("SELECT COUNT(*) AS n FROM ac_execution_steps WHERE execution_id=? AND state='RESULT_COMMITTED'", id)).toEqual({ n: 0 });
    expect(db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id=?', id)).toEqual({ n: 0 });
    expect(db.get('SELECT output_source_revision_id FROM cg_problem_episodes WHERE execution_id=?', id)).toEqual({ output_source_revision_id: null });
    const work = f.core.stack.action.work('MAINTENANCE');
    expect(work.recoverExpiredClaims(Date.now())).toBe(0);
    expect(work.claimDue(Date.now(), 10).some((claim) => claim.workId === id)).toBe(false);
    expect(f.store.computationElapsedMs(id)).toBe(fee);
    expect(f.requests).toHaveLength(1);
  },
  30_000,
);

it('defers a real native fence conflict without consuming GUARD or BODY attempts, then resumes the same TRAIN node', async () => {
  const f = await startCapabilityLearningHttpFixture(roots, cores);
  await f.learn(await f.create());
  await f.generate();
  const db = f.core.stack.db,
    id = db.get<{ execution_id: string }>("SELECT execution_id FROM ac_executions WHERE purpose='TRAIN'")!.execution_id;
  const store = new SqliteActionExecutionStore(db, new ReadModelStore(db));
  const before = db.get('SELECT budget_compute_ms FROM ev_programme');
  const fence = secureNativeFiles.acquireProcessFence(capabilityRuntimeFencePath(realpathSync.native(join(roots.at(-1)!, 'data'))));
  expect(fence).not.toBeNull();
  try {
    await step(f.core, id);
    expect(db.get('SELECT state,attempt_no FROM ac_execution_steps WHERE execution_id=? AND node_id=1', id)).toEqual({ state: 'READY', attempt_no: 1 });
    const receipt = db.get<{ guard_receipt_json: string }>('SELECT guard_receipt_json FROM ac_execution_steps WHERE execution_id=? AND node_id=1', id)!;
    expect(decodeGuardReceipt(receipt.guard_receipt_json)).toMatchObject({ bodyStarted: false, scopes: [{ attempts: 0, busyCount: 1, result: null }] });
    expect(store.computationElapsedMs(id)).toBe(0);
    expect(db.get('SELECT budget_compute_ms FROM ev_programme')).toEqual(before);
  } finally {
    closeSync(fence!);
  }
  const due = db.get<{ due_at_ms: number }>('SELECT due_at_ms FROM ac_executions WHERE execution_id=?', id)!.due_at_ms;
  await delay(Math.max(0, due - Date.now()));
  await f.train();
  expect(store.frozen(id)!.state).toBe('SUCCEEDED');
  expect(db.all('SELECT node_id,attempt_no FROM ac_execution_steps WHERE execution_id=? ORDER BY node_id', id)).toEqual([
    { node_id: 1, attempt_no: 1 },
    { node_id: 2, attempt_no: 1 },
    { node_id: 3, attempt_no: 1 },
  ]);
});

it('refuses actual Action lease recovery while its guard child is active, then settles and retries the original node once', async () => {
  const f = await startCapabilityLearningHttpFixture(roots, cores);
  await f.learn(await f.create());
  await f.generate();
  const db = f.core.stack.db,
    work = f.core.stack.action.work('MAINTENANCE');
  const claim = work.claimDue(Date.now(), 1)[0]!;
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const execute = ProductionRuntime.prototype.execute;
  const runtime = vi.spyOn(ProductionRuntime.prototype, 'execute').mockImplementation(function (this: InstanceType<typeof ProductionRuntime>, request) {
    const running = execute.call(this, request);
    if (request.purpose === 'GUARD') notifyStarted();
    return running;
  });
  const running = work.executeClaim(claim, new AbortController().signal);
  await started;
  db.run('UPDATE ac_executions SET lease_until_ms=0 WHERE execution_id=?', claim.workId);
  expect(() => work.recoverExpiredClaims(Date.now())).toThrow('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
  await expect(running).rejects.toThrow('ACTION_CLAIM_STALE');
  const store = new SqliteActionExecutionStore(db, new ReadModelStore(db));
  const fee = store.computationElapsedMs(claim.workId);
  expect(fee).toBeGreaterThan(0);
  expect(work.recoverExpiredClaims(Date.now())).toBe(1);
  expect(work.recoverExpiredClaims(Date.now())).toBe(0);
  expect(store.computationElapsedMs(claim.workId)).toBe(fee);
  expect(db.get('SELECT state,attempt_no FROM ac_execution_steps WHERE execution_id=? AND node_id=1', claim.workId)).toEqual({ state: 'READY', attempt_no: 1 });
  await f.train();
  expect(store.frozen(claim.workId)!.state).toBe('SUCCEEDED');
  expect(runtime.mock.calls.filter(([request]) => request.purpose === 'GUARD')).toHaveLength(2);
  expect(runtime.mock.calls.filter(([request]) => request.purpose === 'COMPUTE')).toHaveLength(1);
});

it('checks EUR/USD HTTP counterexample and all seven prose cases through real Core, Action and Source output without TASK model calls', async () => {
  const f = await eurFixture();
  const readInput = vi.spyOn(ProductionTaskMethods.prototype, 'input');
  const readMethod = vi.spyOn(ProductionTaskMethods.prototype, 'current');
  const execute = ProductionRuntime.prototype.execute;
  vi.spyOn(ProductionRuntime.prototype, 'execute').mockImplementation(function (this: InstanceType<typeof ProductionRuntime>, request) {
    if (request.purpose === 'GUARD') {
      expect(readInput.mock.calls).toHaveLength(1);
      expect(readMethod.mock.calls).toHaveLength(4);
      expect(JSON.parse(request.inputJson).input).toEqual(JSON.parse(readInput.mock.results[0]!.value));
    }
    return execute.call(this, request);
  });
  const { row, store } = f,
    db = f.core.stack.db;
  for (const [label, question, verdict, reasonCode] of syntheticEurGuardCases) {
    const problem = await f.create([], 'CHANGE_EXPLANATION_V1', question);
    const command = { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'AUTO' };
    const accepted = await f.post('/api/v1/capability-executions', command);
    expect(accepted.status, accepted.body).toBe(202);
    const id = (JSON.parse(accepted.body) as { executionId: string }).executionId;
    const frozen = store.frozen(id)!;
    expect(frozen).toMatchObject({ methodKind: 'LEARNED', capabilityRevisionId: row.candidate_id, modelSnapshot: null });
    expect(frozen.initialCut.capabilityUse?.evaluationId).toBe(row.evaluation_id);
    readInput.mockClear();
    readMethod.mockClear();
    await step(f.core, id);
    if (verdict === 'APPLICABLE') for (let index = 0; index < 2; index += 1) await step(f.core, id);
    const status = f.core.stack.capabilityCommands.readStatus('WORKSHOP', id)!;
    const guardRows = db.all<{ guard_receipt_json: string; guard_charged_compute_ms: number }>(
      'SELECT guard_receipt_json,guard_charged_compute_ms FROM ac_execution_steps WHERE execution_id=? AND guard_generation>0',
      id,
    );
    expect(guardRows).toHaveLength(1);
    expect(decodeGuardReceipt(guardRows[0]!.guard_receipt_json).scopes[0]!.result).toEqual({ verdict, reasonCode });
    expect(guardRows[0]!.guard_charged_compute_ms).toBeGreaterThan(0);
    if (verdict === 'APPLICABLE') {
      expect(status.state, label).toBe('SUCCEEDED');
      expect(status.analysisResult?.methodResult?.output).toEqual({ count: 1, aliases: ['e0'] });
      expect(status.output?.sourceRevisionId).toBeTruthy();
      expect(db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id=?', id)).toEqual({ n: 1 });
      expect(db.get('SELECT output_source_revision_id FROM cg_problem_episodes WHERE execution_id=?', id)).toEqual({
        output_source_revision_id: status.output?.sourceRevisionId,
      });
    } else {
      expect(status.state, label).toBe('FAILED');
      expect(db.get('SELECT failure_code FROM ac_executions WHERE execution_id=?', id)).toEqual({
        failure_code: verdict === 'NOT_APPLICABLE' ? 'METHOD_NOT_APPLICABLE' : 'METHOD_APPLICABILITY_UNKNOWN',
      });
      expect(status.output).toBeNull();
      expect(db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id=?', id)).toEqual({ n: 0 });
      expect(
        db.get('SELECT COUNT(*) AS n FROM ac_execution_steps WHERE execution_id=? AND (result_json IS NOT NULL OR reserved_compute_ms IS NOT NULL)', id),
      ).toEqual({ n: 0 });
    }
    expect(db.get('SELECT COUNT(*) AS n FROM ac_model_attempts WHERE execution_id=?', id)).toEqual({ n: 0 });
    const replay = await f.post('/api/v1/capability-executions', command);
    expect(replay.status, replay.body).toBe(202);
    expect(JSON.parse(replay.body)).toMatchObject({ executionId: id });
    expect(db.all('SELECT guard_receipt_json,guard_charged_compute_ms FROM ac_execution_steps WHERE execution_id=? AND guard_generation>0', id)).toEqual(
      guardRows,
    );
  }
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it.each([1, 2])(
  'bounds real TRAIN guard retries independently of the original BODY attempt (%i failures)',
  async (failures) => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    const db = f.core.stack.db;
    const id = db.get<{ execution_id: string }>("SELECT execution_id FROM ac_executions WHERE purpose='TRAIN'")!.execution_id;
    const execute = ProductionRuntime.prototype.execute;
    let guardCalls = 0,
      bodyCalls = 0;
    const runtime = vi.spyOn(ProductionRuntime.prototype, 'execute').mockImplementation(function (this: InstanceType<typeof ProductionRuntime>, request) {
      if (request.purpose === 'GUARD' && ++guardCalls <= failures) return Promise.resolve({ status: 'FAILED', code: 'CHILD_FAILED', elapsedMs: 1 });
      if (request.purpose === 'COMPUTE' && ++bodyCalls === 1) return Promise.resolve({ status: 'FAILED', code: 'CHILD_FAILED', elapsedMs: 1 });
      return execute.call(this, request);
    });
    await step(f.core, id);
    expect(db.get('SELECT state,attempt_no FROM ac_execution_steps WHERE execution_id=? AND node_id=1', id)).toEqual({ state: 'READY', attempt_no: 1 });
    const due = db.get<{ due_at_ms: number }>('SELECT due_at_ms FROM ac_executions WHERE execution_id=?', id)!.due_at_ms;
    await delay(Math.max(0, due - Date.now()));
    await step(f.core, id);
    if (failures === 1) {
      for (let index = 0; index < 3; index += 1) await step(f.core, id);
      expect(db.get('SELECT state FROM ac_executions WHERE execution_id=?', id)).toEqual({ state: 'SUCCEEDED' });
      expect(runtime.mock.calls.filter(([request]) => request.purpose === 'COMPUTE')).toHaveLength(2);
      expect(db.all('SELECT attempt_no,state FROM ac_execution_steps WHERE execution_id=? AND node_id=2 ORDER BY attempt_no', id)).toEqual([
        { attempt_no: 1, state: 'FAILED' },
        { attempt_no: 2, state: 'RESULT_COMMITTED' },
      ]);
    } else {
      expect(db.get('SELECT state,failure_code FROM ac_executions WHERE execution_id=?', id)).toEqual({ state: 'FAILED', failure_code: 'CHILD_FAILED' });
      expect(runtime.mock.calls.filter(([request]) => request.purpose === 'COMPUTE')).toHaveLength(0);
    }
    expect(guardCalls).toBe(2);
    expect(db.get('SELECT COUNT(*) AS n FROM ac_execution_steps WHERE execution_id=? AND node_id=1', id)).toEqual({ n: 1 });
  },
  30_000,
);

it.each([
  { index: 3, verdict: 'NOT_APPLICABLE', nextStep: 'BUILD_METHOD', kind: 'METHOD' },
  { index: 4, verdict: 'UNKNOWN', nextStep: 'HOLD', kind: 'UNCERTAIN' },
] as const)(
  'uses actual $verdict receipts in the unchanged three-independent-episode gap denominator',
  async ({ index, verdict, nextStep, kind }) => {
    const f = await eurFixture(),
      db = f.core.stack.db,
      userId = f.core.stack.userControl.getState().userId;
    const programmeId = db.get<{ programme_id: string }>('SELECT programme_id FROM ev_programme')!.programme_id;
    f.core.stack.dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId, scope: exactDataUseScope({ operation: programmeId }) });
    for (let ordinal = 0; ordinal < 3; ordinal += 1) {
      const problem = await f.create([], 'CHANGE_EXPLANATION_V1', syntheticEurGuardCases[index][1]);
      const response = await f.post('/api/v1/capability-executions', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'AUTO' });
      expect(response.status, response.body).toBe(202);
      const id = (JSON.parse(response.body) as { executionId: string }).executionId;
      await step(f.core, id);
      const facts = f.repository.capabilityEpisodeFacts(userId, 'CHANGE_EXPLANATION_V1', productionRuntimeFingerprint());
      expect(facts.find((fact) => fact.executionId === id)?.guardResults).toEqual([expect.objectContaining({ executionId: id, verdict })]);
      expect(f.repository.capabilityEpisodeFacts(userId, 'CHANGE_EXPLANATION_V1', '0'.repeat(64)).every((fact) => fact.guardResults.length === 0)).toBe(true);
      f.core.stack.evolution.scanFeedback(Date.now(), false);
      if (ordinal < 2) expect(f.repository.automaticCapabilityGap(userId)).toBeNull();
    }
    const gap = f.repository.automaticCapabilityGap(userId)!;
    expect(gap).toMatchObject({ nextStep, candidateCount: 0, priority: { independentGroups: 3 } });
    expect(gap.causes).toContainEqual(
      expect.objectContaining({ kind, reasonCode: verdict === 'UNKNOWN' ? 'METHOD_APPLICABILITY_UNKNOWN' : 'METHOD_NOT_APPLICABLE' }),
    );
    expect(gap.causes.some((cause) => cause.kind === 'TOOL')).toBe(false);
    const calls = db.get('SELECT COUNT(*) AS n FROM ev_model_attempts');
    f.core.stack.evolution.scanFeedback(Date.now(), false);
    expect(f.repository.automaticCapabilityGap(userId)).toEqual(gap);
    expect(db.get('SELECT COUNT(*) AS n FROM ev_model_attempts')).toEqual(calls);
  },
  30_000,
);
