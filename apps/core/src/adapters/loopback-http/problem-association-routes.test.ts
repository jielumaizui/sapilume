import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { problemAssociationCurrent } from '../sqlite/problem-episode-associations.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
async function setup(completed = true) {
  const f = await startCapabilityHttpFixture(roots, cores);
  const from = await f.create(),
    to = await f.create();
  const task = await f.accept(from.problemId);
  if (completed) await f.run();
  const current = f.core.stack.capabilityCommands.readProblem(from.problemId)!;
  const episode = f.core.stack.db.get<{ episode_id: string; revision: number }>(
    'SELECT episode_id, revision FROM cg_problem_episodes WHERE execution_id = ?',
    task.executionId,
  )!;
  const input = {
    requestId: randomUUID(),
    episodeId: episode.episode_id,
    fromProblemId: from.problemId,
    toProblemId: to.problemId,
    expectedEpisodeRevision: episode.revision,
    expectedFromProblemRevision: current.revision,
    expectedToProblemRevision: to.revision,
    explanation: '这次经历属于第二个问题；请纠正归属。',
  };
  const post = (body = input) =>
    loopbackHttp({
      port: f.core.port,
      path: '/api/v1/problem-episodes/association-corrections',
      method: 'POST',
      headers: f.commandHeaders,
      body: JSON.stringify(body),
    });
  return { ...f, from, to, task, input, post };
}

it('revises the association once, captures exact USER evidence and preserves execution and independence', async () => {
  const f = await setup(),
    { db, capabilityCommands, sourceEvidence } = f.core.stack;
  const before = db.get('SELECT * FROM ac_executions WHERE execution_id = ?', f.task.executionId);
  const identity = db.get(
    'SELECT origin_kind, origin_key, independence_group, input_cut_digest FROM cg_problem_episodes WHERE episode_id = ?',
    f.input.episodeId,
  );
  const result = await f.post();
  expect(result.status).toBe(200);
  const receipt = JSON.parse(result.body);
  expect(receipt).toMatchObject({ episodeId: f.input.episodeId, toProblemId: f.to.problemId, acceptedEpisodeRevision: f.input.expectedEpisodeRevision + 1 });
  expect(JSON.parse((await f.post()).body)).toEqual(receipt);
  expect(db.get('SELECT * FROM ac_executions WHERE execution_id = ?', f.task.executionId)).toEqual(before);
  expect(
    db.get('SELECT origin_kind, origin_key, independence_group, input_cut_digest FROM cg_problem_episodes WHERE episode_id = ?', f.input.episodeId),
  ).toEqual(identity);
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_association_revisions')).toEqual({ count: 1 });
  expect(capabilityCommands.readProblem(f.from.problemId)?.latestEpisodeId).toBeNull();
  expect(capabilityCommands.readProblem(f.to.problemId)?.latestEpisodeId).toBe(f.input.episodeId);
  expect(sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [receipt.evidence.evidenceSpanId] }).spans[0]).toMatchObject({
    role: 'USER',
    quote: f.input.explanation,
  });
  const page = await loopbackHttp({ port: f.core.port, path: `/api/v1/problems/${f.to.problemId}/episodes`, headers: f.readHeaders });
  expect(JSON.parse(page.body)).toMatchObject({
    items: [{ episodeId: f.input.episodeId, originalExecutionProblemId: f.from.problemId, associationValid: true }],
    nextCursor: null,
  });
  expect((await f.post({ ...f.input, explanation: 'Changed payload' })).status).toBe(409);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('rejects stale targets and live execution without capturing a correction', async () => {
  const f = await setup(false);
  expect((await f.post()).status).toBe(409);
  expect((await f.post({ ...f.input, toProblemId: randomUUID() })).status).toBe(422);
  expect((await f.post({ ...f.input, expectedEpisodeRevision: 99 })).status).toBe(409);
  expect(f.core.stack.db.get("SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'PROBLEM_ASSOCIATION_V1'")).toEqual({ count: 0 });
});

it('invalidates a deleted correction immediately without resurrecting the erroneous relation', async () => {
  const f = await setup();
  const receipt = JSON.parse((await f.post()).body);
  expect(problemAssociationCurrent(f.core.stack.db, f.input.episodeId)).toBe(true);
  f.core.stack.sourceDeletionCommands.request({ sourceId: receipt.evidence.sourceId, expectedSourceGeneration: 1 });
  expect(problemAssociationCurrent(f.core.stack.db, f.input.episodeId)).toBe(false);
  expect(f.core.stack.capabilityCommands.readProblem(f.to.problemId)?.latestEpisodeId).toBeNull();
  await f.run(8);
  expect(f.core.stack.db.get('SELECT problem_id, association_valid, outcome_state FROM cg_problem_episodes WHERE episode_id = ?', f.input.episodeId)).toEqual({
    problem_id: f.to.problemId,
    association_valid: 0,
    outcome_state: 'UNKNOWN',
  });
  expect(f.core.stack.capabilityCommands.readProblem(f.from.problemId)?.latestEpisodeId).toBeNull();
  expect(f.core.stack.capabilityCommands.readProblem(f.to.problemId)?.latestEpisodeId).toBeNull();
  expect((await f.post()).status).toBe(409);
  expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('requires browser identity and paired page cursors', async () => {
  const f = await setup();
  const response = await loopbackHttp({ port: f.core.port, path: `/api/v1/problems/${f.from.problemId}/episodes` });
  expect([401, 403]).toContain(response.status);
  const invalid = await loopbackHttp({ port: f.core.port, path: `/api/v1/problems/${f.from.problemId}/episodes?beforeCreatedAtMs=1`, headers: f.readHeaders });
  expect(invalid.status).toBe(400);
});

it('keeps outcomes within each association revision when an episode is moved back', async () => {
  const f = await setup();
  const { capabilityCommands, db } = f.core.stack;
  const outcome = (problemId: string) =>
    capabilityCommands.reportOutcome('WORKSHOP', problemId, {
      requestId: randomUUID(),
      episodeId: f.input.episodeId,
      executionId: f.task.executionId,
      expectedProblemRevision: capabilityCommands.readProblem(problemId)!.revision,
      answer: { kind: 'USER_TEXT', text: '问题已解决' },
    });
  outcome(f.from.problemId);
  const correction = (fromProblemId: string, toProblemId: string) =>
    f.post({
      ...f.input,
      requestId: randomUUID(),
      fromProblemId,
      toProblemId,
      expectedEpisodeRevision: db.get<{ revision: number }>('SELECT revision FROM cg_problem_episodes WHERE episode_id = ?', f.input.episodeId)!.revision,
      expectedFromProblemRevision: capabilityCommands.readProblem(fromProblemId)!.revision,
      expectedToProblemRevision: capabilityCommands.readProblem(toProblemId)!.revision,
    });
  expect((await correction(f.from.problemId, f.to.problemId)).status).toBe(200);
  expect(db.get('SELECT outcome_state FROM cg_problem_episodes WHERE episode_id = ?', f.input.episodeId)).toEqual({ outcome_state: 'UNKNOWN' });
  const originalAction = db.get('SELECT * FROM ac_executions WHERE execution_id = ?', f.task.executionId);
  const second = outcome(f.to.problemId);
  expect(second.outcomeState).toBe('SATISFIED');
  expect(db.get('SELECT * FROM ac_executions WHERE execution_id = ?', f.task.executionId)).toEqual(originalAction);
  expect((await correction(f.to.problemId, f.from.problemId)).status).toBe(200);
  expect(capabilityCommands.readProblem(f.from.problemId)?.status).toBe('OPEN');
  expect(db.get('SELECT outcome_state FROM cg_problem_episodes WHERE episode_id = ?', f.input.episodeId)).toEqual({ outcome_state: 'UNKNOWN' });
  const evidence = db.get<{ source_id: string }>(
    `SELECT source_id FROM se_source_revisions WHERE source_revision_id =
    (SELECT evidence_source_revision_id FROM cg_problem_outcomes WHERE command_id = ?)`,
    second.commandId,
  )!;
  f.core.stack.sourceDeletionCommands.request({ sourceId: evidence.source_id, expectedSourceGeneration: 1 });
  await f.run(8);
  expect(db.get('SELECT outcome_state FROM cg_problem_episodes WHERE episode_id = ?', f.input.episodeId)).toEqual({ outcome_state: 'UNKNOWN' });
  expect(capabilityCommands.readProblem(f.from.problemId)?.status).toBe('OPEN');
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});
