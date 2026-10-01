import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import { SqliteCognitionProblemStore } from '../../adapters/sqlite/cognition-problem-store.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { startCapabilityHttpFixture, readyProblemResult } from '../../test-support/capability-http-fixture.js';

const ProductionProblemStore = (await import('../../../dist/adapters/sqlite/cognition-problem-store.js')).SqliteCognitionProblemStore;
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('serializes twenty identical HTTP goals and tasks with two exact Sources, rejects conflicting payloads and records the accepted episode', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores);
  const inputs = [await fixture.create('The current count is 12.'), await fixture.create('The previous count is 10.')];
  const sourceRefs = inputs.map((problem) => ({
    sourceId: problem.goalSourceId!,
    sourceRevisionId: problem.goalSourceRevisionId!,
    evidenceSpanId: problem.goalEvidenceSpanId!,
  }));
  const post = (path: string, body: unknown) =>
    loopbackHttp({ port: fixture.core.port, path, method: 'POST', headers: fixture.commandHeaders, body: JSON.stringify(body) });
  const goal = { requestId: randomUUID(), question: 'Why did the count change?', sourceRefs };
  const created = await Promise.all(Array.from({ length: 20 }, () => post('/api/v1/problems', goal)));
  expect(created.map((response) => response.status)).toEqual(Array(20).fill(201));
  const problemId = (JSON.parse(created[0]!.body) as { problemId: string }).problemId;
  expect(new Set(created.map((response) => (JSON.parse(response.body) as { problemId: string }).problemId)).size).toBe(1);
  expect((await post('/api/v1/problems', { ...goal, question: 'A conflicting question' })).status).toBe(409);
  const task = { requestId: randomUUID(), problemId, inputRefs: sourceRefs, method: 'AUTO' };
  const accepted = await Promise.all(Array.from({ length: 20 }, () => post('/api/v1/capability-executions', task)));
  expect(accepted.map((response) => response.status)).toEqual(Array(20).fill(202));
  const executionId = (JSON.parse(accepted[0]!.body) as { executionId: string }).executionId;
  expect(new Set(accepted.map((response) => (JSON.parse(response.body) as { executionId: string }).executionId)).size).toBe(1);
  expect((await post('/api/v1/capability-executions', { ...task, method: 'BASELINE' })).status).toBe(409);
  const { db, capabilityCommands } = fixture.core.stack;
  expect(capabilityCommands.readProblem(problemId)!.latestExecution?.executionId).toBe(executionId);
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_threads')).toEqual({ count: 3 });
  expect(db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 1 });
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
  expect(db.get('SELECT COUNT(*) AS count FROM ar_run_coordination_records')).toEqual({ count: 0 });
  expect(db.get("SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'GLOBAL_SEARCH'")).toEqual({ count: 0 });
  const episodeId = capabilityCommands.readProblem(problemId)!.latestEpisodeId;
  await fixture.run();
  expect(capabilityCommands.readProblem(problemId)!.latestEpisodeId).toBe(episodeId);
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
  expect(fixture.requests).toHaveLength(1);
  expect(fixture.requests[0]!.evidence.map((entry) => entry.quote)).toEqual([goal.question, 'The current count is 12.', 'The previous count is 10.']);
});

it('rolls back execution, local grant and current episode when the Cognition acceptance CAS fails', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores);
  const problem = await fixture.create();
  vi.spyOn(ProductionProblemStore.prototype, 'acceptEpisode').mockImplementation(() => {
    throw new Error('CAPABILITY_PROBLEM_REVISION_CONFLICT');
  });
  await expect(fixture.accept(problem.problemId)).rejects.toThrow('CAPABILITY_PROBLEM_REVISION_CONFLICT');
  const { db, capabilityCommands } = fixture.core.stack;
  expect(db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 0 });
  expect(db.get("SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'CAPABILITY_EXECUTION'")).toEqual({ count: 0 });
  expect(capabilityCommands.readProblem(problem.problemId)).toMatchObject({ revision: 1, latestEpisodeId: null });
});

it('keeps cancelled and failed accepted episodes without inferring user failure or manufacturing independent tasks', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores, async () => ({
    ...readyProblemResult,
    summary: 's'.repeat(2000),
    unknowns: Array(12).fill('u'.repeat(1176)),
  }));
  const problem = await fixture.create();
  const cancelled = await fixture.accept(problem.problemId);
  fixture.core.stack.capabilityCommands.cancelTask('WORKSHOP', cancelled.executionId, cancelled.revision);
  const failed = await fixture.accept(problem.problemId);
  await fixture.run();
  expect(fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', failed.executionId)).toMatchObject({
    state: 'FAILED',
    failureCode: 'ACTION_RESULT_BUDGET_EXCEEDED',
    outcomeState: 'UNKNOWN',
    output: null,
  });
  expect(fixture.core.stack.db.all('SELECT outcome_state, observability, independence_group, output_source_revision_id FROM cg_problem_episodes')).toEqual(
    Array(2).fill({ outcome_state: 'UNKNOWN', observability: 'UNKNOWN', independence_group: problem.problemId, output_source_revision_id: null }),
  );
  expect(fixture.core.stack.capabilityCommands.readProblem(problem.problemId)!.latestExecution?.executionId).toBe(failed.executionId);
  expect(fixture.core.stack.db.get("SELECT COUNT(*) AS count FROM se_sources WHERE source_kind = 'CAPABILITY_OUTPUT'")).toEqual({ count: 0 });
});

it('clears shared Source dependencies in bounded owner batches and publishes every changed problem and execution', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores);
  const shared = await fixture.create('Shared observation.');
  const ref = { sourceId: shared.goalSourceId!, sourceRevisionId: shared.goalSourceRevisionId!, evidenceSpanId: shared.goalEvidenceSpanId! };
  const commands = fixture.core.stack.capabilityCommands;
  for (let index = 0; index < 51; index += 1) {
    const problem = commands.createProblem('WORKSHOP', { requestId: randomUUID(), question: `Explain change ${index}.`, sourceRefs: [ref] });
    commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [ref], method: 'AUTO' });
  }
  const { db } = fixture.core.stack;
  const readModels = new ReadModelStore(db);
  const actionStore = new SqliteActionExecutionStore(db, readModels);
  const problems = new SqliteCognitionProblemStore(db, readModels);
  const sourceEvidenceRepository = new SqliteSourceEvidenceRepository(db, readModels);
  expect(sourceEvidenceRepository.markSourceDeletePending(ref.sourceId, 1)).toBe(true);
  const before = db.get<{ latest: number }>(
    "SELECT latest_written_owner_watermark AS latest FROM app_projection_watermarks WHERE projection_kind = 'WORKSHOP'",
  )!.latest;
  expect(actionStore.applySourceDeletion({ sourceId: ref.sourceId })).toBe(false);
  expect(db.get("SELECT COUNT(*) AS count FROM ac_executions WHERE state = 'INVALIDATED'")).toEqual({ count: 25 });
  expect(actionStore.applySourceDeletion({ sourceId: ref.sourceId })).toBe(false);
  expect(actionStore.applySourceDeletion({ sourceId: ref.sourceId })).toBe(true);
  expect(problems.applySourceDeletion({ sourceId: ref.sourceId })).toBe(false);
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_source_refs')).toEqual({ count: 26 });
  expect(problems.applySourceDeletion({ sourceId: ref.sourceId })).toBe(false);
  expect(problems.applySourceDeletion({ sourceId: ref.sourceId })).toBe(true);
  expect(db.get('SELECT COUNT(*) AS count FROM cg_problem_source_refs')).toEqual({ count: 0 });
  expect(
    db.get<{ latest: number }>("SELECT latest_written_owner_watermark AS latest FROM app_projection_watermarks WHERE projection_kind = 'WORKSHOP'")!.latest -
      before,
  ).toBe(103);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});
