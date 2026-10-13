import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import type { JudgmentReviewOpportunity } from '../modules/cognition/judgment-review-contract.js';
import type { ReviewQuestionRequest } from '../modules/cognition/review-question-contract.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../modules/user-control/autonomy-envelope.js';
import { AutonomyPolicy } from '../modules/user-control/autonomy-policy.js';
import { startCapabilityHttpFixture } from '../test-support/capability-http-fixture.js';
import type { RunningCore } from './root.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function enable(core: RunningCore) {
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    proactiveReviewEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
    expectedProactiveReviewRevision: 0,
  });
}
function present(core: RunningCore, card: JudgmentReviewOpportunity, sessionId = 'task-review-session') {
  const prepared = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: card.opportunityId,
    expectedGeneration: card.generation,
    safeToInterrupt: true,
    sessionId,
  });
  if (prepared.state !== 'DELIVERY_UNCONFIRMED') return prepared;
  return core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: card.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
}

it('binds one question to a real completed task, preserves silence as unknown, and saves the exact USER answer before recording the outcome', async () => {
  const fixture = await startCapabilityHttpFixture(roots, cores);
  const { core, create, accept, run } = fixture;
  enable(core);
  const problem = await create('Check the release change without assuming causation.');
  const execution = await accept(problem.problemId);
  await run();
  expect(core.stack.capabilityCommands.readStatus('WORKSHOP', execution.executionId)).toMatchObject({ state: 'SUCCEEDED' });
  expect(
    core.stack.db.get(
      `SELECT problem.status, problem.latest_episode_id, episode.outcome_state, episode.execution_id
       FROM cg_problem_threads AS problem JOIN cg_problem_episodes AS episode ON episode.episode_id = problem.latest_episode_id
       WHERE problem.problem_id = ?`,
      problem.problemId,
    ),
  ).toMatchObject({ status: 'OPEN', outcome_state: 'UNKNOWN', execution_id: execution.executionId });
  expect(core.stack.p5Settings.reviewAllowed('OUTCOME')).toBe(true);
  const card = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  expect(core.stack.judgmentReviews.list()).toHaveLength(1);
  expect(card.target).toMatchObject({ kind: 'EPISODE', problemId: problem.problemId, executionId: execution.executionId });
  expect(card.questionIntent).toMatchObject({ targetVariable: 'TASK_OUTCOME', answerability: 'OBSERVABLE', burden: 'LOW' });
  const episodeId = card.target.kind === 'EPISODE' ? card.target.episodeId : '';
  expect(
    core.stack.db.get<{ outcome_state: string }>(
      'SELECT outcome_state FROM cg_problem_episodes WHERE episode_id = ? AND problem_id = ?',
      episodeId,
      problem.problemId,
    )?.outcome_state,
  ).toBe('UNKNOWN');
  const offered = present(core, card);
  expect(offered.state).toBe('OFFERED');
  expect(
    core.stack.db.get<{ outcome_state: string }>(
      'SELECT outcome_state FROM cg_problem_episodes WHERE episode_id = ? AND problem_id = ?',
      episodeId,
      problem.problemId,
    )?.outcome_state,
  ).toBe('UNKNOWN');
  const commandId = randomUUID();
  const answered = core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: card.opportunityId,
    expectedGeneration: offered.generation,
    commandId,
    text: '没有解决',
  });
  const source = core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [answered.answerEvidenceSpanId!] })
    .spans[0]!;
  expect(source).toMatchObject({ role: 'USER', quote: '没有解决' });
  expect(
    core.stack.db.get<{ outcome_state: string }>(
      'SELECT outcome_state FROM cg_problem_episodes WHERE episode_id = ? AND problem_id = ?',
      episodeId,
      problem.problemId,
    )?.outcome_state,
  ).toBe('UNSATISFIED');
  expect(core.stack.capabilityCommands.readStatus('WORKSHOP', execution.executionId)?.outcomeState).toBe('UNSATISFIED');
  await run(1);
  expect(core.stack.judgmentReviews.listPresentable(Date.now())).toEqual([]);
  expect(core.stack.judgmentReviews.findingFor(card.opportunityId)?.items).toMatchObject([{ target: card.target, kind: 'OUTCOME_ONLY' }]);
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes WHERE problem_id = ?', problem.problemId)).toEqual({ count: 1 });
  expect(fixture.requests).toHaveLength(1);
  expect(
    core.stack.judgmentReviewCommands.captureAnswer({ opportunityId: card.opportunityId, expectedGeneration: offered.generation, commandId, text: '没有解决' })
      .answerEvidenceSpanId,
  ).toBe(answered.answerEvidenceSpanId);
  const other = await create('Check another release without assuming the first answer applies.');
  const otherExecution = await accept(other.problemId);
  await run();
  const otherCard = core.stack.judgmentReviews
    .listPresentable(Date.now())
    .find((item) => item.target.kind === 'EPISODE' && item.target.problemId === other.problemId)!;
  const sourceCount = core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources');
  expect(() =>
    core.stack.judgmentReviewCommands.captureAnswer({
      opportunityId: otherCard.opportunityId,
      expectedGeneration: otherCard.generation,
      commandId,
      text: '没有解决',
    }),
  ).toThrow('JUDGMENT_REVIEW_ANSWER_CONFLICT');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual(sourceCount);
  expect(core.stack.capabilityCommands.readStatus('WORKSHOP', otherExecution.executionId)?.outcomeState).toBe('UNKNOWN');
});

it('permits only one necessary follow-up and keeps the original session, daily and weekly review budget', async () => {
  const { core, create, accept, run } = await startCapabilityHttpFixture(roots, cores);
  enable(core);
  const problem = await create();
  await accept(problem.problemId);
  await run();
  const card = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  const offered = present(core, card);
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: card.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: '不知道',
  });
  await run(1);
  const followup = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  expect(followup.target.kind).toBe('EXECUTION');
  expect(present(core, followup).reason).toBe('DELIVERY_BUDGET_EXHAUSTED');
  const nextDay = Date.now() + 25 * 60 * 60 * 1000;
  vi.spyOn(Date, 'now').mockReturnValue(nextDay);
  expect(core.stack.judgmentReviews.listPresentable(nextDay)).toEqual([]);
  const afterWeek = nextDay + 7 * 24 * 60 * 60 * 1000;
  vi.mocked(Date.now).mockReturnValue(afterWeek);
  const next = core.stack.judgmentReviews.listPresentable(afterWeek)[0]!;
  const second = present(core, next, 'next-week-review-session');
  expect(second.state).toBe('OFFERED');
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: next.opportunityId,
    expectedGeneration: second.generation,
    commandId: randomUUID(),
    text: '均不符合',
  });
  await run(1);
  expect(core.stack.judgmentReviews.listPresentable(afterWeek)).toEqual([]);
  expect(core.stack.db.get("SELECT COUNT(*) AS count FROM cg_judgment_review_opportunities WHERE target_kind IN ('EPISODE', 'EXECUTION')")).toEqual({
    count: 2,
  });
  expect(core.stack.capabilityCommands.readProblem(problem.problemId)?.status).toBe('OPEN');
});

it('uses the real REVIEW_QUESTION transport only for an overlong conditional follow-up, with exact sources and a separate grant', async () => {
  const requests: ReviewQuestionRequest[] = [];
  const fixture = await startCapabilityHttpFixture(roots, cores, undefined, undefined, async (request) => {
    requests.push(request);
    return {
      targetVariable: request.intent.targetVariable,
      evidenceRefs: [...request.intent.evidenceRefs],
      question: {
        zh: '在你给出的条件下，这次任务是否已经解决？也可以回答“不知道”或“均不符合”。',
        en: 'Under your stated conditions, has this task been solved? You may answer “I do not know” or “neither”.',
      },
    };
  });
  const { core, active, create, accept, run } = fixture;
  enable(core);
  const goal = `${'先检查时间条件和原始记录。'.repeat(14)}不要包含取消订单，也不能假设相关就是因果。`;
  const problem = await create(goal);
  await accept(problem.problemId);
  await run();
  const first = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  const offered = present(core, first);
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: first.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: '这些条件下结果仍不清楚。',
  });
  await run(1);
  expect(core.stack.judgmentReviews.listPresentable(Date.now())).toEqual([]);
  const pendingQuestion = core.stack.judgmentReviews.list().find((item) => item.target.kind === 'EXECUTION')!;
  const sourceIds = [...new Set(core.stack.sourceEvidence.evidenceProvenance(pendingQuestion.questionIntent!.evidenceRefs).items.map((item) => item.sourceId))];
  expect(sourceIds).toHaveLength(2);
  const grants = sourceIds.map((sourceId) =>
    core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        source: sourceId,
        processingLocation: 'REMOTE',
        provider: active.profileId,
        profileGeneration: active.generation,
        modelRole: 'LLM',
        modelPurpose: 'REVIEW_QUESTION',
        destinationFingerprint: active.destinationFingerprint,
      }),
    }),
  );
  expect(core.stack.judgmentReviews.listPresentable(Date.now())).toEqual([]);
  expect(core.stack.judgmentReviews.list().find((item) => item.target.kind === 'EXECUTION')?.state).toBe('QUESTION_PENDING');
  await run(1);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.intent.targetVariable).toContain('不要包含取消订单');
  expect(requests[0]?.spans.map((span) => span.quote)).toEqual([goal, '这些条件下结果仍不清楚。']);
  const followup = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  expect(followup.question?.zh).toContain('是否已经解决');
  expect(followup.modelAttemptState).toBe('SENT');
  const stored = core.stack.db.get<{ model_attempt_json: string }>(
    'SELECT model_attempt_json FROM cg_judgment_review_opportunities WHERE opportunity_id = ?',
    followup.opportunityId,
  )!;
  expect(
    JSON.parse(stored.model_attempt_json)
      .inputPermissions.map((permission: { permissionId: string }) => permission.permissionId)
      .sort(),
  ).toEqual(grants.map((grant) => grant.permissionId).sort());
  await run(2);
  expect(requests).toHaveLength(1);
});

it.each(['REVOKE', 'DELETE'] as const)('does not deliver a late question after %s, while retaining the actual sent-call usage', async (change) => {
  let release!: () => void;
  let markSent!: () => void;
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  const response = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fixture = await startCapabilityHttpFixture(roots, cores, undefined, undefined, async (request) => {
    markSent();
    await response;
    return {
      targetVariable: request.intent.targetVariable,
      evidenceRefs: [...request.intent.evidenceRefs],
      question: {
        zh: '在原条件下是否已经解决？也可以回答“不知道”。',
        en: 'Has it been solved under the original conditions? You may say “I do not know”.',
      },
    };
  });
  const { core, active, create, accept, run } = fixture;
  enable(core);
  const problem = await create(`${'先核对时间和取消条件。'.repeat(16)}不把相关误当因果。`);
  await accept(problem.problemId);
  await run();
  const first = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  const offered = present(core, first);
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: first.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: '不知道',
  });
  await run(1);
  const grant = core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: active.profileId,
      profileGeneration: active.generation,
      modelRole: 'LLM',
      modelPurpose: 'REVIEW_QUESTION',
      destinationFingerprint: active.destinationFingerprint,
    }),
  });
  core.stack.judgmentReviews.listPresentable(Date.now());
  const followup = core.stack.judgmentReviews.list().find((item) => item.target.kind === 'EXECUTION')!;
  const running = run(1);
  await sent;
  try {
    if (change === 'REVOKE') core.stack.dataLifecycle.revokeGrant(grant.permissionId);
    else core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
  } finally {
    release();
  }
  await running;
  const settled = core.stack.judgmentReviews.require(followup.opportunityId);
  expect(settled.question).toBeNull();
  expect(settled.state).toBe(change === 'DELETE' ? 'INVALIDATED' : 'DISMISSED');
  expect(settled.modelAttemptState).toBe('SENT');
  const fact = core.stack.db.get<{ model_attempt_json: string }>(
    'SELECT model_attempt_json FROM cg_judgment_review_opportunities WHERE opportunity_id = ?',
    followup.opportunityId,
  )!;
  expect(JSON.parse(fact.model_attempt_json).settlement).toMatchObject({ inputTokens: 100, outputTokens: 40 });
  expect(core.stack.judgmentReviews.listPresentable(Date.now())).toEqual([]);
});

it.each(['MISSING_GOAL', 'OUTSIDE_GOAL'] as const)('keeps question wording local when its complete Source cut is denied: %s', async (change) => {
  const requests: ReviewQuestionRequest[] = [];
  const { core, active, create, accept, run } = await startCapabilityHttpFixture(roots, cores, undefined, undefined, async (request) => {
    requests.push(request);
    throw new Error('question transport must be unreachable');
  });
  enable(core);
  const goal = `${'先检查时间条件和原始记录。'.repeat(14)}不要包含取消订单，也不能假设相关就是因果。`;
  const problem = await create(goal);
  await accept(problem.problemId);
  await run();
  const first = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  const offered = present(core, first);
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: first.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: '这些条件下结果仍不清楚。',
  });
  await run(1);
  expect(core.stack.judgmentReviews.listPresentable(Date.now())).toEqual([]);
  const question = core.stack.judgmentReviews.list().find((item) => item.target.kind === 'EXECUTION')!;
  const inputs = core.stack.sourceEvidence.read({
    mode: 'EXACT_SPANS',
    purpose: 'USER_INSPECTION',
    evidenceSpanIds: question.questionIntent!.evidenceRefs,
  }).spans;
  const goalSource = inputs.find((span) => span.quote === goal)!.sourceId;
  const answerSource = inputs.find((span) => span.quote !== goal)!.sourceId;
  expect(goalSource).not.toBe(answerSource);
  for (const sourceId of change === 'MISSING_GOAL' ? [answerSource] : [answerSource, goalSource]) {
    core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        source: sourceId,
        processingLocation: 'REMOTE',
        provider: active.profileId,
        profileGeneration: active.generation,
        modelRole: 'LLM',
        modelPurpose: 'REVIEW_QUESTION',
        destinationFingerprint: active.destinationFingerprint,
      }),
    });
  }
  if (change === 'OUTSIDE_GOAL') {
    const autonomy = new AutonomyPolicy(new SqliteConfigurationRepository(core.stack.db));
    autonomy.configure({
      mode: 'BOUNDED_AUTO',
      expectedRevision: autonomy.readEffective().revision,
      envelope: {
        version: 'autonomy-envelope-v1',
        sourceScope: { kind: 'SOURCE_SET', sourceIds: [answerSource] },
        agentRegistrationIds: [],
        models: [{ role: 'LLM', profileId: active.profileId, generation: active.generation, purposes: ['REVIEW_QUESTION'] }],
        capabilityLearning: false,
        useQualifiedCapabilities: false,
        automaticActivation: false,
        publicSearchAuthorization: null,
        ...AUTONOMY_RECOMMENDED_BUDGET,
      },
    });
  }
  await run(1);
  expect(requests).toEqual([]);
  const current = core.stack.judgmentReviews.require(question.opportunityId);
  expect(current.modelAttemptState).toBeNull();
  expect(current.reason).toBe('QUESTION_PERMISSION_UNAVAILABLE');
  expect(current.state).toBe('DISMISSED');
  expect(core.stack.capabilityCommands.readProblem(problem.problemId)?.status).toBe('OPEN');
});

it('reviews the corrected question without changing the original execution outcome or reviving an old association', async () => {
  const { core, create, accept, run } = await startCapabilityHttpFixture(roots, cores);
  enable(core);
  const from = await create('Original question');
  const to = await create('Correct question');
  const execution = await accept(from.problemId);
  await run();
  const episode = core.stack.db.get<{ episode_id: string; revision: number }>(
    'SELECT episode_id, revision FROM cg_problem_episodes WHERE execution_id = ?',
    execution.executionId,
  )!;
  const correct = (fromId: string, toId: string) => {
    const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM cg_problem_episodes WHERE episode_id = ?', episode.episode_id)!.revision;
    return core.stack.capabilityCommands.associations.correct({
      requestId: randomUUID(),
      episodeId: episode.episode_id,
      fromProblemId: fromId,
      toProblemId: toId,
      expectedEpisodeRevision: revision,
      expectedFromProblemRevision: core.stack.capabilityCommands.readProblem(fromId)!.revision,
      expectedToProblemRevision: core.stack.capabilityCommands.readProblem(toId)!.revision,
      explanation: 'The experience belongs to this question.',
    });
  };
  const correction = correct(from.problemId, to.problemId);
  const card = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  expect(card.target).toMatchObject({ problemId: to.problemId, episodeId: episode.episode_id });
  expect(card.questionIntent?.evidenceRefs).toContain(correction.evidence.evidenceSpanId);
  const offered = present(core, card);
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: card.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: '已解决',
  });
  expect(core.stack.capabilityCommands.readProblem(to.problemId)?.status).toBe('RESOLVED');
  expect(core.stack.capabilityCommands.readStatus('WORKSHOP', execution.executionId)?.outcomeState).toBe('UNKNOWN');
  correct(to.problemId, from.problemId);
  correct(from.problemId, to.problemId);
  expect(core.stack.judgmentReviews.targetReadable(card.opportunityId)).toBe(false);
  expect(core.stack.judgmentReviews.listPresentable(Date.now())).toEqual([]);
  expect(core.stack.judgmentReviews.list()).toHaveLength(1);
  expect(core.stack.capabilityCommands.readProblem(to.problemId)?.status).toBe('OPEN');
});

it('does not reuse an old question answer as a follow-up for the corrected association', async () => {
  const { core, create, accept, run } = await startCapabilityHttpFixture(roots, cores);
  enable(core);
  const from = await create('Original question');
  const to = await create('Correct question');
  const execution = await accept(from.problemId);
  await run();
  const card = core.stack.judgmentReviews.listPresentable(Date.now())[0]!;
  const offered = present(core, card);
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: card.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: '不知道',
  });
  await run(1);
  const episode = core.stack.db.get<{ episode_id: string; revision: number }>(
    'SELECT episode_id, revision FROM cg_problem_episodes WHERE execution_id = ?',
    execution.executionId,
  )!;
  core.stack.capabilityCommands.associations.correct({
    requestId: randomUUID(),
    episodeId: episode.episode_id,
    fromProblemId: from.problemId,
    toProblemId: to.problemId,
    expectedEpisodeRevision: episode.revision,
    expectedFromProblemRevision: core.stack.capabilityCommands.readProblem(from.problemId)!.revision,
    expectedToProblemRevision: core.stack.capabilityCommands.readProblem(to.problemId)!.revision,
    explanation: 'The experience belongs to this question.',
  });
  expect(core.stack.judgmentReviews.targetReadable(card.opportunityId)).toBe(false);
  expect(core.stack.judgmentReviews.listPresentable(Date.now())).toEqual([]);
  expect(core.stack.judgmentReviews.list()).toHaveLength(1);
});
