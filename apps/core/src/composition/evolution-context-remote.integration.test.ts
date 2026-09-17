import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { openControlCenter } from './control-center-launcher.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { loopbackHttp } from '../test-support/core-start-fixture.js';
import { verifyMixedContextRetryRenewal } from './evolution-mixed-renewal-fixture.js';
import {
  cleanupRemoteContextCores,
  deleteSharedRouteTrainingSource,
  recordNativeContextUnit,
  verifyRemoteShadowDeletionRace,
  captureControlledContextSource,
  startRemoteContextCore,
} from '../test-support/evolution-context-remote-fixture.js';

afterEach(cleanupRemoteContextCores);

it('replays exact and controlled native Source input and accounts for shared remote embedding attempts', async () => {
  const { core, userId, connection, captureGrant, contextGrant, taskText, embeddingCalls, recordNativeUnit, holdEmbedding } = await startRemoteContextCore();
  const modelOwners = core.stack.ownerWorkRegistry.participantsForLane('MODEL').map((entry) => entry.participantId);
  expect(modelOwners.indexOf('cognition')).toBeGreaterThanOrEqual(0);
  expect(modelOwners.indexOf('evolution-context-model')).toBeGreaterThan(modelOwners.indexOf('cognition'));
  for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'first');
  const controlledText = 'Controlled synthetic policy query';
  const controlledSource = captureControlledContextSource({
    core,
    userId,
    agentRegistrationId: connection.agentRegistrationId,
    captureGeneration: captureGrant.generation,
    taskText: controlledText,
  });
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, enabled: true, remoteAttemptBudget: 20 });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('Evolution programme missing');
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
  });
  const beforeCreate = core.stack.evolution.overview();
  if (beforeCreate.policy === null) throw new Error('Evolution policy missing');
  const create = {
    commandId: randomUUID(),
    intent: 'NEW_CANDIDATE' as const,
    component: 'CONTEXT_SELECTION_V1' as const,
    inputScope: {
      kind: 'CONTROLLED_NEW' as const,
      sourceId: controlledSource.sourceId,
      sourceRevisionId: controlledSource.sourceRevisionId,
      evidenceSpanId: controlledSource.evidenceSpanId,
    },
    expectedCommandGeneration: beforeCreate.commandGeneration,
    expectedBaselineRevision: beforeCreate.policy.revision,
  };
  const created = core.stack.evolution.createContextEvaluation(create);
  expect(created).toMatchObject({ evaluationId: expect.any(String), state: 'QUEUED', workId: expect.any(String) });
  expect(core.stack.evolution.createContextEvaluation(create)).toEqual(created);
  expect(() => core.stack.evolution.createContextEvaluation({ ...create, commandId: randomUUID() })).toThrow();
  expect(core.stack.evolution.summary().signalCount).toBe(12);
  const evaluation = core.stack.db.get<{ evaluation_id: string; state: string; candidate_id: string | null }>(
    'SELECT evaluation_id, state, candidate_id FROM ev_evaluations WHERE mode = ?',
    'OFFLINE',
  );
  expect(evaluation).toMatchObject({ state: 'QUEUED', candidate_id: expect.any(String) });
  expect(evaluation!.evaluation_id).toBe(created.evaluationId);
  expect(core.stack.db.get('SELECT next_step FROM ev_work WHERE evaluation_id = ?', evaluation!.evaluation_id)).toEqual({ next_step: 'SELECT' });
  for (let pass = 0; pass < 120; pass += 1) {
    const worked = await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    if (worked === 0) break;
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation!.evaluation_id)).toEqual({ state: 'AWAITING_JUDGMENT' });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE candidate_result_json IS NOT NULL')).toEqual({ count: 13 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE state = ?', 'COMPLETED')).toEqual({ count: 13 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ct_model_call_facts WHERE call_kind = ? AND state = ?', 'QUERY_EMBEDDING', 'COMPLETED')).toEqual({
    count: 12,
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE input_tokens = ? AND output_tokens IS NULL', 7)).toEqual({ count: 13 });
  expect(core.stack.db.get('SELECT budget_attempts FROM ev_programme WHERE programme_id = ?', programmeId)).toEqual({ budget_attempts: 13 });
  expect(embeddingCalls).toContain(controlledText);
  expect(embeddingCalls).toHaveLength(30);
  const controlledUnit = core.stack.db.get<{ group_id: string; split: string; refs_json: string; baseline_result_json: string; candidate_result_json: string }>(
    `SELECT group_id, split, refs_json, baseline_result_json, candidate_result_json FROM ev_evaluation_units
     WHERE evaluation_id = ? AND refs_json LIKE ?`,
    created.evaluationId,
    `%${controlledSource.sourceId}%`,
  );
  expect(controlledUnit).toBeDefined();
  expect(controlledUnit!.split).toBe('VERIFICATION');
  expect(
    core.stack.db.get(
      `SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND group_id = ? AND split = 'TRAINING'`,
      created.evaluationId,
      controlledUnit!.group_id,
    ),
  ).toEqual({ count: 0 });
  expect(JSON.parse(controlledUnit!.refs_json)).toMatchObject({
    feedbackRefs: [],
    runIds: [],
    controlledInput: {
      sourceId: controlledSource.sourceId,
      sourceRevisionId: controlledSource.sourceRevisionId,
      evidenceSpanId: controlledSource.evidenceSpanId,
    },
  });
  expect(controlledUnit!.refs_json).not.toContain(controlledText);
  expect(controlledUnit!.refs_json).not.toContain(createHash('sha256').update(controlledText).digest('hex'));
  expect(controlledUnit!.baseline_result_json).toBeTruthy();
  expect(controlledUnit!.candidate_result_json).toBeTruthy();
  const units = core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    evaluation!.evaluation_id,
  );
  for (const unit of units) {
    const revision = core.stack.db.get<{ revision: number }>(
      'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
      evaluation!.evaluation_id,
    )?.revision;
    if (revision === undefined) throw new Error('evaluation revision missing');
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: evaluation!.evaluation_id,
        unitId: unit.unit_id,
        validityGeneration: 1,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation!.evaluation_id)).toEqual({ state: 'PASS' });
  const beforeShadowCalls = embeddingCalls.length;
  const shadow = core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId: evaluation!.candidate_id!,
    expectedBaselineRevision: 0,
  });
  await recordNativeContextUnit(
    {
      core,
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      captureGeneration: captureGrant.generation,
      contextGeneration: contextGrant.generation,
      taskText,
    },
    0,
    'shadow',
    false,
  );
  expect(embeddingCalls).toHaveLength(beforeShadowCalls + 1);
  expect(core.stack.db.get('SELECT observed_unit_count FROM ev_observations WHERE observation_id = ?', shadow.shadowId)).toEqual({ observed_unit_count: 1 });
  for (let pass = 0; pass < 12; pass += 1) {
    const worked = await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    if (worked === 0) break;
  }
  expect(
    core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND candidate_result_json IS NOT NULL', shadow.shadowId),
  ).toEqual({ count: 1 });
  expect(embeddingCalls).toHaveLength(beforeShadowCalls + 2);
  const shadowRevision = core.stack.evolution.overview().shadow?.revision;
  if (shadowRevision === undefined) throw new Error('remote shadow revision missing');
  core.stack.evolution.cancelShadow({ commandId: randomUUID(), shadowId: shadow.shadowId, expectedSessionRevision: shadowRevision });
  await verifyRemoteShadowDeletionRace({
    core,
    userId,
    agentRegistrationId: connection.agentRegistrationId,
    captureGeneration: captureGrant.generation,
    contextGeneration: contextGrant.generation,
    taskText,
    candidateId: evaluation!.candidate_id!,
    holdEmbedding,
  });
  core.stack.cognitionVectorGeneration.requestRebuild();
  for (let pass = 0; pass < 30 && core.stack.cognitionVectorGeneration.status().readiness === 'BUILDING'; pass += 1) {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  }
  expect(core.stack.cognitionVectorGeneration.status().readiness).toBe('CURRENT');
  const evaluationRevision = core.stack.db.get<{ revision: number }>(
    'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
    evaluation!.evaluation_id,
  )?.revision;
  if (evaluationRevision === undefined) throw new Error('passed evaluation revision missing');
  const activated = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: evaluation!.evaluation_id,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: evaluationRevision,
    expectedPolicyRevision: 0,
  });
  expect(activated.candidateId).toBe(evaluation!.candidate_id);
  const renewalTime = Date.now() + 23 * 86_400_000;
  vi.spyOn(Date, 'now').mockReturnValue(renewalTime);
  const renewalSources: string[] = [];
  for (let index = 0; index < 12; index += 1) renewalSources.push(await recordNativeUnit(index, 'renewal'));
  expect(core.stack.evolution.scanFeedback(renewalTime).state).toBe('SCANNED');
  const renewal = core.stack.db.get<{ evaluation_id: string; state: string; candidate_id: string; intent: string }>(
    `SELECT evaluation_id, state, candidate_id, intent FROM ev_evaluations WHERE intent = 'RENEW_ACTIVE' ORDER BY created_at_ms DESC LIMIT 1`,
  );
  expect(renewal).toMatchObject({ state: 'QUEUED', intent: 'RENEW_ACTIVE', candidate_id: activated.candidateId });
  expect(core.stack.db.get('SELECT next_step FROM ev_work WHERE evaluation_id = ?', renewal!.evaluation_id)).toEqual({ next_step: 'SELECT' });
  for (let pass = 0; pass < 120; pass += 1) {
    const worked = await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    if (worked === 0) break;
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal!.evaluation_id)).toEqual({ state: 'AWAITING_JUDGMENT' });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE state = ?', 'COMPLETED')).toEqual({ count: 27 });
  const renewalUnits = core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    renewal!.evaluation_id,
  );
  expect(renewalUnits).toHaveLength(12);
  for (const unit of renewalUnits) {
    const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', renewal!.evaluation_id)?.revision;
    if (revision === undefined) throw new Error('renewal revision missing');
    core.stack.evolution.recordAcceptabilityJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'AcceptabilityJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: renewal!.evaluation_id,
        unitId: unit.unit_id,
        validityGeneration: 1,
        choice: 'ACCEPTABLE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal!.evaluation_id)).toEqual({ state: 'PASS' });
  const renewalRevision = core.stack.db.get<{ revision: number }>(
    'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
    renewal!.evaluation_id,
  )?.revision;
  if (renewalRevision === undefined) throw new Error('passed renewal revision missing');
  const renewed = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal!.evaluation_id,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: renewalRevision,
    expectedPolicyRevision: 1,
  });
  expect(renewed.candidateId).toBe(activated.candidateId);
  expect(core.stack.db.get('SELECT active_evaluation_id FROM ev_policy_state WHERE programme_id = ?', programmeId)).toEqual({
    active_evaluation_id: renewal!.evaluation_id,
  });
  const deletionTarget = core.stack.sourceEvidence.findSourceDeletionTarget(renewalSources[0]!);
  if (deletionTarget === null) throw new Error('renewal Source deletion target missing');
  const deletion = core.stack.sourceDeletionCommands.request({
    sourceId: renewalSources[0]!,
    expectedSourceGeneration: deletionTarget.sourceGeneration,
  });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'SUSPENDED', reasonCode: 'SOURCE_DELETED' });
  let deletionView = core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
  for (let pass = 0; pass < 200 && deletionView?.status !== 'completed'; pass += 1) {
    deletionView = core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
  }
  expect(deletionView?.status).toBe('completed');
  core.stack.cognitionVectorGeneration.requestRebuild();
  for (let pass = 0; pass < 30 && core.stack.cognitionVectorGeneration.status().readiness === 'BUILDING'; pass += 1) {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  }
  expect(core.stack.cognitionVectorGeneration.status().readiness).toBe('CURRENT');
  const requalificationTime = renewalTime + 86_400_000;
  vi.mocked(Date.now).mockReturnValue(requalificationTime);
  for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'requalification');
  expect(core.stack.evolution.scanFeedback(requalificationTime).state).toBe('SCANNED');
  const suspendedPolicy = core.stack.evolution.overview().policy;
  if (suspendedPolicy === null) throw new Error('suspended policy missing');
  const requalification = core.stack.evolution.requalifySuspendedContext({
    commandId: randomUUID(),
    expectedProgrammeRevision: 1,
    expectedPolicyRevision: suspendedPolicy.revision,
  });
  expect(core.stack.db.get('SELECT next_step FROM ev_work WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({ next_step: 'SELECT' });
  for (let pass = 0; pass < 120; pass += 1) {
    const worked = await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    if (worked === 0) break;
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({
    state: 'AWAITING_JUDGMENT',
  });
  expect(
    core.stack.db.get(
      `SELECT COUNT(*) AS count FROM ev_model_attempts AS attempt
       JOIN ev_work AS work ON work.work_id = attempt.work_id
       WHERE work.evaluation_id = ? AND attempt.state = 'COMPLETED'`,
      requalification.evaluationId,
    ),
  ).toEqual({ count: 12 });
  const requalificationUnits = core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    requalification.evaluationId,
  );
  expect(requalificationUnits).toHaveLength(12);
  for (const unit of requalificationUnits) {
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
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({ state: 'PASS' });
  const requalificationRevision = core.stack.db.get<{ revision: number }>(
    'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
    requalification.evaluationId,
  )?.revision;
  if (requalificationRevision === undefined) throw new Error('passed requalification revision missing');
  const requalified = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: requalification.evaluationId,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: requalificationRevision,
    expectedPolicyRevision: suspendedPolicy.revision,
  });
  expect(requalified.candidateId).toBe(activated.candidateId);
  expect(core.stack.db.get('SELECT state, active_evaluation_id FROM ev_policy_state WHERE programme_id = ?', programmeId)).toEqual({
    state: 'ACTIVE',
    active_evaluation_id: requalification.evaluationId,
  });
}, 20_000);

it('renews an approved Context and retry bundle with new evidence for both consumers', async () => {
  const { core, userId, connection, captureGrant, recordNativeUnit } = await startRemoteContextCore();
  for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'mixed-first');
  const controlled = captureControlledContextSource({
    core,
    userId,
    agentRegistrationId: connection.agentRegistrationId,
    captureGeneration: captureGrant.generation,
    taskText: 'Mixed Context candidate query',
  });
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, enabled: true, remoteAttemptBudget: 20 });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('mixed programme missing');
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
  });
  const overview = core.stack.evolution.overview();
  const created = core.stack.evolution.createContextEvaluation({
    commandId: randomUUID(),
    intent: 'NEW_CANDIDATE',
    component: 'CONTEXT_SELECTION_V1',
    inputScope: {
      kind: 'CONTROLLED_NEW',
      sourceId: controlled.sourceId,
      sourceRevisionId: controlled.sourceRevisionId,
      evidenceSpanId: controlled.evidenceSpanId,
    },
    expectedCommandGeneration: overview.commandGeneration,
    expectedBaselineRevision: overview.policy!.revision,
  });
  for (let pass = 0; pass < 120; pass += 1) {
    if ((await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] })) === 0) break;
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'AWAITING_JUDGMENT' });
  const units = core.stack.db.all<{ unit_id: string }>('SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ?', created.evaluationId);
  for (const unit of units) {
    const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId);
    if (revision === undefined) throw new Error('mixed Context revision missing');
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision.revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: created.evaluationId,
        unitId: unit.unit_id,
        validityGeneration: 1,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  const ready = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId);
  if (ready === undefined) throw new Error('mixed Context approval missing');
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: created.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: ready.revision,
    expectedPolicyRevision: overview.policy!.revision,
  });
  const initialTime = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(initialTime);
  await verifyMixedContextRetryRenewal(core, userId, programmeId, recordNativeUnit);
});

it.each(['renewal', 'requalification'] as const)(
  'keeps the complete A to B route and Context bundle through %s',
  async (scenario) => {
    const { core, userId, connection, active: a, captureGrant, recordNativeUnit } = await startRemoteContextCore();
    for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'route-context-first');
    let programmeId: string | null = null;
    const trainingSources: string[] = [];
    const grantedSources = new Set<string>();
    const grantSource = (sourceId: string) => {
      if (programmeId === null || grantedSources.has(sourceId)) return;
      core.stack.dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId, scope: exactDataUseScope({ operation: programmeId, source: sourceId }) });
      grantedSources.add(sourceId);
    };
    const grantAllSources = () => {
      for (const row of core.stack.db.all<{ source_id: string }>('SELECT source_id FROM se_sources')) grantSource(row.source_id);
    };
    const bSaved = await core.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId: 'p4-route-B',
      credential: { action: 'clear' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
    });
    const b = await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: bSaved.profileId, expectedGeneration: bSaved.generation });
    for (const profile of [a, b]) {
      core.stack.dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: profile.profileId,
          profileGeneration: profile.generation,
          modelRole: 'LLM',
          modelPurpose: 'EVOLUTION_EVALUATION',
          destinationFingerprint: profile.destinationFingerprint,
        }),
      });
      if (profile.profileId === b.profileId)
        core.stack.dataLifecycle.grantUse({
          useKind: 'MODEL_PROCESSING',
          userId,
          scope: exactDataUseScope({
            processingLocation: 'REMOTE',
            provider: profile.profileId,
            profileGeneration: profile.generation,
            modelRole: 'LLM',
            modelPurpose: 'COGNITION_INTERPRETATION',
            destinationFingerprint: profile.destinationFingerprint,
          }),
        });
    }
    const drainMaintenance = async () => {
      for (let pass = 0; pass < 20; pass += 1) if ((await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })) === 0) break;
    };
    const recordRouteOperation = async (index: number, cohort: string) => {
      const run = core.stack.agentRuntime.ensureNativeRun({
        turnId: `${cohort}-turn-${index}`,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'route-context-installation',
        agentSessionGeneration: 1,
        nativeSessionId: `${cohort}-session-${index}`,
        nativeTurnId: `${cohort}-turn-${index}`,
      }).record;
      const source = core.stack.runFeedback.record({
        userId,
        runId: run.runId,
        exposureId: null,
        commandId: randomUUID(),
        text: `Use independent ${cohort} route instruction ${index}.`,
      });
      if (programmeId === null) trainingSources.push(source.sourceId);
      else grantSource(source.sourceId);
      await drainMaintenance();
      const result = await core.stack.commandRouter.submitBrowserCommand({
        kind: 'REMEMBER',
        commandText: `Remember ${cohort} route instruction ${index}.`,
        callerIdempotencyKey: `${cohort}-remember-${index}`,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
      });
      expect(result, JSON.stringify(result)).toMatchObject({ finalResult: 'SAVED' });
    };
    const drainEvaluation = async (evaluationId: string) => {
      for (let pass = 0; pass < 200; pass += 1) {
        if (core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluationId)?.state !== 'QUEUED') break;
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
        const work = core.stack.db.get<{ wait_reason: string | null; next_due_at_ms: number }>(
          'SELECT wait_reason, next_due_at_ms FROM ev_work WHERE evaluation_id = ?',
          evaluationId,
        );
        if (work?.wait_reason === 'WAIT_NEXT_DAY') vi.setSystemTime(work.next_due_at_ms);
      }
      const state = core.stack.db.get<{ state: string; result_json: string | null }>(
        'SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?',
        evaluationId,
      );
      expect(state?.state, JSON.stringify(state)).toBe('AWAITING_JUDGMENT');
    };
    const approve = (evaluationId: string) => {
      const evaluation = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', evaluationId);
      if (evaluation === undefined) throw new Error('route Context approval missing');
      return core.stack.evolution.activateContext({
        commandId: randomUUID(),
        evaluationId,
        expectedProgrammeRevision: core.stack.evolution.summary().revision,
        expectedEvaluationRevision: evaluation.revision,
        expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
      });
    };
    const rebuildVector = async () => {
      await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
      expect(core.stack.cognitionLexicalIndex.projectionStatus().isCurrent).toBe(true);
      core.stack.cognitionVectorGeneration.requestRebuild();
      for (let pass = 0; pass < 60 && core.stack.cognitionVectorGeneration.status().readiness === 'BUILDING'; pass += 1)
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      expect(core.stack.cognitionVectorGeneration.status().readiness).toBe('CURRENT');
    };
    for (let index = 0; index < 12; index += 1) await recordRouteOperation(index, 'route-context-training');
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, enabled: true, remoteAttemptBudget: 20 });
    programmeId = core.stack.evolution.summary().programmeId;
    if (programmeId === null) throw new Error('route Context programme missing');
    for (const sourceId of trainingSources) grantSource(sourceId);
    grantAllSources();
    const route = core.stack.evolution.createModelRouteEvaluation({
      commandId: randomUUID(),
      intent: 'NEW_CANDIDATE',
      profileId: b.profileId,
      expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
      expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    await drainEvaluation(route.evaluationId);
    const routeUnits = core.stack.db.all<{ unit_id: string; split: 'TRAINING' | 'VERIFICATION'; blind_left_arm: 'BASELINE' | 'CANDIDATE' }>(
      'SELECT unit_id, split, blind_left_arm FROM ev_evaluation_units WHERE evaluation_id = ?',
      route.evaluationId,
    );
    const wins = { TRAINING: 0, VERIFICATION: 0 };
    for (const unit of routeUnits) {
      const revision = core.stack.db.get<{ revision: number; validity_generation: number }>(
        'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
        route.evaluationId,
      )!;
      const win = wins[unit.split] < 2;
      if (win) wins[unit.split] += 1;
      core.stack.evolution.recordPairedJudgment({
        userId,
        commandId: randomUUID(),
        expectedEvaluationRevision: revision.revision,
        expectedJudgmentRevision: 0,
        judgment: {
          kind: 'PairedComparisonJudgmentV1',
          judgmentId: randomUUID(),
          evaluationId: route.evaluationId,
          unitId: unit.unit_id,
          validityGeneration: revision.validity_generation,
          choice: win ? (unit.blind_left_arm === 'CANDIDATE' ? 'A' : 'B') : 'TIE',
          note: '',
          reportedBy: 'USER',
        },
      });
    }
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', route.evaluationId)).toEqual({ state: 'PASS' });
    approve(route.evaluationId);
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(b.profileId);
    await rebuildVector();
    for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'route-context-b');
    const controlled = captureControlledContextSource({
      core,
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      captureGeneration: captureGrant.generation,
      taskText: 'Route B Context candidate query',
    });
    grantAllSources();
    expect(core.stack.db.get('SELECT last_analysis_day FROM ev_programme WHERE programme_id = ?', programmeId)).toEqual({ last_analysis_day: null });
    const context = core.stack.evolution.createContextEvaluation({
      commandId: randomUUID(),
      intent: 'NEW_CANDIDATE',
      component: 'CONTEXT_SELECTION_V1',
      inputScope: {
        kind: 'CONTROLLED_NEW',
        sourceId: controlled.sourceId,
        sourceRevisionId: controlled.sourceRevisionId,
        evidenceSpanId: controlled.evidenceSpanId,
      },
      expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
      expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
    });
    const contextUnits = core.stack.db.all<{ split: string; refs_json: string }>(
      'SELECT split, refs_json FROM ev_evaluation_units WHERE evaluation_id = ?',
      context.evaluationId,
    );
    expect(contextUnits.filter((unit) => unit.split === 'TRAINING')).toHaveLength(8);
    await drainEvaluation(context.evaluationId);
    for (const unit of core.stack.db.all<{ unit_id: string }>('SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ?', context.evaluationId)) {
      const revision = core.stack.db.get<{ revision: number; validity_generation: number }>(
        'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
        context.evaluationId,
      )!;
      core.stack.evolution.recordPairedJudgment({
        userId,
        commandId: randomUUID(),
        expectedEvaluationRevision: revision.revision,
        expectedJudgmentRevision: 0,
        judgment: {
          kind: 'PairedComparisonJudgmentV1',
          judgmentId: randomUUID(),
          evaluationId: context.evaluationId,
          unitId: unit.unit_id,
          validityGeneration: revision.validity_generation,
          choice: 'TIE',
          note: '',
          reportedBy: 'USER',
        },
      });
    }
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', context.evaluationId)).toEqual({ state: 'PASS' });
    const contextApproval = approve(context.evaluationId);
    const approvedContext = core.stack.db.get<{ validity_generation: number; payload_digest: string }>(
      `SELECT evaluation.validity_generation, candidate.payload_digest FROM ev_evaluations AS evaluation
     JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
     WHERE evaluation.evaluation_id = ?`,
      context.evaluationId,
    )!;
    const switchRevision = core.stack.userControl.llmRoleActivation().switchRevision;
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(b.profileId);
    if (scenario === 'requalification') {
      const cSaved = await core.stack.modelProfiles.saveModelProfile({
        role: 'LLM',
        endpointUrl: 'https://models.example.test/v1/chat/completions',
        modelId: 'p4-route-C',
        credential: { action: 'clear' },
        limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
      });
      const c = await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: cSaved.profileId, expectedGeneration: cSaved.generation });
      for (const purpose of ['COGNITION_INTERPRETATION', 'EVOLUTION_EVALUATION'] as const)
        core.stack.dataLifecycle.grantUse({
          useKind: 'MODEL_PROCESSING',
          userId,
          scope: exactDataUseScope({
            processingLocation: 'REMOTE',
            provider: c.profileId,
            profileGeneration: c.generation,
            modelRole: 'LLM',
            modelPurpose: purpose,
            destinationFingerprint: c.destinationFingerprint,
          }),
        });
      await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: c.profileId, expectedGeneration: c.generation });
      expect(core.stack.evolution.overview().policy?.state).toBe('SUSPENDED');
      expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', context.evaluationId)).toEqual({ state: 'PASS' });
      expect(
        core.stack.evolution.contextPolicyTokenValid(context.evaluationId, approvedContext.validity_generation, approvedContext.payload_digest, Date.now()),
      ).toBe(false);
      expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(c.profileId);
      await core.stack.modelProfiles.reverifyApprovedModelProfile({ profileId: b.profileId, expectedGeneration: b.generation });
      for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'route-context-requalification');
      for (let index = 0; index < 12; index += 1) await recordRouteOperation(index, 'route-context-requalification-model');
      grantAllSources();
      await rebuildVector();
      const suspended = core.stack.evolution.overview().policy!;
      const requalificationCommand = {
        commandId: randomUUID(),
        intent: 'REQUALIFY_SUSPENDED' as const,
        candidateId: contextApproval.candidateId,
        expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
        expectedBaselineRevision: suspended.revision,
      };
      const requalification = core.stack.evolution.createModelRouteEvaluation(requalificationCommand);
      expect(core.stack.evolution.createModelRouteEvaluation(requalificationCommand)).toEqual(requalification);
      expect(core.stack.db.get('SELECT target, intent FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({
        target: 'CONTEXT_SELECTION_V1',
        intent: 'REQUALIFY_SUSPENDED',
      });
      const units = core.stack.db.all<{
        unit_id: string;
        split: 'TRAINING' | 'VERIFICATION';
        consumer: string;
        blind_left_arm: 'BASELINE' | 'CANDIDATE' | null;
      }>(
        `SELECT unit_id, split, COALESCE(json_extract(refs_json, '$.consumer'), 'CONTEXT') AS consumer,
        blind_left_arm FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal`,
        requalification.evaluationId,
      );
      expect(units.filter((unit) => unit.consumer === 'CONTEXT')).toHaveLength(12);
      expect(units.filter((unit) => unit.consumer === 'MODEL_ROUTE_INTERPRETATION')).toHaveLength(12);
      await drainEvaluation(requalification.evaluationId);
      const attempts = core.stack.db.all<{ profileId: string; count: number }>(
        `SELECT attempt.profile_id AS profileId, COUNT(*) AS count FROM ev_model_attempts AS attempt
       JOIN ev_work AS work ON work.work_id = attempt.work_id WHERE work.evaluation_id = ?
         AND attempt.call_kind IN ('EVIDENCE_QA', 'QA_QUALIFICATION', 'CG_INTERPRETATION', 'CG_CONSOLIDATION')
       GROUP BY attempt.profile_id`,
        requalification.evaluationId,
      );
      expect(new Set(attempts.map((attempt) => attempt.profileId))).toEqual(new Set([b.profileId, c.profileId]));
      const wins = { TRAINING: 0, VERIFICATION: 0 };
      for (const unit of units) {
        const evaluation = core.stack.db.get<{ revision: number; validity_generation: number }>(
          'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
          requalification.evaluationId,
        )!;
        const win = unit.consumer !== 'CONTEXT' && wins[unit.split] < 2;
        if (win) wins[unit.split] += 1;
        core.stack.evolution.recordPairedJudgment({
          userId,
          commandId: randomUUID(),
          expectedEvaluationRevision: evaluation.revision,
          expectedJudgmentRevision: 0,
          judgment: {
            kind: 'PairedComparisonJudgmentV1',
            judgmentId: randomUUID(),
            evaluationId: requalification.evaluationId,
            unitId: unit.unit_id,
            validityGeneration: evaluation.validity_generation,
            choice: win ? (unit.blind_left_arm === 'CANDIDATE' ? 'A' : 'B') : 'TIE',
            note: '',
            reportedBy: 'USER',
          },
        });
      }
      expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({ state: 'PASS' });
      approve(requalification.evaluationId);
      expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(b.profileId);
      expect(core.stack.evolution.eligibleActiveLlm(b.profileId, b.generation)).toBe(true);
      expect(core.stack.userControl.llmRoleActivation()).toMatchObject({ origin: 'EVOLUTION', manualBaseProfileId: c.profileId });
      deleteSharedRouteTrainingSource(core, trainingSources[0]!, [route.evaluationId, context.evaluationId, requalification.evaluationId], b);
      core.stack.evolution.configure({
        commandId: randomUUID(),
        expectedRevision: core.stack.evolution.summary().revision,
        enabled: false,
        remoteAttemptBudget: 0,
      });
      expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(c.profileId);
      return;
    }
    const validUntil = core.stack.db.get<{ valid_until_ms: number }>(
      'SELECT valid_until_ms FROM ev_evaluations WHERE evaluation_id = ?',
      context.evaluationId,
    )!.valid_until_ms;
    vi.setSystemTime(validUntil - 6 * 86_400_000);
    for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'route-context-renewal');
    for (let index = 0; index < 12; index += 1) await recordRouteOperation(index, 'route-context-renewal-model');
    grantAllSources();
    await rebuildVector();
    const renewal = core.stack.evolution.createModelRouteEvaluation({
      commandId: randomUUID(),
      intent: 'RENEW_ACTIVE',
      candidateId: contextApproval.candidateId,
      expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
      expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
    });
    expect(core.stack.db.get('SELECT target, intent FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluationId)).toEqual({
      target: 'CONTEXT_SELECTION_V1',
      intent: 'RENEW_ACTIVE',
    });
    const consumers = core.stack.db
      .all<{ consumer: string }>(
        `SELECT COALESCE(json_extract(refs_json, '$.consumer'), 'CONTEXT') AS consumer FROM ev_evaluation_units
     WHERE evaluation_id = ?`,
        renewal.evaluationId,
      )
      .map((row) => row.consumer);
    expect(consumers.filter((consumer) => consumer === 'CONTEXT')).toHaveLength(12);
    expect(consumers.filter((consumer) => consumer === 'MODEL_ROUTE_INTERPRETATION')).toHaveLength(12);
    await drainEvaluation(renewal.evaluationId);
    for (const unit of core.stack.db.all<{ unit_id: string }>('SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ?', renewal.evaluationId)) {
      const revision = core.stack.db.get<{ revision: number; validity_generation: number }>(
        'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
        renewal.evaluationId,
      )!;
      core.stack.evolution.recordAcceptabilityJudgment({
        userId,
        commandId: randomUUID(),
        expectedEvaluationRevision: revision.revision,
        expectedJudgmentRevision: 0,
        judgment: {
          kind: 'AcceptabilityJudgmentV1',
          judgmentId: randomUUID(),
          evaluationId: renewal.evaluationId,
          unitId: unit.unit_id,
          validityGeneration: revision.validity_generation,
          choice: 'ACCEPTABLE',
          note: '',
          reportedBy: 'USER',
        },
      });
    }
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluationId)).toEqual({ state: 'PASS' });
    approve(renewal.evaluationId);
    expect(core.stack.userControl.llmRoleActivation().switchRevision).toBe(switchRevision);
    expect(core.stack.evolution.eligibleActiveLlm(b.profileId, b.generation)).toBe(true);
    deleteSharedRouteTrainingSource(core, trainingSources[0]!, [route.evaluationId, context.evaluationId, renewal.evaluationId], b);
    core.stack.evolution.configure({
      commandId: randomUUID(),
      expectedRevision: core.stack.evolution.summary().revision,
      enabled: false,
      remoteAttemptBudget: 0,
    });
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
  },
  20_000,
);

it('qualifies a changed Context policy and previews both QA arms across the daily remote budget', async () => {
  const initialTime = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_390_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(initialTime);
  const {
    core,
    dataDir,
    platform,
    userId,
    connection,
    active,
    captureGrant,
    contextGrant,
    taskText,
    embeddingCalls,
    recordNativeUnit,
    setQaProviderFingerprint,
  } = await startRemoteContextCore(true, 'MUTABLE_ALIAS');
  expect(core.stack.context.evidenceAnswerQualificationStatus().state).toBe('QUALIFIED');
  for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'qa');
  expect(core.stack.db.get("SELECT COUNT(*) AS count FROM ct_context_packs WHERE evidence_answer_state = 'ANSWER'")).toEqual({ count: 12 });
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, enabled: true, remoteAttemptBudget: 20 });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('Evolution programme missing');
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
  });
  const before = core.stack.evolution.overview();
  if (before.policy === null) throw new Error('Evolution policy missing');
  const created = core.stack.evolution.createContextEvaluation({
    commandId: randomUUID(),
    intent: 'NEW_CANDIDATE',
    component: 'CONTEXT_SELECTION_V1',
    inputScope: { kind: 'DISCOVERED' },
    expectedCommandGeneration: before.commandGeneration,
    expectedBaselineRevision: before.policy.revision,
  });
  expect(created).toMatchObject({ state: 'QUEUED', evaluationId: expect.any(String) });
  expect(core.stack.evolution.summary().signalCount).toBe(12);
  for (let pass = 0; pass < 250; pass += 1) {
    const worked = await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    if (worked === 0) break;
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'QUEUED' });
  expect(
    core.stack.db.get(
      'SELECT COUNT(*) AS count FROM ev_model_attempts WHERE budget_day = ? AND state = ?',
      new Date(initialTime).toISOString().slice(0, 10),
      'COMPLETED',
    ),
  ).toEqual({ count: 20 });
  const waiting = core.stack.db.get<{ next_due_at_ms: number; wait_reason: string | null }>(
    'SELECT next_due_at_ms, wait_reason FROM ev_work WHERE evaluation_id = ?',
    created.evaluationId,
  );
  expect(waiting?.wait_reason).toBe('WAIT_NEXT_DAY');
  clock.mockReturnValue(Math.floor(initialTime / 86_400_000) * 86_400_000 + 86_400_000 + 10_000);
  for (let pass = 0; pass < 250; pass += 1) {
    const worked = await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    if (worked === 0) break;
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'AWAITING_JUDGMENT' });
  expect(
    core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND candidate_result_json IS NOT NULL', created.evaluationId),
  ).toEqual({ count: 12 });
  expect(
    core.stack.db.get(
      `SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?
       AND json_extract(baseline_result_json, '$.kind') = 'ANSWER'
       AND json_extract(candidate_result_json, '$.kind') = 'ANSWER'`,
      created.evaluationId,
    ),
  ).toEqual({ count: 12 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE call_kind = ? AND state = ?', 'QA_QUALIFICATION', 'COMPLETED')).toEqual({
    count: 4,
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE call_kind = ? AND state = ?', 'QUERY_EMBEDDING', 'COMPLETED')).toEqual({
    count: 12,
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE call_kind = ? AND state = ?', 'EVIDENCE_QA', 'COMPLETED')).toEqual({
    count: 24,
  });
  expect(embeddingCalls.length).toBeGreaterThanOrEqual(12);
  expect(core.stack.context.evidenceAnswerQualificationStatus().state).toBe('QUALIFIED');
  expect(core.stack.db.get('SELECT state FROM ev_policy_state WHERE programme_id = ?', programmeId)).toEqual({ state: 'BASELINE' });
  expect(core.stack.db.get('SELECT profile_id FROM uc_cognition_model_profiles WHERE model_role = ? AND state = ?', 'LLM', 'active')).toEqual({
    profile_id: active.profileId,
  });
  const candidate = core.stack.db.get<{ candidate_id: string }>('SELECT candidate_id FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId);
  if (candidate === undefined) throw new Error('qualified candidate missing');
  const units = core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    created.evaluationId,
  );
  for (const unit of units) {
    const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)?.revision;
    if (revision === undefined) throw new Error('qualified evaluation revision missing');
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: created.evaluationId,
        unitId: unit.unit_id,
        validityGeneration: 1,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'PASS' });
  const evaluationRevision = core.stack.db.get<{ revision: number }>(
    'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
    created.evaluationId,
  )?.revision;
  if (evaluationRevision === undefined) throw new Error('passed QA evaluation revision missing');
  const frozenRun = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'frozen-qa-turn-0',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'frozen-qa-session-0',
    nativeTurnId: 'frozen-qa-turn-0',
  }).record;
  const activated = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: created.evaluationId,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: evaluationRevision,
    expectedPolicyRevision: 0,
  });
  expect(activated.candidateId).toBe(candidate.candidate_id);
  const policyIdentity = core.stack.db.get<{ validity_generation: number; payload_digest: string }>(
    `SELECT evaluation.validity_generation, candidate.payload_digest
     FROM ev_evaluations AS evaluation JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
     WHERE evaluation.evaluation_id = ?`,
    created.evaluationId,
  );
  if (policyIdentity === undefined) throw new Error('active QA policy identity missing');
  const sourceRead = vi.spyOn(core.stack.sourceEvidence, 'isSourceRevisionAvailable');
  const packRead = vi.spyOn(core.stack.context, 'samePoolSourceRefs');
  expect(core.stack.evolution.snapshotContextPolicyForRun(Date.now())).toMatchObject({ evaluationId: created.evaluationId });
  expect(
    core.stack.evolution.frozenContextPolicy(
      activated.candidateId,
      created.evaluationId,
      policyIdentity.validity_generation,
      policyIdentity.payload_digest,
      Date.now(),
    ),
  ).not.toBeNull();
  expect(sourceRead).not.toHaveBeenCalled();
  expect(packRead).not.toHaveBeenCalled();
  sourceRead.mockRestore();
  packRead.mockRestore();
  const productionRun = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'active-qa-turn-0',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'active-qa-session-0',
    nativeTurnId: 'active-qa-turn-0',
  }).record;
  await recordNativeContextUnit(
    {
      core,
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      captureGeneration: captureGrant.generation,
      contextGeneration: contextGrant.generation,
      taskText,
    },
    0,
    'active-qa',
    false,
  );
  expect(core.stack.agentRuntime.findRun(productionRun.runId)).toMatchObject({
    policyCandidateId: activated.candidateId,
    policyEvaluationId: created.evaluationId,
  });
  expect(core.stack.db.get('SELECT evidence_answer_state, evidence_answer_reason_code FROM ct_context_packs WHERE run_id = ?', productionRun.runId)).toEqual({
    evidence_answer_state: 'ANSWER',
    evidence_answer_reason_code: null,
  });
  await recordNativeContextUnit(
    {
      core,
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      captureGeneration: captureGrant.generation,
      contextGeneration: contextGrant.generation,
      taskText,
    },
    0,
    'frozen-qa',
    false,
  );
  expect(core.stack.agentRuntime.findRun(frozenRun.runId)).toMatchObject({ policyCandidateId: null, policyEvaluationId: null });
  expect(core.stack.db.get('SELECT evidence_answer_state FROM ct_context_packs WHERE run_id = ?', frozenRun.runId)).toEqual({
    evidence_answer_state: 'ANSWER',
  });
  const candidateQaExpiry = core.stack.db.get<{ expires_at_ms: number }>(
    `SELECT MAX(expires_at_ms) AS expires_at_ms FROM ct_evidence_qa_qualifications
     WHERE model_identity_kind = 'MUTABLE_ALIAS'`,
  )?.expires_at_ms;
  if (candidateQaExpiry === undefined) throw new Error('candidate QA expiry missing');
  clock.mockReturnValue(candidateQaExpiry + 1);
  const pausedRun = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'paused-qa-turn-0',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'paused-qa-session-0',
    nativeTurnId: 'paused-qa-turn-0',
  }).record;
  expect(core.stack.agentRuntime.findRun(pausedRun.runId)).toMatchObject({ policyCandidateId: null });
  const suspended = core.stack.evolution.overview().policy;
  expect(suspended).toMatchObject({ state: 'SUSPENDED', reasonCode: 'QA_QUALIFICATION_EXPIRED' });
  if (suspended === null) throw new Error('suspended QA policy missing');
  expect(() =>
    core.stack.evolution.resumeContext({
      commandId: randomUUID(),
      evaluationId: created.evaluationId,
      expectedPolicyRevision: suspended.revision,
    }),
  ).toThrow();
  setQaProviderFingerprint('different-provider-revision');
  await expect(
    core.stack.evolution.qualifySuspendedContextQa({
      evaluationId: created.evaluationId,
      expectedPolicyRevision: suspended.revision,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow();
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'SUSPENDED' });
  setQaProviderFingerprint('evolution-qa-fixture');
  const origin = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('synthetic web session ticket missing');
  const bootstrap = await loopbackHttp({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: origin.host, origin: origin.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  expect(bootstrap.status).toBe(200);
  const session = JSON.parse(bootstrap.body) as { sessionToken: string; csrfToken: string };
  const headers = {
    host: origin.host,
    origin: origin.origin,
    'content-type': 'application/json',
    'x-sapilume-web-session': session.sessionToken,
    'x-sapilume-csrf': session.csrfToken,
  };
  const qualified = await loopbackHttp({
    port: core.port,
    path: '/api/v1/evolution/policies/qualify-qa',
    method: 'POST',
    headers,
    body: JSON.stringify({ evaluationId: created.evaluationId, expectedPolicyRevision: suspended.revision }),
  });
  expect(qualified.status, qualified.body).toBe(200);
  expect(JSON.parse(qualified.body)).toEqual({ qualified: true });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'SUSPENDED' });
  const resumedResponse = await loopbackHttp({
    port: core.port,
    path: '/api/v1/evolution/policies/resume',
    method: 'POST',
    headers,
    body: JSON.stringify({ commandId: randomUUID(), evaluationId: created.evaluationId, expectedPolicyRevision: suspended.revision }),
  });
  expect(resumedResponse.status, resumedResponse.body).toBe(200);
  const resumed = JSON.parse(resumedResponse.body) as { candidateId: string };
  expect(resumed.candidateId).toBe(activated.candidateId);
  const resumedRun = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'resumed-qa-turn-0',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'resumed-qa-session-0',
    nativeTurnId: 'resumed-qa-turn-0',
  }).record;
  expect(core.stack.agentRuntime.findRun(resumedRun.runId)).toMatchObject({ policyCandidateId: resumed.candidateId });
});

it('compares A/B interpretation and real QA queries per purpose, qualifies B, then activates B only after both gates pass', async () => {
  const { core, userId, connection, active, recordNativeUnit, holdQa } = await startRemoteContextCore(true);
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, enabled: true, remoteAttemptBudget: 20 });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('route programme missing');
  const backup = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'p4-route-qa-B',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
  });
  const b = await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: backup.profileId, expectedGeneration: backup.generation });
  for (const purpose of ['COGNITION_INTERPRETATION', 'EVIDENCE_ANSWER', 'EVOLUTION_EVALUATION'] as const)
    core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: b.profileId,
        profileGeneration: b.generation,
        modelRole: 'LLM',
        modelPurpose: purpose,
        destinationFingerprint: b.destinationFingerprint,
      }),
    });
  for (let index = 0; index < 12; index += 1) {
    const run = core.stack.agentRuntime.ensureNativeRun({
      turnId: `route-qa-cg-turn-${index}`,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p4-remote-installation',
      agentSessionGeneration: 1,
      nativeSessionId: `route-qa-cg-session-${index}`,
      nativeTurnId: `route-qa-cg-turn-${index}`,
    }).record;
    const source = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `Route QA interpretation rule ${index}.`,
    });
    core.stack.dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId, scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }) });
    for (let pass = 0; pass < 20; pass += 1) if ((await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })) === 0) break;
    const result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember route QA rule ${index}.`,
      callerIdempotencyKey: `route-qa-cg-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(result, JSON.stringify(result)).toMatchObject({ finalResult: 'SAVED' });
  }
  for (let index = 0; index < 12; index += 1) {
    const sourceId = await recordNativeUnit(index, 'route-qa-query');
    core.stack.dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId, scope: exactDataUseScope({ operation: programmeId, source: sourceId }) });
  }
  expect(core.stack.cognition.readModelRouteTraces('INTERPRETATION', 100).length).toBeGreaterThanOrEqual(12);
  expect(core.stack.context.listEvaluationQaFrames(100).length).toBeGreaterThanOrEqual(12);
  const evidenceSourceIds = new Set(
    core.stack.context
      .listEvaluationQaFrames(100)
      .flatMap((frame) => core.stack.context.samePoolSourceRefs(frame.packId)?.evidenceSources.map((source) => source.sourceId) ?? []),
  );
  for (const sourceId of evidenceSourceIds)
    core.stack.dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId, scope: exactDataUseScope({ operation: programmeId, source: sourceId }) });
  const created = core.stack.evolution.createModelRouteEvaluation({
    commandId: randomUUID(),
    intent: 'NEW_CANDIDATE',
    expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
    profileId: b.profileId,
  });
  expect(
    core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', created.evaluationId)!.count,
  ).toBeGreaterThanOrEqual(24);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let pass = 0; pass < 300; pass += 1) {
      const state = core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)?.state;
      if (state !== 'QUEUED' && state !== 'RUNNING') break;
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      const work = core.stack.db.get<{ wait_reason: string | null; next_due_at_ms: number }>(
        'SELECT wait_reason, next_due_at_ms FROM ev_work WHERE evaluation_id = ?',
        created.evaluationId,
      );
      if (work?.wait_reason === 'WAIT_NEXT_DAY') vi.setSystemTime(work.next_due_at_ms);
    }
  } finally {
    vi.useRealTimers();
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'AWAITING_JUDGMENT' });
  const units = core.stack.evolution.evaluationDetail(created.evaluationId, -1)?.units;
  if (units === undefined || units.length !== 5) throw new Error('route QA evaluation detail page missing');
  const allUnits = core.stack.db.all<{ unitId: string; consumer: string; split: string }>(
    `SELECT unit_id AS unitId,
      COALESCE(json_extract(refs_json, '$.consumer'), 'MODEL_ROUTE_QA') AS consumer, split
     FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal`,
    created.evaluationId,
  );
  expect(new Set(allUnits.map((unit) => unit.consumer))).toEqual(new Set(['MODEL_ROUTE_INTERPRETATION', 'MODEL_ROUTE_QA']));
  const wins = new Map<string, number>();
  for (const unit of allUnits) {
    const key = `${unit.consumer}:${unit.split}`;
    const win = (wins.get(key) ?? 0) < 2;
    if (win) wins.set(key, (wins.get(key) ?? 0) + 1);
    const evaluation = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      created.evaluationId,
    )!;
    const arm = core.stack.db.get<{ blind_left_arm: 'BASELINE' | 'CANDIDATE' }>(
      'SELECT blind_left_arm FROM ev_evaluation_units WHERE evaluation_id = ? AND unit_id = ?',
      created.evaluationId,
      unit.unitId,
    )!;
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: evaluation.revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: created.evaluationId,
        unitId: unit.unitId,
        validityGeneration: evaluation.validity_generation,
        choice: win ? (arm.blind_left_arm === 'CANDIDATE' ? 'A' : 'B') : 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'PASS' });
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)!.revision;
  const activationInput = {
    commandId: randomUUID(),
    evaluationId: created.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  };
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  holdQa({ entered, release: blocked });
  const pending = recordNativeUnit(12, 'route-qa-busy', `${core.stack.evolution.summary().programmeId} synthetic deployment policy`);
  let startTimeout: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error('Context prepare completed without QA');
      }),
      new Promise<never>((_, reject) => {
        startTimeout = setTimeout(() => reject(new Error('Context prepare did not start')), 2_000);
      }),
    ]);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ct_model_route_inflight WHERE profile_id = ?', active.profileId)).toEqual({ count: 1 });
    const beforeApproval = core.stack.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals');
    const beforeRevision = core.stack.userControl.llmRoleActivation().revision;
    let busy: unknown;
    try {
      core.stack.evolution.activateContext(activationInput);
    } catch (error) {
      busy = error;
    }
    expect(busy).toMatchObject({ code: 'MODEL_ROUTE_BUSY', operations: [expect.stringMatching(/^CT:/u)] });
    expect(core.stack.userControl.llmRoleActivation().revision).toBe(beforeRevision);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual(beforeApproval);
    expect(core.stack.db.get('SELECT * FROM ev_command_receipts WHERE command_id = ?', activationInput.commandId)).toBeUndefined();
  } finally {
    if (startTimeout !== null) clearTimeout(startTimeout);
    release();
    holdQa(null);
  }
  await pending;
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ct_model_route_inflight')).toEqual({ count: 0 });
  core.stack.evolution.activateContext(activationInput);
  expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(b.profileId);
  expect(core.stack.evolution.eligibleActiveLlm(b.profileId, b.generation)).toBe(true);
  expect(core.stack.modelProfiles.modelRoleProfiles('LLM').backups.some((profile) => profile.profileId === active.profileId)).toBe(false);
});
