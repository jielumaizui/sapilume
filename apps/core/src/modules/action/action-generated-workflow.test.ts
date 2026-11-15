import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import { SqliteCognitionProblemStore } from '../../adapters/sqlite/cognition-problem-store.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import type { RunningCore } from '../../composition/root.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { EvolutionConfiguration } from '../evolution/evolution-configuration.js';

const productionRuntimeFingerprint = (await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js')).capabilityRuntimeFingerprint;
const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each(['infer', 'compute'] as const)(
  'executes context, inference, a conditional edge and observation in isolated TRAIN and continued TASK through real owners ending in %s',
  async (kind) => {
    const seen: unknown[] = [];
    const f = await startCapabilityLearningHttpFixture(
      roots,
      cores,
      async () => {
        const base = syntheticCapabilityBuild();
        return {
          ...base,
          specification: {
            ...base.specification,
            programs: kind === 'compute' ? base.specification.programs : [],
            workflow: [
              { nodeId: 1, kind: 'read_evidence', next: 2 },
              { nodeId: 2, kind: 'select_context', input: { nodeId: 1 }, next: 3 },
              {
                nodeId: 3,
                kind: 'infer',
                input: { nodeId: 2 },
                instruction: 'Return the bounded observation question.',
                outputSchemaJson: JSON.stringify({
                  type: 'object',
                  properties: { question: { type: 'string', maxLength: 2000 } },
                  required: ['question'],
                  additionalProperties: false,
                }),
                next: 4,
              },
              { nodeId: 4, kind: 'request_observation', input: { nodeId: 3 }, questionPath: '/question', next: 5 },
              { nodeId: 5, kind: 'request_observation', input: { nodeId: 3 }, questionPath: '/question', next: 6 },
              {
                nodeId: 6,
                kind,
                input: { nodeId: 5 },
                ...(kind === 'infer' ? { instruction: 'Count available evidence; retain unknown observation.' } : { programId: 'count_evidence' }),
                outputSchemaJson: base.specification.outputSchemaJson,
                next: 7,
                branch: { path: '/count', equals: 1, next: 8 },
              },
              { nodeId: 7, kind: 'select_context', input: { nodeId: 1 }, next: 8 },
              { nodeId: 8, kind: 'emit_result', input: { nodeId: 6 }, next: null },
            ],
          },
        };
      },
      undefined,
      undefined,
      async (request) => {
        const input = JSON.parse(request.inputJson);
        seen.push(input);
        return request.instruction.startsWith('Return')
          ? { question: 'What changed?' }
          : { count: input.evidence.length, aliases: input.evidence.map((item: { alias: string }) => item.alias) };
      },
    );
    f.core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: f.core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: f.active.profileId,
        profileGeneration: f.active.generation,
        modelRole: 'LLM',
        modelPurpose: 'PROBLEM_ANALYSIS',
        destinationFingerprint: f.active.destinationFingerprint,
      }),
    });
    const learned = await f.learn(await f.create(), randomUUID(), 90);
    await f.generate();
    const before = f.core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources');
    await f.train();
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual(before);
    expect(seen).toContainEqual({ context: '' });
    if (kind === 'infer') expect(seen).toContainEqual(expect.objectContaining({ observation: 'UNAVAILABLE' }));
    const row = f.core.stack.db.get<{ candidate_id: string; evaluation_id: string }>(
      'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id=?',
      learned.attempt.learningAttemptId,
    )!;
    const held = f.core.stack.db.get<{ case_id: string }>(
      "SELECT case_id FROM ev_capability_cases WHERE evaluation_id=? AND split='VERIFICATION' LIMIT 1",
      row.evaluation_id,
    )!;
    const protectedCounts = [f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_sources'), f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_problem_episodes')];
    const trialId = f.core.stack.capabilityTrialExecution.issueTrial({ evaluationId: row.evaluation_id, caseId: held.case_id, arm: 'C', repeatIndex: 0 });
    for (let i = 0; i < 8; i++) {
      if (f.core.stack.db.get<{ state: string }>('SELECT state FROM ac_executions WHERE execution_id=?', trialId)?.state === 'SUCCEEDED') break;
      let work = f.core.stack.action.work('MAINTENANCE'),
        claim = work.claimDue(Date.now(), 1)[0];
      if (!claim) {
        work = f.core.stack.action.work('MODEL');
        claim = work.claimDue(Date.now(), 1)[0];
      }
      expect(claim?.workId).toBe(trialId);
      await work.executeClaim(claim!, new AbortController().signal);
    }
    expect(f.core.stack.db.get('SELECT state,output_source_id FROM ac_executions WHERE execution_id=?', trialId)).toEqual({
      state: 'SUCCEEDED',
      output_source_id: null,
    });
    expect([f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_sources'), f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_problem_episodes')]).toEqual(
      protectedCounts,
    );
    f.core.stack.db.run(
      "UPDATE ev_evaluations SET state='PASS',result_json=? WHERE evaluation_id=?",
      JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_WORKFLOW_FIXTURE' }),
      row.evaluation_id,
    );
    const activated = await f.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
      commandId: randomUUID(),
      evaluationId: row.evaluation_id,
      expectedSlotRevision: 0,
      expectedUcChoiceRevision: 0,
    });
    expect(activated.status, activated.body).toBe(200);
    const problem = await f.create();
    const accepted = await f.post('/api/v1/capability-executions', {
      requestId: randomUUID(),
      problemId: problem.problemId,
      inputRefs: [],
      method: JSON.parse(activated.body).capabilityId,
    });
    expect(accepted.status, accepted.body).toBe(202);
    const executionId = JSON.parse(accepted.body).executionId as string;
    const store = new SqliteActionExecutionStore(f.core.stack.db, new ReadModelStore(f.core.stack.db));
    const advance = async () => {
      for (const lane of ['MAINTENANCE', 'MODEL'] as const) {
        const work = f.core.stack.action.work(lane),
          claim = work.claimDue(Date.now(), 1)[0];
        if (claim) {
          expect(claim.workId).toBe(executionId);
          await work.executeClaim(claim, new AbortController().signal);
          return;
        }
      }
      throw new Error('Missing task claim');
    };
    for (let i = 0; i < 4; i++) await advance();
    const waiting = store.frozen(executionId)!;
    expect(waiting.state).toBe('WAITING_OBSERVATION');
    const currentProblem = f.core.stack.capabilityCommands.readProblem(problem.problemId)!;
    f.core.stack.capabilityCommands.continueTask('WORKSHOP', executionId, {
      requestId: randomUUID(),
      problemId: problem.problemId,
      requestRef: waiting.observationRequestRef!,
      expectedExecutionRevision: waiting.revision,
      expectedProblemRevision: currentProblem.revision,
      answer: { kind: 'USER_TEXT', text: 'I changed the threshold.' },
    });
    await advance();
    await advance();
    const secondWaiting = store.frozen(executionId)!;
    expect(secondWaiting.state).toBe('WAITING_OBSERVATION');
    expect(secondWaiting.observationRequestRef).not.toBe(waiting.observationRequestRef);
    const answered = f.core.stack.db.get<{ source_id: string }>(
      'SELECT source_id FROM se_capability_output_receipts WHERE evidence_span_id=?',
      waiting.observationRequestRef,
    )!;
    // Exercise CG deletion projection alone: an older answered request cannot replace the current wait.
    new SqliteCognitionProblemStore(f.core.stack.db, new ReadModelStore(f.core.stack.db)).applySourceDeletion({ sourceId: answered.source_id });
    expect(f.core.stack.capabilityCommands.readProblem(problem.problemId)?.status).toBe('WAITING_EVIDENCE');

    f.core.stack.capabilityCommands.continueTask('WORKSHOP', executionId, {
      requestId: randomUUID(),
      problemId: problem.problemId,
      requestRef: secondWaiting.observationRequestRef!,
      expectedExecutionRevision: secondWaiting.revision,
      expectedProblemRevision: f.core.stack.capabilityCommands.readProblem(problem.problemId)!.revision,
      answer: { kind: 'USER_TEXT', text: 'The earlier threshold was ten.' },
    });
    for (let i = 0; i < 4; i++) await advance();
    const cuts = f.core.stack.db.all<{ cut_id: string; parent_cut_id: string | null }>(
      'SELECT cut_id,parent_cut_id FROM ac_continuation_cuts WHERE execution_id=? ORDER BY sequence',
      executionId,
    );
    expect(cuts).toHaveLength(2);
    expect(cuts[1]!.parent_cut_id).toBe(cuts[0]!.cut_id);
    expect(store.frozen(executionId)!.currentRefs).toHaveLength(3);
    const repository = new SqliteEvolutionRepository(
      f.core.stack.db,
      new EvolutionConfiguration(new SqliteConfigurationRepository(f.core.stack.db)),
      f.core.stack.sourceEvidence,
    );
    const fact = repository
      .capabilityEpisodeFacts(f.core.stack.userControl.getState().userId, undefined, productionRuntimeFingerprint())
      .find((fact) => fact.executionId === executionId)!;
    expect(fact.inputRefs).toEqual(
      store.frozen(executionId)!.currentRefs.map(({ sourceId, sourceRevisionId, evidenceSpanId }) => ({ sourceId, sourceRevisionId, evidenceSpanId })),
    );
    expect(fact.guardResults).toEqual([expect.objectContaining({ currentCutDigest: store.frozen(executionId)!.currentCutDigest, verdict: 'APPLICABLE' })]);

    expect(store.frozen(executionId)?.state).toBe('SUCCEEDED');
    if (kind === 'infer') expect(seen).toContainEqual(expect.objectContaining({ observation: 'AVAILABLE' }));
    expect(f.core.stack.db.get("SELECT COUNT(*) AS count FROM ac_model_attempts WHERE execution_id=? AND state='RESULT_COMMITTED'", executionId)).toEqual({
      count: kind === 'infer' ? 2 : 1,
    });
    expect(f.core.stack.capabilityCommands.readStatus('WORKSHOP', executionId)?.output).not.toBeNull();
    const result = f.core.stack.capabilityCommands.readStatus('WORKSHOP', executionId)!.analysisResult!;
    expect(result.claims[0]).toMatchObject({
      kind: kind === 'infer' ? 'HYPOTHESIS' : 'COMPUTED',
      computationStepRef: kind === 'infer' ? null : `${executionId}:6:1`,
    });
    if (kind === 'compute') {
      expect(result.methodResult!.output).toMatchObject({ count: 3 });
      expect(result.claims[0]!.conditions.join(' ')).not.toContain('unverified inference');
    }
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30000,
);

it.each([
  { window: 30, calls: 0 },
  { window: 90, calls: 2 },
])('enforces the frozen $window-day effect envelope and shared model-call bound', async ({ window, calls }) => {
  let sent = 0;
  const f = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () => {
      const base = syntheticCapabilityBuild();
      return {
        ...base,
        specification: {
          ...base.specification,
          programs: [],
          workflow: [
            { nodeId: 1, kind: 'read_evidence', next: 2 },
            ...[2, 3, 4].map((nodeId) => ({
              nodeId,
              kind: 'infer',
              input: { nodeId: nodeId - 1 },
              instruction: 'Return a bounded result.',
              outputSchemaJson: base.specification.outputSchemaJson,
              next: nodeId + 1,
            })),
            { nodeId: 5, kind: 'emit_result', input: { nodeId: 4 }, next: null },
          ],
        },
      };
    },
    undefined,
    undefined,
    async () => {
      sent++;
      return { count: 1, aliases: ['e0'] };
    },
  );
  f.core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: f.core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: f.active.profileId,
      profileGeneration: f.active.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: f.active.destinationFingerprint,
    }),
  });
  const learned = await f.learn(await f.create(), randomUUID(), window);
  await f.generate();
  if (window === 30) {
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
    expect((await f.read(learned.attempt.learningAttemptId)).state).toBe('FAILED');
  } else {
    await expect(f.train()).rejects.toThrow('ACTION_MODEL_BUDGET_EXHAUSTED');
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ev_model_attempts WHERE action_execution_id IS NOT NULL AND sent_at_ms IS NOT NULL')).toEqual({
      n: 2,
    });
  }
  expect(sent).toBe(calls);
});
