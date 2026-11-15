import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { RunningCore } from '../src/composition/root.js';
import { exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { syntheticCapabilityGuardSource } from '../src/test-support/capability-applicability-fixture.js';
import { startCapabilityLearningHttpFixture } from '../src/test-support/capability-learning-http-fixture.js';

const object = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const number = { type: 'number' };
const measurement = { before: number, after: number, delta: number };
const output = object({
  claims: { type: 'array', maxItems: 1, items: object({ text: { type: 'string', maxLength: 8192 } }) },
  groups: { type: 'array', maxItems: 200, items: object({ group: { type: 'string', maxLength: 64 }, ...measurement }) },
  support: { type: 'string', maxLength: 32, enum: ['OBSERVED_CHANGE', 'INCOMPARABLE'] },
});
const evidence = object({ alias: { type: 'string', maxLength: 16 }, role: { type: 'string', maxLength: 64 }, quote: { type: 'string', maxLength: 4000 } });

// Hand-authored synthetic provider output for load measurement, never real model learning evidence.
const programme = `function transform(input) {
  const empty = {comparison:{before:null,after:null,delta:null},groups:[],support:'INCOMPARABLE',causality:'UNKNOWN'};
  const report = value => ({claims:[{text:JSON.stringify(value)}],groups:value.groups,support:value.support});
  let data;
  try { data = JSON.parse(input.evidence[0].quote); } catch { return report(empty); }
  if (!data.records || !data.comparable) return report(empty);
  const b0 = Date.parse(data.before.start), b1 = Date.parse(data.before.end);
  const a0 = Date.parse(data.after.start), a1 = Date.parse(data.after.end);
  const groups = {};
  for (const row of data.records) {
    const time = Date.parse(row.time);
    const before = time >= b0 && time < b1, after = time >= a0 && time < a1;
    if (!before && !after) continue;
    const factor = data.unitFactors[row.unit];
    if (row.value === null || factor === undefined) return report(empty);
    if (!groups[row.group]) groups[row.group] = {group:row.group,before:0,after:0,delta:0};
    groups[row.group][before ? 'before' : 'after'] += row.value * factor;
  }
  const rows = Object.values(groups);
  if (rows.length === 0) return report(empty);
  let before = 0, after = 0;
  for (const row of rows) { row.delta = row.after - row.before; before += row.before; after += row.after; }
  return report({comparison:{before,after,delta:after-before},groups:rows,support:'OBSERVED_CHANGE',causality:'UNKNOWN'});
}`;

function syntheticMeasurementBuild(trained: boolean) {
  const outputSchemaJson = JSON.stringify(output);
  return {
    kind: 'BUILT',
    specification: {
      title: 'Synthetic bounded change measurement',
      problemClass: 'CHANGE_EXPLANATION_V1',
      inputSchemaJson: JSON.stringify(object({ evidence: { type: 'array', maxItems: 22, items: evidence } })),
      outputSchemaJson,
      applicability: {
        requiredInputs: ['Comparable records'],
        conditions: ['Synthetic load corpus'],
        exclusions: ['Real learning benefit'],
        guard: syntheticCapabilityGuardSource(),
      },
      workflow: [
        { nodeId: 1, kind: 'read_evidence', next: 2 },
        { nodeId: 2, kind: 'compute', programId: 'measure', input: { nodeId: 1 }, outputSchemaJson, next: 3 },
        { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
      ],
      programs: [{ programId: 'measure', abi: 'JSON_PURE_V1', sourceUtf8: trained ? programme : 'function transform() { return {}; }' }],
      view: {
        components: [
          { kind: 'card', title: 'Comparability', fields: [{ label: 'Supported comparison', path: '/support' }] },
          {
            kind: 'table',
            title: 'Group measurements',
            path: '/groups',
            columns: [
              { label: 'Group', path: '/group' },
              { label: 'Before', path: '/before' },
              { label: 'After', path: '/after' },
              { label: 'Change', path: '/delta' },
            ],
          },
        ],
      },
      changeExplanation: 'Explicit synthetic provider output executes a bounded measurement; this is a load fixture, not model benefit evidence.',
    },
  };
}

export async function createCapabilityLoadCorpus(roots: string[], cores: RunningCore[], uiDir?: string) {
  const fixture = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async (request) => syntheticMeasurementBuild(request.trainingExamples.length > 0 || request.revisionFeedback !== undefined),
    uiDir,
  );
  const { core } = fixture,
    db = core.stack.db,
    commands = core.stack.capabilityCommands;
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: fixture.active.profileId,
      profileGeneration: fixture.active.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: fixture.active.destinationFingerprint,
    }),
  });
  const { attempt } = await fixture.learn(await fixture.create());
  await fixture.generate();
  await fixture.train();
  const evaluation = db.get<{ evaluation_id: string; candidate_id: string }>(
    'SELECT evaluation_id,candidate_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    attempt.learningAttemptId,
  )!;
  let simulatedQuotaDays = 0;
  for (let quantum = 0; quantum < 4000; quantum++) {
    const parent = core.stack.capabilityEvaluationWork,
      claim = parent.claimDue(Date.now(), 1)[0];
    if (claim !== undefined) await parent.executeClaim(claim, new AbortController().signal);
    const current = db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)!.state;
    if (!['QUEUED', 'RUNNING'].includes(current)) break;
    for (const lane of ['MODEL', 'MAINTENANCE'] as const) {
      const work = core.stack.action.work(lane),
        child = work.claimDue(Date.now(), 1)[0];
      if (child === undefined) continue;
      try {
        await work.executeClaim(child, new AbortController().signal);
      } catch (error) {
        work.failClaim(child, { errorCode: error instanceof Error ? error.message : 'LOAD_FIXTURE_FAILED' });
      }
    }
    if (db.get("SELECT 1 FROM ac_executions WHERE failure_code = 'WAIT_NEXT_DAY'") !== undefined) {
      // Quota simulation keeps all physical fee rows and cannot establish natural-day evidence.
      db.run('UPDATE ev_programme SET budget_day = ?', new Date(Date.now() - 86400000).toISOString().slice(0, 10));
      db.run("UPDATE ac_executions SET due_at_ms = 0,failure_code = NULL WHERE failure_code = 'WAIT_NEXT_DAY'");
      simulatedQuotaDays++;
    }
  }
  const result = db.get<{ state: string; result_json: string }>(
    'SELECT state,result_json FROM ev_evaluations WHERE evaluation_id = ?',
    evaluation.evaluation_id,
  )!;
  assert.equal(result.state, 'PASS', result.result_json);
  assert.equal(JSON.parse(result.result_json).state, 'QUALIFIED');
  const activation = await fixture.post(`/api/v1/improvements/capabilities/${evaluation.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: evaluation.evaluation_id,
    expectedSlotRevision: 0,
    expectedUcChoiceRevision: 0,
  });
  assert.equal(activation.status, 200, activation.body);
  const capabilityId = (JSON.parse(activation.body) as { capabilityId: string }).capabilityId;
  const completed: { problemId: string; executionId: string; question: string }[] = [];
  for (let index = 0; index < 1000; index++) {
    const question = `Synthetic bounded change analysis ${index}`,
      problem = commands.createProblem('WORKSHOP', { requestId: randomUUID(), question, sourceRefs: [], problemClass: 'CHANGE_EXPLANATION_V1' }),
      task = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'BASELINE' });
    for (let pass = 0; pass < 6; pass++) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
    assert.equal(commands.readStatus('WORKSHOP', task.executionId)?.state, 'SUCCEEDED');
    completed.push({ problemId: problem.problemId, executionId: task.executionId, question });
  }
  assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_problem_episodes')!.count, 1000);
  assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ac_executions WHERE purpose='TASK'")!.count, 1000);
  assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ev_policy_state WHERE slot_kind='TASK_CAPABILITY' AND state='ACTIVE'")!.count, 1);
  const question = JSON.stringify({
    before: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-02T00:00:00.000Z' },
    after: { start: '2026-01-02T00:00:00.000Z', end: '2026-01-03T00:00:00.000Z' },
    comparable: true,
    unitFactors: { base: 1 },
    records: [
      { time: '2026-01-01T12:00:00.000Z', group: 'synthetic-long-group-name-for-the-generated-table', value: 10, unit: 'base' },
      { time: '2026-01-02T12:00:00.000Z', group: 'synthetic-long-group-name-for-the-generated-table', value: 12, unit: 'base' },
    ],
  });
  const problem = commands.createProblem('WORKSHOP', { requestId: randomUUID(), question, sourceRefs: [], problemClass: 'CHANGE_EXPLANATION_V1' });
  const generatedTask = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: capabilityId });
  for (let pass = 0; pass < 6; pass++) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
  assert.equal(commands.readStatus('WORKSHOP', generatedTask.executionId)?.state, 'SUCCEEDED');
  return { ...fixture, completed, capabilityId, simulatedQuotaDays, generatedTask };
}
