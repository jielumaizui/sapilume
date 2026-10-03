import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe.runIf(capabilityRuntimePlatformSupported)('bounded revisions through the original learning owner', () => {
  it('stops three definite schema failures in one gap without creating an execution or extending authority', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => ({ kind: 'BUILT', specification: {} }));
    const { attempt } = await f.learn(await f.create());
    const db = f.core.stack.db;
    for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
      const claim = f.core.stack.capabilityLearning.claimDue(Date.now(), 1)[0]!;
      await expect(f.core.stack.capabilityLearning.executeClaim(claim, new AbortController().signal)).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
      f.core.stack.capabilityLearning.failClaim(claim, { errorCode: 'MODEL_OUTPUT_INVALID' });
      expect(db.get('SELECT candidate_count FROM ev_capability_gaps')).toEqual({ candidate_count: Math.min(ordinal + 1, 3) });
      f.core.stack.capabilityLearning.failClaim(claim, { errorCode: 'MODEL_OUTPUT_INVALID' });
    }
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'FAILED', reasonCode: 'MODEL_OUTPUT_INVALID' });
    expect(db.get('SELECT state, candidate_count FROM ev_capability_gaps')).toEqual({ state: 'EXHAUSTED', candidate_count: 3 });
    expect(db.get('SELECT count(*) AS count FROM ev_learning_attempts')).toEqual({ count: 3 });
    expect(db.get('SELECT count(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    expect(db.get("SELECT count(*) AS count FROM ev_model_attempts WHERE state = 'COMPLETED'")).toEqual({ count: 3 });
    expect(db.get('SELECT count(DISTINCT permission_id) AS count FROM ev_learning_attempts')).toEqual({ count: 1 });
    expect(
      f.requests
        .slice(1)
        .every((request) => request.revisionFeedback?.failureCode === 'MODEL_OUTPUT_INVALID' && request.revisionFeedback.trainingResults.length === 0),
    ).toBe(true);
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('repairs the failed program using its previous specification and lets the root request cancel the actual successor', async () => {
    let calls = 0;
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () =>
      ++calls === 1 ? syntheticCapabilityBuild('function transform(input) { return undefined; }') : syntheticCapabilityBuild(),
    );
    const { attempt, command } = await f.learn(await f.create());
    await f.generate();
    const work = f.core.stack.action.work('MAINTENANCE');
    for (let quantum = 0; quantum < 3; quantum += 1) {
      const claim = work.claimDue(Date.now(), 1)[0]!;
      await work.executeClaim(claim, new AbortController().signal);
    }
    const successor = await f.read(attempt.learningAttemptId);
    expect(successor).toMatchObject({ state: 'BUILDING' });
    expect(successor.learningAttemptId).not.toBe(attempt.learningAttemptId);
    expect(JSON.parse((await f.post('/api/v1/improvements/capability-learning-attempts', command)).body).learningAttemptId).toBe(successor.learningAttemptId);
    await f.generate();
    expect(f.requests[1]!.revisionFeedback).toMatchObject({
      failureCode: 'INVALID_OUTPUT',
      previousSpecification: { programs: [{ programId: 'count_evidence', sourceUtf8: 'function transform(input) { return undefined; }' }] },
      trainingResults: [],
    });
    const current = await f.read(attempt.learningAttemptId);
    expect(current.state).toBe('TRAINING');
    const response = await f.post(`/api/v1/improvements/capability-learning-attempts/${attempt.learningAttemptId}/cancel`, {
      expectedRevision: current.revision,
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ learningAttemptId: successor.learningAttemptId, state: 'CANCELLED' });
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(f.core.stack.db.get('SELECT count(DISTINCT capability_id) AS count FROM ev_capability_bodies')).toEqual({ count: 1 });
    const bodies = f.core.stack.db.all<{ revision_id: string; parent_revision_id: string | null }>(
      'SELECT revision_id,parent_revision_id FROM ev_capability_bodies ORDER BY created_at_ms',
    );
    expect(bodies[1]!.parent_revision_id).toBe(bodies[0]!.revision_id);
  });

  it('does not create a successor or grant new authority after the original purpose was revoked', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => ({ kind: 'BUILT', specification: {} }));
    const { attempt } = await f.learn(await f.create());
    const claim = f.core.stack.capabilityLearning.claimDue(Date.now(), 1)[0]!;
    await expect(f.core.stack.capabilityLearning.executeClaim(claim, new AbortController().signal)).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
    const db = f.core.stack.db;
    const permission = db.get<{ permission_id: string }>('SELECT permission_id FROM ev_learning_attempts')!.permission_id;
    f.core.stack.dataLifecycle.revokeGrant(permission);
    const grants = db.get('SELECT count(*) AS count FROM dl_data_use_grants');
    f.core.stack.capabilityLearning.failClaim(claim, { errorCode: 'MODEL_OUTPUT_INVALID' });
    expect(db.get('SELECT count(*) AS count FROM ev_learning_attempts')).toEqual({ count: 1 });
    expect(db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(grants);
    expect((await f.read(attempt.learningAttemptId)).learningAttemptId).toBe(attempt.learningAttemptId);
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
  });
});
