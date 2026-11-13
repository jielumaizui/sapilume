import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../user-control/autonomy-envelope.js';
import { AutonomyPolicy } from '../user-control/autonomy-policy.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
const { QuickJsCapabilityRuntime: ProductionRuntime } = await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js');
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function configure(f: Awaited<ReturnType<typeof startCapabilityLearningHttpFixture>>, dailyComputeMs: number) {
  const policy = new AutonomyPolicy(new SqliteConfigurationRepository(f.core.stack.db));
  policy.configure({
    mode: 'BOUNDED_AUTO',
    expectedRevision: policy.readEffective().revision,
    envelope: {
      version: 'autonomy-envelope-v1',
      sourceScope: { kind: 'ALL_CURRENT_AND_FUTURE' },
      agentRegistrationIds: [],
      models: [{ role: 'LLM', profileId: f.active.profileId, generation: f.active.generation, purposes: ['CAPABILITY_BUILD'] }],
      capabilityLearning: true,
      useQualifiedCapabilities: true,
      automaticActivation: false,
      publicSearchAuthorization: null,
      ...AUTONOMY_RECOMMENDED_BUDGET,
      dailyComputeMs,
    },
  });
  f.core.stack.evolution.configure({
    commandId: randomUUID(),
    expectedRevision: f.core.stack.evolution.summary().revision,
    mode: 'BOUNDED_AUTO',
    remoteAttemptBudget: 8,
  });
}

describe.runIf(capabilityRuntimePlatformSupported)('background learning computation quota through Action', () => {
  it('retains actual computation when the subsequent private artifact transaction fails', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    const db = f.core.stack.db,
      work = f.core.stack.action.work('MAINTENANCE');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    db.exec(`CREATE TEMP TRIGGER reject_artifact BEFORE INSERT ON ev_training_artifacts
      WHEN NEW.node_id = 2 BEGIN SELECT RAISE(ABORT,'synthetic artifact failure'); END`);
    const claim = work.claimDue(Date.now(), 1)[0]!;
    await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('synthetic artifact failure');
    const cost = db.get<{ compute_elapsed_ms: number }>('SELECT compute_elapsed_ms FROM ac_execution_steps WHERE node_id = 2')!;
    const guard = db.get<{ ms: number }>(
      'SELECT guard_charged_compute_ms AS ms FROM ac_execution_steps WHERE execution_id = ? AND node_id = 1',
      claim.workId,
    )!.ms;
    expect(guard).toBeGreaterThan(0);
    expect(cost.compute_elapsed_ms).toBeGreaterThan(0);
    expect(db.get('SELECT 1 FROM ev_training_artifacts WHERE node_id = 2')).toBeUndefined();
    expect(db.get('SELECT budget_compute_ms FROM ev_programme')).toEqual({ budget_compute_ms: guard + Math.ceil(cost.compute_elapsed_ms) });
    db.run('UPDATE ac_execution_steps SET compute_elapsed_ms = NULL WHERE node_id = 2');
    await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
    expect(db.get('SELECT 1 FROM ev_training_artifacts WHERE node_id = 2')).toBeUndefined();
  });

  it('retains computation already spent before an envelope is configured', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    const db = f.core.stack.db,
      work = f.core.stack.action.work('MAINTENANCE');
    expect(f.core.stack.autonomySetup.read().envelope).toBeNull();
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    const step = db.get<{ compute_elapsed_ms: number }>(
      `SELECT compute_elapsed_ms FROM ac_execution_steps WHERE node_id = 2
       AND execution_id IN (SELECT execution_id FROM ac_executions WHERE purpose = 'TRAIN')`,
    )!;
    const guard = db.get<{ ms: number }>(
      `SELECT guard_charged_compute_ms AS ms FROM ac_execution_steps WHERE node_id = 1
       AND execution_id IN (SELECT execution_id FROM ac_executions WHERE purpose = 'TRAIN')`,
    )!.ms;
    expect(guard).toBeGreaterThan(0);
    expect(step.compute_elapsed_ms).toBeGreaterThan(0);
    configure(f, 60000);
    expect(f.core.stack.autonomySetup.read().usage.learning.computeMs).toBe(guard + Math.ceil(step.compute_elapsed_ms));
  });

  it('keeps one real training step across repeated day waits and settles measured child usage', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    configure(f, 60000);
    const db = f.core.stack.db,
      work = f.core.stack.action.work('MAINTENANCE');
    const id = db.get<{ execution_id: string }>("SELECT execution_id FROM ac_executions WHERE purpose = 'TRAIN'")!.execution_id;
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    const guard = db.get<{ ms: number }>('SELECT guard_charged_compute_ms AS ms FROM ac_execution_steps WHERE execution_id = ? AND node_id = 1', id)!.ms;
    expect(guard).toBeGreaterThan(0);
    db.run('UPDATE ev_programme SET compute_budget_day = ?, budget_compute_ms = 60000', new Date().toISOString().slice(0, 10));
    for (let pause = 0; pause < 3; pause += 1) {
      db.run('UPDATE ac_executions SET due_at_ms = 0 WHERE execution_id = ?', id);
      const claim = work.claimDue(Date.now(), 1)[0]!;
      await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toMatchObject({
        code: 'EVOLUTION_COMPUTE_BUDGET_WAIT_NEXT_DAY',
        reason: 'WAIT_NEXT_DAY',
      });
      work.failClaim(claim, { errorCode: 'EVOLUTION_COMPUTE_BUDGET_WAIT_NEXT_DAY' });
      expect(db.get('SELECT state,attempt_no,reserved_compute_ms FROM ac_execution_steps WHERE execution_id = ? AND node_id = 2', id)).toEqual({
        state: 'READY',
        attempt_no: 1,
        reserved_compute_ms: null,
      });
      expect(db.get('SELECT state FROM ev_learning_attempts')).toEqual({ state: 'TRAINING' });
    }
    db.run('UPDATE ev_programme SET compute_budget_day = ?', new Date(Date.now() - 86400000).toISOString().slice(0, 10));
    db.run('UPDATE ac_executions SET due_at_ms = 0 WHERE execution_id = ?', id);
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    const step = db.get<{ reserved_compute_ms: number; compute_elapsed_ms: number }>(
      'SELECT reserved_compute_ms,compute_elapsed_ms FROM ac_execution_steps WHERE execution_id = ? AND node_id = 2',
      id,
    )!;
    expect(step.reserved_compute_ms + guard).toBe(10000);
    expect(step.compute_elapsed_ms).toBeGreaterThan(0);
    expect(db.get('SELECT budget_compute_ms FROM ev_programme')).toEqual({ budget_compute_ms: Math.ceil(step.compute_elapsed_ms) });
    expect(f.core.stack.autonomySetup.read().usage).toMatchObject({
      learning: { calls: 1, actualTokens: 140, computeMs: Math.ceil(step.compute_elapsed_ms) },
      tasks: { calls: 0, actualTokens: 0, computeMs: 0 },
    });
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(db.get('SELECT state FROM ac_executions WHERE execution_id = ?', id)).toEqual({ state: 'SUCCEEDED' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it.each(['GUARD', 'BODY'] as const)('waits at zero compute budget and wakes the same unsent %s step', async (phase) => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    const db = f.core.stack.db,
      work = f.core.stack.action.work('MAINTENANCE');
    if (phase === 'BODY') await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    const before = db.get<{ budget_compute_ms: number }>('SELECT budget_compute_ms FROM ev_programme')!.budget_compute_ms;
    if (phase === 'BODY') expect(before).toBeGreaterThan(0);
    else expect(before).toBe(0);
    configure(f, 0);
    const runtime = vi.spyOn(ProductionRuntime.prototype, 'execute');
    const claim = work.claimDue(Date.now(), 1)[0]!;
    await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toMatchObject({
      code: 'EVOLUTION_COMPUTE_BUDGET_CONFIGURATION_REQUIRED',
      reason: 'BUDGET_CONFIGURATION_REQUIRED',
    });
    expect(runtime).not.toHaveBeenCalled();
    work.failClaim(claim, { errorCode: 'EVOLUTION_COMPUTE_BUDGET_CONFIGURATION_REQUIRED' });
    expect(work.claimDue(Date.now() + 86400000, 1)).toEqual([]);
    expect(db.get('SELECT budget_compute_ms FROM ev_programme')).toEqual({ budget_compute_ms: before });
    configure(f, 60000);
    const resumed = work.claimDue(Date.now(), 1)[0]!;
    expect(resumed.workId).toBe(claim.workId);
    await work.executeClaim(resumed, new AbortController().signal);
    expect(runtime.mock.calls.map(([request]) => request.purpose)).toEqual([phase === 'GUARD' ? 'GUARD' : 'COMPUTE']);
    expect(db.get('SELECT attempt_no FROM ac_execution_steps WHERE execution_id = ? AND node_id = ?', claim.workId, phase === 'GUARD' ? 1 : 2)).toEqual({
      attempt_no: 1,
    });
  });
});
