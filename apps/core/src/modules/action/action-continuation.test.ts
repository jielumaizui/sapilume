import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { readyProblemResult, startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

it('uses an exact non-first USER paragraph for continuation and outcome without copying the original Source', async () => {
  let calls = 0;
  const fixture = await startCapabilityHttpFixture(roots, cores, async () =>
    ++calls === 1 ? { ...readyProblemResult, kind: 'NEEDS_OBSERVATION', question: 'What did you observe?' } : readyProblemResult,
  );
  const { core } = fixture;
  const original = await fixture.create('问题未解决\n\n问题已解决');
  const span = core.stack.sourceEvidence.ensureParagraphSpans(original.goalSourceRevisionId!).find((candidate) => candidate.quote === '问题已解决')!;
  expect(span.startUtf8Byte).toBeGreaterThan(0);
  const sourceRef = { sourceId: span.sourceId, sourceRevisionId: span.sourceRevisionId, evidenceSpanId: span.evidenceSpanId };
  const problem = await fixture.create();
  const task = await fixture.accept(problem.problemId);
  await fixture.run();
  const waiting = core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
  const sources = core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources');
  const continued = core.stack.capabilityCommands.continueTask('WORKSHOP', task.executionId, {
    requestId: 'exact-source-observation',
    problemId: problem.problemId,
    requestRef: waiting.observationRequestRef!,
    expectedExecutionRevision: waiting.revision,
    expectedProblemRevision: core.stack.capabilityCommands.readProblem(problem.problemId)!.revision,
    answer: { kind: 'USER_SOURCE', sourceRef },
  });
  expect(continued?.state).toBe('RUNNING');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual(sources);
  expect(core.stack.db.get("SELECT evidence_span_id FROM se_user_command_receipts WHERE typed_kind = 'PROBLEM_OBSERVATION_V1'")).toEqual({
    evidence_span_id: span.evidenceSpanId,
  });
  await fixture.run();
  expect(fixture.requests[1]!.evidence.some((evidence) => evidence.quote === '问题已解决')).toBe(true);
  const current = core.stack.capabilityCommands.readProblem(problem.problemId)!;
  const beforeOutcome = core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources');
  const outcome = core.stack.capabilityCommands.reportOutcome('WORKSHOP', problem.problemId, {
    requestId: 'exact-source-outcome',
    executionId: task.executionId,
    episodeId: current.latestEpisodeId!,
    expectedProblemRevision: current.revision,
    answer: { kind: 'USER_SOURCE', sourceRef },
  });
  expect(outcome.outcomeState).toBe('SATISFIED');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual(beforeOutcome);
  expect(core.stack.db.get("SELECT evidence_span_id FROM se_user_command_receipts WHERE typed_kind = 'PROBLEM_OUTCOME_V1'")).toEqual({
    evidence_span_id: span.evidenceSpanId,
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
  expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it.each(['CANCEL', 'DELETE'] as const)('rejects a late observation after %s before capturing a USER answer or a new execution grant', async (kind) => {
  const fixture = await startCapabilityHttpFixture(roots, cores, async () => ({
    ...readyProblemResult,
    kind: 'NEEDS_OBSERVATION',
    question: 'What did you observe?',
  }));
  const { core } = fixture;
  const problem = await fixture.create();
  const task = await fixture.accept(problem.problemId);
  await fixture.run();
  const waiting = core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
  const problemRevision = core.stack.capabilityCommands.readProblem(problem.problemId)!.revision;
  if (kind === 'CANCEL') core.stack.capabilityCommands.cancelTask('WORKSHOP', task.executionId, waiting.revision);
  else core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
  const counts = () => ({
    sources: core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources'),
    receipts: core.stack.db.get('SELECT COUNT(*) AS count FROM se_user_command_receipts'),
    grants: core.stack.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants'),
  });
  const before = counts();
  expect(() =>
    core.stack.capabilityCommands.continueTask('WORKSHOP', task.executionId, {
      requestId: 'late-answer',
      problemId: problem.problemId,
      requestRef: waiting.observationRequestRef!,
      expectedExecutionRevision: waiting.revision,
      expectedProblemRevision: problemRevision,
      answer: { kind: 'USER_TEXT', text: 'A late observation.' },
    }),
  ).toThrow();
  expect(counts()).toEqual(before);
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ac_continuation_cuts')).toEqual({ count: 0 });
  await fixture.run();
  expect(fixture.requests).toHaveLength(1);
});
