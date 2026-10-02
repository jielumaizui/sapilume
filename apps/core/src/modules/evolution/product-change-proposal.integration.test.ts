import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { type ProductChangeContinuation, type ProductChangeProposal, productChangeMarkdown } from './product-change-proposal.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
const proposal: ProductChangeProposal = {
  boundary: 'FILE_PARSER',
  problemSummary: 'The requested archive format has no supported Source parser.',
  evidenceAliases: ['e0'],
  owner: 'SourceEvidence',
  consumers: ['Explicit file import'],
  minimumContract: 'Parse the selected archive into bounded text with its original file hash and exact spans. Reject malformed archives.',
  replacementPaths: [],
  expectedBenefit: 'Allow the requested archive to enter evidence analysis.',
  testSamples: [
    { input: 'An archive containing one named text entry.', expected: 'One text Source with its exact file lineage.' },
    { input: 'An archive with a truncated directory.', expected: 'An explicit import failure with no partial Source.' },
  ],
  effectRange: 'Read only the explicitly selected local file. No network, external writes or product source access.',
};
async function fixture(change: ProductChangeProposal = proposal) {
  const f = await startCapabilityLearningHttpFixture(roots, cores, async () => ({ kind: 'REQUIRES_PRODUCT_CHANGE', proposal: change }));
  const problem = await f.create([], undefined, 'Read the selected .custom archive and analyze its records.');
  const { attempt } = await f.learn(problem);
  return { ...f, problem, attempt };
}

it('records a complete boundary proposal in the original EV candidate, without training or activation', async () => {
  const f = await fixture();
  await f.generate();
  const view = await f.read(f.attempt.learningAttemptId),
    db = f.core.stack.db;
  expect(view).toMatchObject({
    state: 'REJECTED',
    reasonCode: 'REQUIRES_PRODUCT_CHANGE',
    qualification: 'UNQUALIFIED',
    preview: null,
    productChange: { proposal, continuation: null, qualification: 'UNQUALIFIED', evidenceRefs: [{ evidenceSpanId: f.problem.goalEvidenceSpanId }] },
  });
  expect(db.get('SELECT target,rationale_code FROM ev_candidates')).toEqual({ target: 'TASK_CAPABILITY_V1', rationale_code: 'REQUIRES_PRODUCT_CHANGE' });
  expect(db.get('SELECT COUNT(*) AS n FROM ev_capability_bodies')).toEqual({ n: 0 });
  expect(db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
  expect(db.get('SELECT COUNT(*) AS n FROM ev_policy_state WHERE active_candidate_id IS NOT NULL')).toEqual({ n: 0 });
  expect(db.get('SELECT state FROM ev_evaluations')).toEqual({ state: 'INSUFFICIENT' });
  expect(JSON.parse(db.get<{ result_json: string }>('SELECT result_json FROM ev_evaluations')!.result_json)).toMatchObject({
    reasonCode: 'REQUIRES_PRODUCT_CHANGE',
    learningAttemptId: f.attempt.learningAttemptId,
  });
  expect(f.requests).toHaveLength(1);
  const exported = productChangeMarkdown(view.productChange!);
  for (const value of [
    proposal.problemSummary,
    proposal.minimumContract,
    proposal.testSamples[1]!.expected,
    proposal.effectRange,
    f.problem.goalEvidenceSpanId!,
  ])
    expect(exported).toContain(value);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('rejects unknown model evidence aliases through the actual owner work runner and publishes no candidate', async () => {
  const f = await fixture({ ...proposal, evidenceAliases: ['e9'] });
  await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  expect(f.requests).toHaveLength(1);
  expect(f.core.stack.db.get('SELECT state,reason_code FROM ev_learning_attempts WHERE learning_attempt_id = ?', f.attempt.learningAttemptId)).toEqual({
    state: 'FAILED',
    reason_code: 'MODEL_OUTPUT_INVALID',
  });
  // The latest view follows the bounded repair successor; the failed attempt remains immutable.
  expect(await f.read(f.attempt.learningAttemptId)).toMatchObject({ state: 'BUILDING', qualification: 'UNQUALIFIED', productChange: null });
  expect(f.core.stack.db.get("SELECT retry_of_learning_attempt_id FROM ev_learning_attempts WHERE state = 'BUILDING'")).toEqual({
    retry_of_learning_attempt_id: f.attempt.learningAttemptId,
  });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ev_candidates')).toEqual({ n: 0 });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
});

it('links the reported development version with exact evidence, uses CAS and erases proposal copies on validation Source deletion', async () => {
  const f = await fixture();
  await f.generate();
  const current = await f.read(f.attempt.learningAttemptId);
  const validation = await f.create([], undefined, 'The isolated development validation found the malformed archive correctly rejected.');
  const input: ProductChangeContinuation = {
    requestId: randomUUID(),
    expectedRevision: current.revision,
    developmentVersion: 'development:abc123',
    outcome: 'IMPLEMENTATION_REPORTED',
    summary: 'The isolated parser sample passed; independent capability validation remains pending.',
    validationRefs: [
      { sourceId: validation.goalSourceId!, sourceRevisionId: validation.goalSourceRevisionId!, evidenceSpanId: validation.goalEvidenceSpanId! },
    ],
  };
  const path = `/api/v1/improvements/capability-learning-attempts/${f.attempt.learningAttemptId}/product-change-result`;
  expect((await f.post(path, input)).status).toBe(200);
  expect((await f.post(path, input)).status).toBe(200);
  expect((await f.post(path, { ...input, summary: 'A changed result under the same command' })).status).toBe(409);
  expect((await f.post(path, { ...input, requestId: randomUUID() })).status).toBe(409);
  const linked = await f.read(f.attempt.learningAttemptId);
  expect(linked).toMatchObject({ revision: current.revision + 1, state: 'REJECTED', qualification: 'UNQUALIFIED', productChange: { continuation: input } });
  const source = f.core.stack.sourceEvidence.inspectSource(validation.goalSourceId!, { limit: 1 })!.source;
  f.core.stack.sourceDeletionCommands.request({ sourceId: source.sourceId, expectedSourceGeneration: source.sourceGeneration });
  expect((await f.read(f.attempt.learningAttemptId)).productChange).toBeNull();
  for (let pass = 0; pass < 12; pass++) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  const row = f.core.stack.db.get<{ bundle_json: string; binding_json: string }>('SELECT bundle_json,binding_json FROM ev_candidates')!;
  expect(row.bundle_json).not.toContain(proposal.minimumContract);
  expect(row.binding_json).not.toContain(input.developmentVersion);
  expect(await f.read(f.attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', productChange: null });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ev_policy_state WHERE active_candidate_id IS NOT NULL')).toEqual({ n: 0 });
  expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('retires an unused product proposal through the existing bounded learning maintenance', async () => {
  const f = await fixture();
  await f.generate();
  f.core.stack.capabilityLearning.claimDue(Date.now() + 8 * 86400000, 1);
  expect(await f.read(f.attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', reasonCode: 'PRODUCT_CHANGE_EXPIRED', productChange: null });
  expect(f.core.stack.db.get('SELECT bundle_json FROM ev_candidates')).toEqual({ bundle_json: '{"kind":"CLEARED_PRODUCT_CHANGE"}' });
  expect(f.requests).toHaveLength(1);
});
