import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import type { RunningCore } from '../../composition/root.js';
import { syntheticFullCapacityBuild } from '../../test-support/capability-capacity-fixture.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { syntheticLearningMethodBuild } from '../../test-support/learning-method-fixture.js';
import { BUILTIN_LEARNING_METHOD } from './learning-method-ref.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

it('settles an arbitrary external failure as a bounded machine code at the original learning owner', async () => {
  const f = await startCapabilityLearningHttpFixture(roots, cores),
    { attempt } = await f.learn(await f.create()),
    work = f.core.stack.capabilityLearning,
    claim = work.claimDue(Date.now(), 1)[0]!;
  expect(() => work.failClaim(claim, { errorCode: 'Synthetic external parse failure with details. '.repeat(20) })).not.toThrow();
  expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'FAILED', reasonCode: 'CAPABILITY_BUILD_FAILED' });
  expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 0 });
});

it.each([
  { repair: false, fullCapacity: false, label: 'false' },
  { repair: true, fullCapacity: false, label: 'true' },
  { repair: false, fullCapacity: true, label: 'false at full capacity' },
])(
  'uses a pinned synthetic learner programme with repair $label to drive the next real Action build and protected training children',
  async ({ repair, fullCapacity }) => {
    let initialBuilds = 0;
    const f = await startCapabilityLearningHttpFixture(
        roots,
        cores,
        async (request) => {
          if (initialBuilds++ < 3) return { kind: 'INSUFFICIENT_INPUT', reason: 'No comparable input.', question: 'Which windows and units are comparable?' };
          if (fullCapacity) return syntheticFullCapacityBuild();
          return syntheticCapabilityBuild(
            request.producerInputJson?.includes('TRAINING_RESULT_MISMATCH')
              ? 'function transform(input) { return {count:input.evidence.length+1,aliases:input.evidence.map(item=>item.alias)}; }'
              : undefined,
          );
        },
        undefined,
        async () => syntheticLearningMethodBuild(repair),
      ),
      db = f.core.stack.db;
    for (let index = 0; index < 3; index++) {
      await f.learn(await f.create());
      await f.generate();
    }
    const problem = await f.create([], undefined, 'Improve the executable producer based on these independent learning attempts.');
    const accepted = await f.post('/api/v1/improvements/capability-learning-attempts', {
      requestId: randomUUID(),
      evaluationWindowDays: 2000,
      target: {
        kind: 'LEARNING_METHOD',
        problemId: problem.problemId,
        goalEvidenceRefs: [{ sourceId: problem.goalSourceId, sourceRevisionId: problem.goalSourceRevisionId, evidenceSpanId: problem.goalEvidenceSpanId }],
      },
    });
    expect(accepted.status).toBe(202);
    const metaId = (JSON.parse(accepted.body) as { learningAttemptId: string }).learningAttemptId;
    await f.generate();
    const origin = db.get<{ evaluation_id: string; candidate_id: string }>(
      'SELECT evaluation_id,candidate_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      metaId,
    )!;
    const method = db.get<{ revisionId: string; digest: string }>(
      'SELECT revision_id AS revisionId,manifest_digest AS digest FROM ev_capability_bodies WHERE candidate_id = ?',
      origin.candidate_id,
    )!;
    // Synthetic qualification exercises the activation consumer; it is not a measured L3 result.
    db.run(
      "UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
      JSON.stringify({ state: 'QUALIFIED', metrics: { completedAttempts: 24 }, syntheticFixture: true }),
      origin.evaluation_id,
    );
    db.run("UPDATE ev_learning_attempts SET state = 'PREVIEW_READY' WHERE learning_attempt_id = ?", metaId);
    f.core.stack.evolution.activateLearningMethod(origin.candidate_id, {
      commandId: randomUUID(),
      evaluationId: origin.evaluation_id,
      expectedSlotRevision: db.get<{ revision: number }>("SELECT revision FROM ev_policy_state WHERE slot_kind = 'LEARNING_METHOD'")!.revision,
    });
    const second = await f.learn(await f.create());
    expect(
      JSON.parse(
        db.get<{ method_ref_json: string }>('SELECT method_ref_json FROM ev_learning_attempts WHERE learning_attempt_id = ?', second.attempt.learningAttemptId)!
          .method_ref_json,
      ),
    ).toEqual({ kind: 'LEARNED', capabilityRevisionId: method.revisionId, digest: method.digest });
    const calls = f.requests.length;
    await f.generate();
    expect(f.requests).toHaveLength(calls);
    const root = db.get<{ execution_id: string; evaluation_id: string }>(
      'SELECT execution_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
      second.attempt.learningAttemptId,
    )!;
    // The new capacity case has eight twelve-node children plus the original seven-node learner and its child waits.
    const maximumQuanta = fullCapacity ? 7 + 8 * (12 + 1) + 1 : 96;
    for (let index = 0; index < maximumQuanta; index += 1) {
      const row = db.get<{ state: string }>('SELECT state FROM ac_executions WHERE execution_id = ?', root.execution_id)!;
      if (row.state === 'SUCCEEDED') break;
      const maintenance = f.core.stack.action.work('MAINTENANCE'),
        model = f.core.stack.action.work('MODEL');
      const maintenanceClaim = maintenance.claimDue(Date.now(), 1)[0],
        claim = maintenanceClaim ?? model.claimDue(Date.now(), 1)[0];
      if (claim === undefined) throw new Error(`Missing learner claim at ${index}`);
      const work = maintenanceClaim === undefined ? model : maintenance;
      try {
        await work.executeClaim(claim, new AbortController().signal);
      } catch (error) {
        work.failClaim(claim, { errorCode: error instanceof Error ? error.message : 'TEST_FAILURE' });
        throw error;
      }
      if (
        claim.workId === root.execution_id &&
        db.get<{ step_cursor: number }>('SELECT step_cursor FROM ac_executions WHERE execution_id = ?', root.execution_id)!.step_cursor === 5
      ) {
        expect(db.get('SELECT claim_token,lease_until_ms FROM ev_work WHERE learning_attempt_id = ?', second.attempt.learningAttemptId)).toEqual({
          claim_token: null,
          lease_until_ms: null,
        });
      }
    }
    expect((await f.read(second.attempt.learningAttemptId)).state).toBe('PREVIEW_READY');
    if (fullCapacity)
      expect(
        db.get<{ bytes: number }>(
          `SELECT length(CAST(body.manifest_json AS BLOB)) AS bytes
      FROM ev_capability_bodies AS body JOIN ev_learning_attempts AS attempt ON attempt.candidate_id=body.candidate_id
      WHERE attempt.learning_attempt_id=?`,
          second.attempt.learningAttemptId,
        )!.bytes,
      ).toBeGreaterThan(288 * 1024);
    expect(f.requests[calls]?.producerInputJson).toBe('{"instruction":"Check input before building the candidate."}');
    expect(f.requests).toHaveLength(calls + (repair ? 2 : 1));
    if (repair) {
      expect(f.requests.at(-1)?.producerInputJson).toContain('TRAINING_RESULT_MISMATCH');
      expect((await f.read(second.attempt.learningAttemptId)).preview?.output).toMatchObject({ count: 2 });
      expect(
        db.get<{ source: string }>(
          `SELECT json_extract(body.manifest_json,'$.specification.programs[0].sourceUtf8') AS source
      FROM ev_learning_attempts AS attempt JOIN ev_capability_bodies AS body ON body.candidate_id = attempt.candidate_id
      WHERE attempt.learning_attempt_id = ?`,
          second.attempt.learningAttemptId,
        )?.source,
      ).toContain('input.evidence.length+1');
      expect(
        db.get(
          `SELECT count(*) AS count FROM ev_capability_bodies AS body
            JOIN ev_candidates AS candidate ON candidate.candidate_id = body.candidate_id WHERE candidate.learning_attempt_id = ?`,
          second.attempt.learningAttemptId,
        ),
      ).toEqual({ count: 2 });
    }
    expect(db.get("SELECT count(*) AS count FROM ev_learning_attempts WHERE state IN ('BUILDING','TRAINING')")).toEqual({ count: 0 });
    expect(db.get('SELECT count(*) AS count FROM ev_training_permits WHERE parent_execution_id = ?', root.execution_id)).toEqual({ count: repair ? 16 : 8 });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_results WHERE evaluation_id = ?', root.evaluation_id)).toEqual({ count: 0 });
    expect(db.get("SELECT count(*) AS count FROM ev_model_attempts WHERE action_execution_id = ? AND state = 'COMPLETED'", root.execution_id)).toEqual({
      count: repair ? 2 : 1,
    });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30000,
);

describe.runIf(capabilityRuntimePlatformSupported)('pinned learning method through the actual EV owner', () => {
  it('settles three independent synthetic-provider attempts with immutable producer pins and no client-selected learner', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => ({
      kind: 'INSUFFICIENT_INPUT',
      reason: 'Synthetic training input has no comparable time series.',
      question: 'Which time series should be compared?',
    }));
    const db = f.core.stack.db;
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const { attempt, command } = await f.learn(await f.create());
      ids.push(attempt.learningAttemptId);
      const pin = db.get<{ method_ref_json: string }>(
        'SELECT method_ref_json FROM ev_learning_attempts WHERE learning_attempt_id = ?',
        attempt.learningAttemptId,
      )!.method_ref_json;
      expect(JSON.parse(pin)).toEqual(BUILTIN_LEARNING_METHOD);
      expect((await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, methodRef: BUILTIN_LEARNING_METHOD })).status).toBe(400);
      expect(() => db.run('UPDATE ev_learning_attempts SET method_ref_json = NULL WHERE learning_attempt_id = ?', attempt.learningAttemptId)).toThrow(
        'LEARNING_METHOD_REF_IMMUTABLE',
      );
      await f.generate();
      expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'REJECTED', reasonCode: 'INSUFFICIENT_INPUT' });
      expect(db.get('SELECT method_ref_json FROM ev_learning_attempts WHERE learning_attempt_id = ?', attempt.learningAttemptId)).toEqual({
        method_ref_json: pin,
      });
    }
    expect(new Set(ids).size).toBe(3);
    expect(db.get('SELECT count(DISTINCT root_learning_attempt_id) AS roots FROM ev_learning_attempts')).toEqual({ roots: 3 });
    expect(db.get("SELECT count(*) AS count FROM ev_model_attempts WHERE state = 'COMPLETED'")).toEqual({ count: 3 });
    expect(f.requests).toHaveLength(3);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
