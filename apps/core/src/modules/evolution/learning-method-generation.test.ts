import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { captureCurrentSecurityState, reconcileRestoredDatabase } from '../../adapters/sqlite/backup-restore-support.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { seedGuardlessHistoricalCapability } from '../../test-support/historical-capability-fixture.js';
import { syntheticLearningMethodBuild } from '../../test-support/learning-method-fixture.js';
import { LEARNING_METHOD_BUILD_VERSION } from './learning-method-model.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function prepare(build: () => Promise<unknown> = async () => syntheticLearningMethodBuild()) {
  const f = await startCapabilityLearningHttpFixture(
      roots,
      cores,
      async () => ({ kind: 'INSUFFICIENT_INPUT', reason: 'No comparable observations.', question: 'Which windows and units should be compared?' }),
      undefined,
      build,
    ),
    db = f.core.stack.db;
  const ids: string[] = [];
  for (let index = 0; index < 3; index++) {
    const result = await f.learn(await f.create());
    ids.push(result.attempt.learningAttemptId);
    await f.generate();
  }
  const goal = await f.create([], undefined, 'Improve the executable input check using the previous independent learning attempts.');
  const command = {
    requestId: randomUUID(),
    target: {
      kind: 'LEARNING_METHOD',
      problemId: goal.problemId,
      goalEvidenceRefs: [{ sourceId: goal.goalSourceId, sourceRevisionId: goal.goalSourceRevisionId, evidenceSpanId: goal.goalEvidenceSpanId }],
    },
  };
  const accepted = await f.post('/api/v1/improvements/capability-learning-attempts', command);
  expect(accepted.status).toBe(202);
  const id = (JSON.parse(accepted.body) as { learningAttemptId: string }).learningAttemptId;

  const outer = db.get<{ evaluation_id: string }>('SELECT evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?', id)!.evaluation_id;
  return { f, db, ids, command, id, outer, goal };
}

it('reads an old guardless learner title without changing its immutable body or starting new work', async () => {
  const { f, db, id } = await prepare();
  await f.generate();
  const candidate = db.get<{ candidate_id: string }>('SELECT candidate_id FROM ev_learning_attempts WHERE learning_attempt_id=?', id)!.candidate_id;
  const historical = seedGuardlessHistoricalCapability(db, candidate);
  const before = db.all('SELECT * FROM ev_work ORDER BY work_id');
  expect(await f.read(id)).toMatchObject({ learningMethod: { title: historical.revision.specification.title, activation: null } });
  expect(db.get('SELECT manifest_json,manifest_digest FROM ev_capability_bodies WHERE candidate_id=?', candidate)).toEqual({
    manifest_json: historical.manifest,
    manifest_digest: historical.digest,
  });
  expect(db.all('SELECT * FROM ev_work ORDER BY work_id')).toEqual(before);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('builds a learner from three settled owners and waits without rewriting the initial L3 estimate', async () => {
  const { f, db, ids, command, id, outer } = await prepare();
  expect(JSON.parse((await f.post('/api/v1/improvements/capability-learning-attempts', command)).body)).toMatchObject({ learningAttemptId: id });
  const cases = db.all<{ case_id: string }>("SELECT case_id FROM ev_capability_cases WHERE split = 'CONFIRMATION'");
  expect(cases).toHaveLength(30);
  const protectedCases = db.all<{ case_id: string; oracle_json: string }>("SELECT case_id,oracle_json FROM ev_capability_cases WHERE split = 'CONFIRMATION'");
  await f.generate();
  expect(f.learnerRequests).toHaveLength(1);
  const request = f.learnerRequests[0]!;
  expect(request.promptVersion).toBe(LEARNING_METHOD_BUILD_VERSION);
  expect(db.get("SELECT producer_version FROM ev_candidates WHERE target = 'LEARNING_METHOD_V1'")).toEqual({
    producer_version: LEARNING_METHOD_BUILD_VERSION,
  });
  expect(new Set(request.facts.map((fact) => fact.rootLearningAttemptId))).toEqual(new Set(ids));
  expect(request.facts.every((fact) => fact.modelCalls === 1 && fact.tokens === 140 && fact.costMicrousd === null)).toBe(true);
  for (const hidden of protectedCases) {
    expect(JSON.stringify(request)).not.toContain(hidden.case_id);
    expect(JSON.stringify(request)).not.toContain(hidden.oracle_json);
  }
  expect(JSON.stringify(request)).not.toContain('sourceRefs');
  expect(db.get('SELECT output_role,state FROM ev_learning_attempts WHERE learning_attempt_id = ?', id)).toEqual({
    output_role: 'LEARNING_METHOD',
    state: 'TRAINING',
  });
  expect(db.get("SELECT count(*) AS count FROM ev_capability_bodies WHERE role = 'LEARNING_METHOD' AND content_state = 'AVAILABLE'")).toEqual({ count: 1 });
  const work = f.core.stack.capabilityEvaluationWork,
    claim = work.claimDue(Date.now(), 1)[0]!;
  expect(claim).toBeDefined();
  await work.executeClaim(claim, new AbortController().signal);
  expect(db.get('SELECT state,result_json FROM ev_evaluations WHERE evaluation_id = ?', outer)).toEqual({ state: 'QUEUED', result_json: null });
  expect(db.get('SELECT state,wait_reason FROM ev_work WHERE evaluation_id = ?', outer)).toEqual({
    state: 'PENDING',
    wait_reason: 'BUDGET_CONFIGURATION_REQUIRED',
  });
  expect(db.get("SELECT state FROM ev_policy_state WHERE slot_kind = 'LEARNING_METHOD'")).toEqual({ state: 'BASELINE' });
  expect(await f.read(id)).toMatchObject({ state: 'TRAINING', qualification: 'UNQUALIFIED', learningMethod: { budgetWait: true } });
  expect(db.get('SELECT count(*) AS count FROM ev_learning_attempts WHERE orchestrator_evaluation_id = ?', outer)).toEqual({ count: 0 });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 20000);

it.each(['REVOKE', 'CANCEL', 'DELETE'] as const)(
  'settles a sent learner build after %s without permitting a later comparison effect or reviving deleted content',
  async (change) => {
    let finish!: (value: unknown) => void;
    let sent!: () => void;
    const sending = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const { f, db, id, outer, goal } = await prepare(async () => {
      sent();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const building = f.generate();
    await sending;
    if (change === 'REVOKE') {
      const permission = db.get<{ permission_id: string }>('SELECT permission_id FROM ev_learning_attempts WHERE learning_attempt_id = ?', id)!;
      f.core.stack.dataLifecycle.revokeGrant(permission.permission_id);
    } else if (change === 'CANCEL') {
      const view = await f.read(id);
      expect((await f.post(`/api/v1/improvements/capability-learning-attempts/${id}/cancel`, { expectedRevision: view.revision })).status).toBe(200);
    } else {
      f.core.stack.sourceDeletionCommands.request({ sourceId: goal.goalSourceId!, expectedSourceGeneration: 1 });
      for (let quantum = 0; quantum < 30; quantum++) {
        if (f.core.stack.capabilityLearning.applySourceDeletion({ sourceId: goal.goalSourceId! })) break;
      }
    }
    finish(syntheticLearningMethodBuild());
    if (change === 'REVOKE') await building;
    else await expect(building).rejects.toThrow('CAPABILITY_BUILD_CLAIM_STALE');
    const state = await f.read(id);
    expect(state).toMatchObject({
      state: change === 'CANCEL' ? 'CANCELLED' : change === 'DELETE' ? 'INVALIDATED' : 'FAILED',
      learningMethod: { activation: null },
    });
    const work = f.core.stack.capabilityEvaluationWork,
      claim = work.claimDue(Date.now(), 1)[0];
    if (claim !== undefined) await work.executeClaim(claim, new AbortController().signal);
    expect(db.get('SELECT count(*) AS count FROM ev_learning_attempts WHERE orchestrator_evaluation_id = ?', outer)).toEqual({ count: 0 });
    expect(f.learnerRequests).toHaveLength(1);
    expect(
      db.get('SELECT state,input_tokens,output_tokens FROM ev_model_attempts WHERE work_id IN (SELECT work_id FROM ev_work WHERE learning_attempt_id = ?)', id),
    ).toEqual({ state: change === 'REVOKE' ? 'COMPLETED' : 'UNKNOWN', input_tokens: 100, output_tokens: 40 });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_bodies WHERE role = 'LEARNING_METHOD' AND content_state = 'AVAILABLE'")).toEqual({
      count: change === 'REVOKE' ? 1 : 0,
    });
    if (change === 'DELETE')
      expect(db.get('SELECT execution_binding_json FROM ev_evaluations WHERE evaluation_id = ?', outer)).toEqual({ execution_binding_json: '{}' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  20000,
);

it('restores the actual learner candidate without reviving its outer protocol, private inputs or physical effects', async () => {
  const { f, db, id, outer } = await prepare();
  await f.generate();
  const path = join(roots.at(-1)!, 'learner-backup.sqlite');
  await db.backup(path);
  const staging = openDatabase(path, 5000);
  try {
    const installationId = staging.get<{ installation_id: string }>('SELECT installation_id FROM app_installations')!.installation_id;
    reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(db)!, installationId, controlCenterPort: f.core.port });
    expect(staging.get('SELECT state,execution_binding_json,result_json FROM ev_evaluations WHERE evaluation_id = ?', outer)).toEqual({
      state: 'INVALIDATED',
      execution_binding_json: '{}',
      result_json: null,
    });
    expect(staging.get('SELECT state,reason_code FROM ev_learning_attempts WHERE learning_attempt_id = ?', id)).toEqual({
      state: 'INVALIDATED',
      reason_code: 'RESTORED_EPOCH_CHANGED',
    });
    expect(staging.get('SELECT count(*) AS count FROM ev_training_permits WHERE input_json IS NOT NULL')).toEqual({ count: 0 });
    expect(staging.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
    expect(staging.get("SELECT count(*) AS count FROM ev_work WHERE state IN ('PENDING','CLAIMED') AND evaluation_id = ?", outer)).toEqual({ count: 0 });
    expect(
      staging.get(
        'SELECT state,input_tokens,output_tokens FROM ev_model_attempts WHERE work_id IN (SELECT work_id FROM ev_work WHERE learning_attempt_id = ?)',
        id,
      ),
    ).toEqual({ state: 'COMPLETED', input_tokens: 100, output_tokens: 40 });
    expect(staging.get("SELECT state FROM ev_policy_state WHERE slot_kind = 'LEARNING_METHOD'")).toEqual({ state: 'BASELINE' });
    expect(staging.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    staging.close();
  }
}, 20000);
