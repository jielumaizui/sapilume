import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { captureCurrentSecurityState, reconcileRestoredDatabase } from '../../adapters/sqlite/backup-restore-support.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
type Fixture = Awaited<ReturnType<typeof startCapabilityLearningHttpFixture>>;
function trial(f: Fixture) {
  const item = f.core.stack.db.get<{ evaluation_id: string; case_id: string }>(
    "SELECT evaluation_id, case_id FROM ev_capability_cases WHERE split = 'VERIFICATION' ORDER BY case_id LIMIT 1",
  )!;
  return f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: item.evaluation_id, caseId: item.case_id, arm: 'B', repeatIndex: 0 });
}

describe.runIf(capabilityRuntimePlatformSupported)('capability experiment invalidation at original owners', () => {
  it('retires an expired build before claiming, reserving or sending a model effect', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const { attempt } = await f.learn(await f.create());
    f.core.stack.db.run('UPDATE ev_evaluations SET valid_until_ms = 1');
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', reasonCode: 'CAPABILITY_PROTOCOL_EXPIRED', preview: null });
    expect(f.requests).toHaveLength(0);
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 0 });
    expect(f.core.stack.db.get('SELECT state FROM ev_evaluations')).toEqual({ state: 'INVALIDATED' });
  });

  it('rejects a producer class different from the frozen criterion without publishing or training it', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => {
      const result = syntheticCapabilityBuild();
      return { ...result, specification: { ...result.specification, problemClass: 'OTHER_TASK_CLASS' } };
    });
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'BUILDING' });
    expect(f.core.stack.db.get('SELECT state, reason_code FROM ev_learning_attempts WHERE learning_attempt_id = ?', attempt.learningAttemptId)).toEqual({
      state: 'FAILED',
      reason_code: 'CAPABILITY_PROBLEM_CLASS_MISMATCH',
    });
    expect(f.core.stack.db.get('SELECT candidate_count FROM ev_capability_gaps')).toEqual({ candidate_count: 2 });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 0 });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    expect(f.requests).toHaveLength(1);
  });

  it('retires a build frozen against an earlier schema before claiming or sending and retains its immutable protocol', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores),
      db = f.core.stack.db;
    const { attempt } = await f.learn(await f.create());
    const legacyProtocol = JSON.parse(db.get<{ protocol_json: string }>('SELECT protocol_json FROM ev_capability_protocols')!.protocol_json);
    delete legacyProtocol.candidateRepeatPolicy;
    delete legacyProtocol.effectEnvelope;
    legacyProtocol.model.promptVersion = 'CAPABILITY_BUILD_V4';
    const legacyJson = JSON.stringify(legacyProtocol);
    // Seed a pre-upgrade database; restore its immutable guard before exercising recovery.
    const immutable = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'ev_capability_protocol_immutable'")!.sql;
    db.exec('DROP TRIGGER ev_capability_protocol_immutable');
    db.run('UPDATE ev_capability_protocols SET protocol_json = ?, protocol_digest = ?', legacyJson, createHash('sha256').update(legacyJson).digest('hex'));
    db.exec(immutable);
    db.run("UPDATE ev_learning_attempts SET model_snapshot_json = json_set(model_snapshot_json, '$.promptVersion', 'CAPABILITY_BUILD_V4')");
    const frozen = db.get('SELECT protocol_json,protocol_digest FROM ev_capability_protocols');
    db.run('UPDATE sl_schema_metadata SET schema_version = schema_version + 1 WHERE metadata_id = 1');
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', reasonCode: 'CAPABILITY_SCHEMA_CHANGED' });
    expect(f.requests).toHaveLength(0);
    expect(db.get('SELECT COUNT(*) AS n FROM ev_model_attempts')).toEqual({ n: 0 });
    expect(db.get('SELECT protocol_json,protocol_digest FROM ev_capability_protocols')).toEqual(frozen);
  });

  it('clears a real B temporary method, training artifacts and hidden content after source deletion while retaining consumed identities', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const problem = await f.create();
    await f.learn(problem);
    await f.generate();
    await f.train();
    const id = trial(f),
      work = f.core.stack.action.work('MODEL');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    await f.train();
    f.core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
    for (let quantum = 0; quantum < 20; quantum += 1) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    const db = f.core.stack.db;
    expect(db.get('SELECT state, output_artifact_ref FROM ac_executions WHERE execution_id = ?', id)).toEqual({
      state: 'INVALIDATED',
      output_artifact_ref: null,
    });
    expect(db.get('SELECT temporary_method_json, result_json, score_json FROM ev_capability_trial_results WHERE execution_id = ?', id)).toEqual({
      temporary_method_json: null,
      result_json: null,
      score_json: null,
    });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE consumption_state = 'CONSUMED'")).toEqual({ count: 1 });
    expect(db.get('SELECT count(*) AS count FROM ev_training_artifacts')).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_artifacts')).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 2 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps a sent B fee UNKNOWN through deletion and late settlement without reviving its method or execution', async () => {
    let release!: () => void, observed!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent = new Promise<void>((resolve) => {
      observed = resolve;
    });
    let requests = 0;
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => {
      requests += 1;
      if (requests === 2) {
        observed();
        await gate;
      }
      return syntheticCapabilityBuild();
    });
    const problem = await f.create();
    await f.learn(problem);
    await f.generate();
    await f.train();
    const id = trial(f),
      work = f.core.stack.action.work('MODEL'),
      claim = work.claimDue(Date.now(), 1)[0]!;
    const settlement = work.executeClaim(claim, new AbortController().signal).then(
      () => null,
      (error: unknown) => error,
    );
    await sent;
    f.core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
    for (let quantum = 0; quantum < 20; quantum += 1) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    const db = f.core.stack.db;
    expect(db.get('SELECT state FROM ev_model_attempts WHERE action_execution_id = ?', id)).toEqual({ state: 'UNKNOWN' });
    release();
    expect(await settlement).toBeInstanceOf(Error);
    expect(db.get('SELECT state, input_tokens, output_tokens FROM ev_model_attempts WHERE action_execution_id = ?', id)).toEqual({
      state: 'UNKNOWN',
      input_tokens: 100,
      output_tokens: 40,
    });
    expect(db.get('SELECT state FROM ac_executions WHERE execution_id = ?', id)).toEqual({ state: 'INVALIDATED' });
    expect(db.get('SELECT temporary_method_json FROM ev_capability_trial_results WHERE execution_id = ?', id)).toEqual({ temporary_method_json: null });
    expect(db.get('SELECT state FROM ac_execution_steps WHERE execution_id = ? AND node_id = 0', id)).toEqual({ state: 'SENT_RESULT_UNKNOWN' });
    expect(f.requests).toHaveLength(2);
  });

  it('cancels an ongoing evaluation from the learning command and clears its private method in bounded maintenance', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    await f.train();
    const id = trial(f),
      work = f.core.stack.action.work('MODEL');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    const current = await f.read(attempt.learningAttemptId);
    expect(f.core.stack.capabilityLearning.cancel(attempt.learningAttemptId, current.revision)).toMatchObject({ state: 'CANCELLED' });
    for (let quantum = 0; quantum < 5; quantum += 1) f.core.stack.capabilityLearning.claimDue(Date.now(), 1);
    const db = f.core.stack.db;
    expect(db.get('SELECT state FROM ac_executions WHERE execution_id = ?', id)).toEqual({ state: 'INVALIDATED' });
    expect(db.get('SELECT temporary_method_json FROM ev_capability_trial_results WHERE execution_id = ?', id)).toEqual({ temporary_method_json: null });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
    expect(db.get('SELECT manifest_json FROM ev_capability_bodies')).toEqual({ manifest_json: null });
    expect(db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 2 });
    expect(f.core.stack.capabilityLearning.cancel(attempt.learningAttemptId, 1)).toMatchObject({ state: 'CANCELLED' });
  });

  it('settles an interrupted sent B comparison as INCONCLUSIVE and never opens another effect or drops the planned denominator', async () => {
    let release!: () => void, observed!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent = new Promise<void>((resolve) => {
      observed = resolve;
    });
    let count = 0;
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => {
      count += 1;
      if (count === 2) {
        observed();
        await gate;
      }
      return syntheticCapabilityBuild();
    });
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    const id = trial(f),
      work = f.core.stack.action.work('MODEL'),
      claim = work.claimDue(Date.now(), 1)[0]!;
    const settlement = work.executeClaim(claim, new AbortController().signal).then(
      () => null,
      (error: unknown) => error,
    );
    await sent;
    work.failClaim(claim, { errorCode: 'SENT_RESULT_UNKNOWN' });
    release();
    expect(await settlement).toBeInstanceOf(Error);
    const parent = f.core.stack.capabilityEvaluationWork;
    await parent.executeClaim(parent.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    const db = f.core.stack.db;
    const evaluation = db.get<{ state: string; result_json: string }>('SELECT state, result_json FROM ev_evaluations')!;
    expect(evaluation.state).toBe('INSUFFICIENT');
    expect(JSON.parse(evaluation.result_json)).toMatchObject({
      state: 'INCONCLUSIVE',
      reasonCode: 'UNKNOWN_USAGE',
      verificationGroups: 20,
      confirmationGroups: 10,
      completedTrials: 1,
    });
    expect(db.get('SELECT state FROM ev_model_attempts WHERE action_execution_id = ?', id)).toEqual({ state: 'UNKNOWN' });
    expect(parent.claimDue(Date.now(), 1)).toEqual([]);
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_results')).toEqual({ count: 1 });
    expect(f.requests).toHaveLength(2);
  });

  it('restores a real backup with a B method and artifacts, preserving consumed identity and fees while clearing old private authority', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    await f.generate();
    await f.train();
    const id = trial(f),
      work = f.core.stack.action.work('MODEL');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    await f.train();
    const path = join(roots.at(-1)!, `${randomUUID()}.sqlite`);
    await f.core.stack.db.backup(path);
    const staging = openDatabase(path, 5000);
    try {
      const installationId = staging.get<{ installation_id: string }>('SELECT installation_id FROM app_installations')!.installation_id;
      reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(f.core.stack.db)!, installationId, controlCenterPort: f.core.port });
      expect(staging.get('SELECT temporary_method_json, result_json, score_json FROM ev_capability_trial_results WHERE execution_id = ?', id)).toEqual({
        temporary_method_json: null,
        result_json: null,
        score_json: null,
      });
      expect(staging.get('SELECT output_artifact_ref FROM ac_executions WHERE execution_id = ?', id)).toEqual({ output_artifact_ref: null });
      expect(staging.get('SELECT count(*) AS count FROM ev_capability_trial_artifacts')).toEqual({ count: 0 });
      expect(staging.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
      expect(staging.get("SELECT count(*) AS count FROM ev_capability_cases WHERE consumption_state = 'CONSUMED'")).toEqual({ count: 1 });
      expect(staging.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 2 });
      expect(staging.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      staging.close();
    }
  });
});
