import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import type { RunningCore } from '../composition/root.js';
import type { DataUseGrant } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { droppedContextRevision, requestSourceBoundContext } from './source-bound-context-fixture.js';
import { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';

type AgentConnection = NonNullable<ReturnType<RunningCore['stack']['userControl']['getPrimaryAgentConnection']>>;

export function verifyBoundedEvolutionHistoryCleanup(core: RunningCore, connection: AgentConnection): void {
  const userId = core.stack.userControl.getState().userId;
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
  const programmeId = core.stack.evolution.summary().programmeId!;
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
  });
  const repository = new SqliteEvolutionRepository(core.stack.db, new EvolutionConfiguration(new SqliteConfigurationRepository(core.stack.db)));
  repository.freezeContextEvaluation({
    evaluationId: 'old-evaluation',
    programmeId,
    nowMs: 1,
    validUntilMs: Date.now() + 86_400_000,
    restoreEpoch: repository.currentRestoreEpoch(),
    analysisDay: '2026-01-01',
    baseline: { candidateId: null, evaluationId: null, budgetPercent: 100, policyRevision: 1 },
    units: Array.from({ length: 100 }, (_, index) => ({
      unitId: `old-unit-${index}`,
      groupId: `group-${index}`,
      split: index < 80 ? ('TRAINING' as const) : ('VERIFICATION' as const),
      feedbackRefs: [],
      runIds: [],
    })),
    dependencies: [],
  });
  core.stack.db.run("UPDATE ev_evaluations SET state = 'INVALIDATED' WHERE evaluation_id = 'old-evaluation'");
  for (let index = 0; index < 99; index += 1) {
    core.stack.db.run(
      `INSERT INTO ev_evaluations
       (evaluation_id,programme_id,mode,intent,target,state,metric_version,
        valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
       VALUES (?,?,'OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','NO_CANDIDATE','v1',?,0,'{}','{}','{}',?,?)`,
      `history-${index}`,
      programmeId,
      Date.now() + 86_400_000,
      index + 2,
      index + 2,
    );
  }
  expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('CAPACITY_CLEANUP');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 100 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units')).toEqual({ count: 0 });
  expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('SCANNED');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 99 });
}

function completeRenewalSourceDeletion(core: RunningCore, sourceId: string): void {
  const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
  if (target === null) throw new Error('renewal feedback deletion target missing');
  const requested = core.stack.sourceDeletionCommands.request({ sourceId, expectedSourceGeneration: target.sourceGeneration });
  expect(requested).toMatchObject({ status: 'pending', completed: false });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'SUSPENDED', reasonCode: 'SOURCE_DELETED' });
  let deletion = core.stack.dataLifecycle.sourceDeletionOperationView(requested.operationId);
  for (let quantum = 0; quantum < 200 && deletion?.status === 'pending'; quantum += 1) {
    deletion = core.stack.dataLifecycle.driveSourceDeletion(requested.operationId);
    expect(deletion.failure).toBeNull();
  }
  expect(deletion).toMatchObject({ status: 'completed', completed: true });
  expect(core.stack.sourceEvidence.inspectSource(sourceId)?.source.lifecycleState).toBe('CONTENT_REMOVED');
  expect(
    core.stack.db.get<{ attempts: number }>(
      "SELECT attempts FROM dl_lifecycle_participant_results WHERE operation_id = ? AND participant_name = 'EVOLUTION'",
      requested.operationId,
    ),
  ).toEqual({ attempts: 0 });
}

export async function verifyContextEvolutionContinuation(input: {
  readonly core: RunningCore;
  readonly connection: AgentConnection;
  readonly userId: string;
  readonly claimText: string;
  readonly contextGrant: DataUseGrant;
  readonly programmeId: string;
  readonly firstEvaluationId: string;
  readonly activatedCandidateId: string;
}): Promise<void> {
  const { core, connection, userId, claimText, contextGrant, programmeId, firstEvaluationId, activatedCandidateId } = input;
  for (let index = 0; index < 12; index += 1) {
    const nativeTurnId = `p4-context-second-turn-${index}`;
    const delivery = await requestSourceBoundContext(
      core,
      {
        conversationCaptureGeneration: 0,
        turnId: nativeTurnId,
        nativeTurnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'feedback-installation',
        agentSessionGeneration: 1,
        nativeSessionId: `p4-context-second-session-${Math.floor(index / 4)}`,
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: claimText,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(delivery.record.policyEvaluationId).toBe(firstEvaluationId);
    expect(delivery.delivery.outcome, JSON.stringify(delivery.delivery)).toBe('PREPARED');
    const pack = core.stack.db.get<{ pack_id: string }>(
      'SELECT pack_id FROM ct_context_packs WHERE run_id = ? ORDER BY created_at_ms DESC LIMIT 1',
      delivery.record.runId,
    );
    if (pack === undefined) throw new Error('second generation Context Pack missing');
    const irrelevantRevisionId = droppedContextRevision(core, pack.pack_id, 75, 50);
    core.stack.runFeedback.record({
      userId,
      runId: delivery.record.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [delivery.record.runId],
        primaryExposureId: delivery.delivery.exposureId,
        contextHelpfulness: 'HELPFUL',
        taskOutcome: 'ACHIEVED',
        reasonCodes: ['TOO_LONG'],
        itemJudgments: [{ packId: pack.pack_id, cognitiveRevisionId: irrelevantRevisionId, judgment: 'PROVIDED_IRRELEVANT' }],
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  const secondDay = Date.now() + 86_400_000;
  const secondScan = core.stack.evolution.scanFeedback(secondDay);
  expect(secondScan.state).toBe('SCANNED');
  expect(secondScan.inserted).toBeGreaterThanOrEqual(12);
  const second = core.stack.db.get<{ evaluation_id: string; candidate_id: string; baseline_candidate_id: string; state: string }>(
    'SELECT evaluation_id, candidate_id, baseline_candidate_id, state FROM ev_evaluations ORDER BY created_at_ms DESC LIMIT 1',
  );
  expect(second).toMatchObject({ state: 'QUEUED', baseline_candidate_id: activatedCandidateId });
  if (second === undefined) throw new Error('second generation evaluation missing');
  expect(
    core.stack.db.get<{ parent_candidate_id: string }>('SELECT parent_candidate_id FROM ev_candidates WHERE candidate_id = ?', second.candidate_id)
      ?.parent_candidate_id,
  ).toBe(activatedCandidateId);
  const secondClaim = core.stack.evolution.claimDue(secondDay, 1)[0];
  expect(secondClaim?.workId).toBe(`evaluation:${second.evaluation_id}`);
  await core.stack.evolution.executeClaim(secondClaim!, new AbortController().signal);
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', second.evaluation_id)?.state).toBe(
    'AWAITING_JUDGMENT',
  );
  for (const unit of core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    second.evaluation_id,
  )) {
    const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', second.evaluation_id)?.revision;
    if (revision === undefined) throw new Error('second generation revision missing');
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: second.evaluation_id,
        unitId: unit.unit_id,
        validityGeneration: 1,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  const secondRevision = core.stack.db.get<{ revision: number; state: string }>(
    'SELECT revision, state FROM ev_evaluations WHERE evaluation_id = ?',
    second.evaluation_id,
  );
  expect(secondRevision?.state).toBe('PASS');
  const secondActivation = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: second.evaluation_id,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: secondRevision!.revision,
    expectedPolicyRevision: 1,
  });
  expect(
    core.stack.db.get<{ previous_candidate_id: string; active_candidate_id: string }>(
      'SELECT previous_candidate_id, active_candidate_id FROM ev_policy_state WHERE programme_id = ?',
      programmeId,
    ),
  ).toEqual({ previous_candidate_id: activatedCandidateId, active_candidate_id: secondActivation.candidateId });
  const nextB = await requestSourceBoundContext(
    core,
    {
      conversationCaptureGeneration: 0,
      turnId: 'p4-context-second-learned-turn',
      nativeTurnId: 'p4-context-second-learned-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-context-second-learned-session',
      userId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      taskText: claimText,
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(nextB.record.policyEvaluationId).toBe(second.evaluation_id);
  expect(nextB.delivery.outcome).toBe('PREPARED');
  const observationEndsAt = core.stack.db.get<{ ends_at_ms: number }>(
    'SELECT ends_at_ms FROM ev_observations WHERE observation_id = ?',
    secondActivation.approvalId,
  )?.ends_at_ms;
  if (observationEndsAt === undefined) throw new Error('active observation missing');
  core.stack.evolution.scanFeedback(observationEndsAt + 1);
  expect(
    core.stack.db.get<{ state: string; result_json: string }>(
      'SELECT state, result_json FROM ev_observations WHERE observation_id = ?',
      secondActivation.approvalId,
    ),
  ).toMatchObject({ state: 'INCONCLUSIVE', result_json: expect.stringContaining('OBSERVATION_INCONCLUSIVE') });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(observationEndsAt + 2);
  try {
    core.stack.runFeedback.record({
      userId,
      runId: nextB.record.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [nextB.record.runId],
        primaryExposureId: nextB.delivery.exposureId,
        contextHelpfulness: 'HARMFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: [],
        itemJudgments: [],
        note: '',
        reportedBy: 'USER',
      },
    });
  } finally {
    clock.mockRestore();
  }
  expect(
    core.stack.db.get<{ state: string; reason_code: string }>('SELECT state, reason_code FROM ev_policy_state WHERE programme_id = ?', programmeId),
  ).toEqual({ state: 'ACTIVE', reason_code: 'HARMFUL_FEEDBACK' });
  expect(core.stack.evolution.activeContextPolicy(Date.now())?.candidateId).toBe(activatedCandidateId);
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_observations WHERE observation_id = ?', secondActivation.approvalId)).toEqual({
    state: 'REGRESSED',
  });
  const staleRefresh = await core.stack.agentRuntime.requestExplicitContext(
    {
      conversationCaptureGeneration: 0,
      runId: nextB.record.runId,
      baseExposureId: nextB.delivery.exposureId,
      requestId: randomUUID(),
      queryText: claimText,
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-context-second-learned-session',
      nativeTurnId: 'p4-context-second-learned-turn',
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(staleRefresh.delivery).toMatchObject({ outcome: 'REJECTED', detailCode: 'POLICY_CHANGED' });
  const resumed = await requestSourceBoundContext(
    core,
    {
      conversationCaptureGeneration: 0,
      turnId: 'p4-context-previous-restored-turn',
      nativeTurnId: 'p4-context-previous-restored-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-context-previous-restored-session',
      userId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      taskText: claimText,
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(resumed.record.policyCandidateId).toBe(activatedCandidateId);
  expect(resumed.delivery.outcome).toBe('PREPARED');
  for (let index = 0; index < 12; index += 1) {
    const nativeTurnId = `p4-context-renewal-turn-${index}`;
    const delivery = await requestSourceBoundContext(
      core,
      {
        conversationCaptureGeneration: 0,
        turnId: nativeTurnId,
        nativeTurnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'feedback-installation',
        agentSessionGeneration: 1,
        nativeSessionId: `p4-context-renewal-session-${Math.floor(index / 4)}`,
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: claimText,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(delivery.record.policyEvaluationId).toBe(firstEvaluationId);
    expect(delivery.delivery.outcome).toBe('PREPARED');
    const pack = core.stack.db.get<{ pack_id: string }>(
      'SELECT pack_id FROM ct_context_packs WHERE run_id = ? ORDER BY created_at_ms DESC LIMIT 1',
      delivery.record.runId,
    );
    if (pack === undefined) throw new Error('renewal Context Pack missing');
    const irrelevantRevisionId = droppedContextRevision(core, pack.pack_id, 75, 50);
    core.stack.runFeedback.record({
      userId,
      runId: delivery.record.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [delivery.record.runId],
        primaryExposureId: delivery.delivery.exposureId,
        contextHelpfulness: 'HELPFUL',
        taskOutcome: 'ACHIEVED',
        reasonCodes: ['TOO_LONG'],
        itemJudgments: [{ packId: pack.pack_id, cognitiveRevisionId: irrelevantRevisionId, judgment: 'PROVIDED_IRRELEVANT' }],
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  const renewalTime = Date.now() + 23 * 86_400_000;
  expect(core.stack.evolution.scanFeedback(renewalTime).state).toBe('SCANNED');
  const renewal = core.stack.db.get<{
    evaluation_id: string;
    candidate_id: string;
    intent: string;
    state: string;
  }>('SELECT evaluation_id, candidate_id, intent, state FROM ev_evaluations ORDER BY created_at_ms DESC LIMIT 1');
  expect(renewal).toMatchObject({
    candidate_id: activatedCandidateId,
    intent: 'RENEW_ACTIVE',
    state: 'QUEUED',
  });
  if (renewal === undefined) throw new Error('renewal evaluation missing');
  expect(
    core.stack.db.get<{ count: number; training: number }>(
      `SELECT COUNT(*) AS count, SUM(split = 'TRAINING') AS training
       FROM ev_evaluation_units WHERE evaluation_id = ?`,
      renewal.evaluation_id,
    ),
  ).toEqual({ count: 12, training: 0 });
  const renewalClaim = core.stack.evolution.claimDue(renewalTime, 1)[0];
  expect(renewalClaim?.workId).toBe(`evaluation:${renewal.evaluation_id}`);
  await core.stack.evolution.executeClaim(renewalClaim!, new AbortController().signal);
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id)?.state).toBe(
    'AWAITING_JUDGMENT',
  );
  for (const [index, unit] of core.stack.db
    .all<{ unit_id: string }>('SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal', renewal.evaluation_id)
    .entries()) {
    const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id)?.revision;
    if (revision === undefined) throw new Error('renewal evaluation revision missing');
    const judgment = {
      kind: 'AcceptabilityJudgmentV1' as const,
      judgmentId: randomUUID(),
      evaluationId: renewal.evaluation_id,
      unitId: unit.unit_id,
      validityGeneration: 1,
      choice: 'ACCEPTABLE' as const,
      note: '',
      reportedBy: 'USER' as const,
    };
    const input = {
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision,
      expectedJudgmentRevision: 0,
      judgment,
    };
    const result = core.stack.evolution.recordAcceptabilityJudgment(input);
    expect(result.evaluationState).toBe(index === 11 ? 'PASS' : 'AWAITING_JUDGMENT');
    expect(core.stack.evolution.recordAcceptabilityJudgment(input)).toEqual(result);
  }
  const renewalRevision = core.stack.db.get<{ revision: number; result_json: string }>(
    'SELECT revision, result_json FROM ev_evaluations WHERE evaluation_id = ?',
    renewal.evaluation_id,
  );
  expect(renewalRevision?.result_json).toContain('CONTINUATION_ACCEPTABLE');
  const renewed = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal.evaluation_id,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: renewalRevision!.revision,
    expectedPolicyRevision: 3,
  });
  expect(renewed.candidateId).toBe(activatedCandidateId);
  expect(
    core.stack.db.get<{ active_evaluation_id: string; previous_candidate_id: string | null }>(
      'SELECT active_evaluation_id, previous_candidate_id FROM ev_policy_state WHERE programme_id = ?',
      programmeId,
    ),
  ).toEqual({ active_evaluation_id: renewal.evaluation_id, previous_candidate_id: null });
  const afterRenewal = await requestSourceBoundContext(
    core,
    {
      conversationCaptureGeneration: 0,
      turnId: 'p4-context-after-renewal',
      nativeTurnId: 'p4-context-after-renewal',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-context-after-renewal-session',
      userId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      taskText: claimText,
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(afterRenewal.record.policyEvaluationId).toBe(renewal.evaluation_id);
  const renewalRefRow = core.stack.db.get<{ refs_json: string }>(
    'SELECT refs_json FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal LIMIT 1',
    renewal.evaluation_id,
  );
  if (renewalRefRow === undefined) throw new Error('renewal feedback ref missing');
  const renewalRef = (JSON.parse(renewalRefRow.refs_json) as { feedbackRefs: { sourceRef: string }[] }).feedbackRefs[0];
  if (renewalRef === undefined) throw new Error('renewal feedback command missing');
  const renewalHeader = core.stack.sourceEvidence.readEvolutionFeedbackHeader(renewalRef.sourceRef);
  if (renewalHeader === null) throw new Error('renewal feedback Source missing');
  completeRenewalSourceDeletion(core, renewalHeader.sourceId);
  for (let index = 0; index < 12; index += 1) {
    const nativeTurnId = `p4-context-requalify-turn-${index}`;
    const delivery = await requestSourceBoundContext(
      core,
      {
        conversationCaptureGeneration: 0,
        turnId: nativeTurnId,
        nativeTurnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'feedback-installation',
        agentSessionGeneration: 1,
        nativeSessionId: `p4-context-requalify-session-${Math.floor(index / 4)}`,
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: claimText,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(delivery.record.policyEvaluationId).toBeNull();
    expect(delivery.delivery.outcome).toBe('PREPARED');
    const pack = core.stack.db.get<{ pack_id: string }>(
      'SELECT pack_id FROM ct_context_packs WHERE run_id = ? ORDER BY created_at_ms DESC LIMIT 1',
      delivery.record.runId,
    );
    if (pack === undefined) throw new Error('requalification Context Pack missing');
    const irrelevantRevisionId = droppedContextRevision(core, pack.pack_id, 100, 75);
    core.stack.runFeedback.record({
      userId,
      runId: delivery.record.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [delivery.record.runId],
        primaryExposureId: delivery.delivery.exposureId,
        contextHelpfulness: 'NOT_HELPFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: ['TOO_LONG'],
        itemJudgments: [{ packId: pack.pack_id, cognitiveRevisionId: irrelevantRevisionId, judgment: 'PROVIDED_IRRELEVANT' }],
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  core.stack.evolution.scanFeedback(Date.now());
  const requalifyCommand = {
    commandId: randomUUID(),
    expectedProgrammeRevision: 1,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  };
  const requalification = core.stack.evolution.requalifySuspendedContext(requalifyCommand);
  expect(core.stack.evolution.requalifySuspendedContext(requalifyCommand)).toEqual(requalification);
  expect(
    core.stack.db.get<{ intent: string; candidate_id: string; baseline_candidate_id: string | null }>(
      'SELECT intent, candidate_id, baseline_candidate_id FROM ev_evaluations WHERE evaluation_id = ?',
      requalification.evaluationId,
    ),
  ).toEqual({ intent: 'REQUALIFY_SUSPENDED', candidate_id: activatedCandidateId, baseline_candidate_id: null });
  const requalifyClaim = core.stack.evolution.claimDue(Date.now(), 1)[0];
  expect(requalifyClaim?.workId).toBe(`evaluation:${requalification.evaluationId}`);
  await core.stack.evolution.executeClaim(requalifyClaim!, new AbortController().signal);
  for (const unit of core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    requalification.evaluationId,
  )) {
    const revision = core.stack.db.get<{ revision: number }>(
      'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
      requalification.evaluationId,
    )?.revision;
    if (revision === undefined) throw new Error('requalification revision missing');
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: requalification.evaluationId,
        unitId: unit.unit_id,
        validityGeneration: 1,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  const requalificationRevision = core.stack.db.get<{ revision: number; state: string }>(
    'SELECT revision, state FROM ev_evaluations WHERE evaluation_id = ?',
    requalification.evaluationId,
  );
  expect(requalificationRevision?.state).toBe('PASS');
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: requalification.evaluationId,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: requalificationRevision!.revision,
    expectedPolicyRevision: requalifyCommand.expectedPolicyRevision,
  });
  const afterRequalification = await requestSourceBoundContext(
    core,
    {
      conversationCaptureGeneration: 0,
      turnId: 'p4-context-after-requalification',
      nativeTurnId: 'p4-context-after-requalification',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-context-after-requalification-session',
      userId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      taskText: claimText,
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(afterRequalification.record.policyEvaluationId).toBe(requalification.evaluationId);
}
