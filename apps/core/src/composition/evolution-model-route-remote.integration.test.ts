import { randomUUID } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { cleanupRemoteContextCores, startRemoteContextCore } from '../test-support/evolution-context-remote-fixture.js';

afterEach(cleanupRemoteContextCores);

it('compares A/B interpretation and real QA queries per purpose, qualifies B, then activates B only after both gates pass', async () => {
  const { core, userId, connection, active, recordNativeUnit, holdQa } = await startRemoteContextCore(true);
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 20 });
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
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2_000, interval: 1 },
    );
    const result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember route QA rule ${index}.`,
      callerIdempotencyKey: `route-qa-cg-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(result, JSON.stringify(result)).toMatchObject({ finalResult: 'SAVED' });
  }
  await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
  expect(core.stack.cognitionLexicalIndex.projectionStatus().isCurrent).toBe(true);
  core.stack.cognitionVectorGeneration.requestRebuild();
  await vi.waitUntil(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      return core.stack.cognitionVectorGeneration.status().readiness !== 'BUILDING';
    },
    { timeout: 2_000, interval: 1 },
  );
  expect(core.stack.cognitionVectorGeneration.status().readiness).toBe('CURRENT');
  expect(await core.stack.context.qualifyEvidenceAnswer({ modelIdentityKind: 'IMMUTABLE_REVISION', signal: new AbortController().signal })).toMatchObject({
    state: 'QUALIFIED',
  });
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
    const startedAt = performance.now();
    const settlementBudgetMs = process.platform === 'win32' ? 5_000 : 2_000;
    const deadline = startedAt + settlementBudgetMs;
    let settled = false;
    while (!settled && performance.now() < deadline) {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      const work = core.stack.db.get<{ wait_reason: string | null; next_due_at_ms: number }>(
        'SELECT wait_reason, next_due_at_ms FROM ev_work WHERE evaluation_id = ?',
        created.evaluationId,
      );
      if (work?.wait_reason === 'WAIT_NEXT_DAY') {
        // Drain admitted claims, then advance the fake day before resuming them.
        await core.stack.durableWorkRunner.withClaimsSuspended(async () => {
          const waiting = core.stack.db.get<{ wait_reason: string | null; next_due_at_ms: number }>(
            'SELECT wait_reason, next_due_at_ms FROM ev_work WHERE evaluation_id = ?',
            created.evaluationId,
          );
          if (waiting?.wait_reason === 'WAIT_NEXT_DAY') vi.setSystemTime(waiting.next_due_at_ms);
        });
      }
      const state = core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)?.state;
      settled = state !== undefined && state !== 'QUEUED' && state !== 'RUNNING';
      if (!settled) await yieldTurn();
    }
    const elapsedMs = performance.now() - startedAt;
    expect(settled, `model-route evaluation must settle within ${settlementBudgetMs}ms`).toBe(true);
    expect(elapsedMs, `model-route evaluation completion must not exceed ${settlementBudgetMs}ms`).toBeLessThanOrEqual(settlementBudgetMs);
  } finally {
    vi.useRealTimers();
  }
  const routeOutcome = core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId);
  const routeReadiness = core.stack.db.all<{
    consumer: string;
    split: string;
    total: number;
    baselineReady: number;
    candidateReady: number;
    invalidated: number;
    failures: number;
    invalidationReasons: string | null;
  }>(
    `SELECT COALESCE(json_extract(refs_json, '$.consumer'), 'UNKNOWN') AS consumer, split,
       COUNT(*) AS total,
       SUM(baseline_result_json IS NOT NULL) AS baselineReady,
       SUM(candidate_result_json IS NOT NULL) AS candidateReady,
       SUM(invalidation_reason IS NOT NULL) AS invalidated,
       SUM(CASE WHEN json_type(baseline_result_json, '$.failureCode') = 'text'
         OR json_type(candidate_result_json, '$.failureCode') = 'text' THEN 1 ELSE 0 END) AS failures,
       GROUP_CONCAT(DISTINCT invalidation_reason) AS invalidationReasons
     FROM ev_evaluation_units WHERE evaluation_id = ? GROUP BY consumer, split ORDER BY consumer, split`,
    created.evaluationId,
  );
  expect(routeOutcome, JSON.stringify({ routeOutcome, routeReadiness }, null, 2)).toEqual({ state: 'AWAITING_JUDGMENT' });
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
  const pending = recordNativeUnit(12, 'route-qa-busy', `Explain ${core.stack.evolution.summary().programmeId} synthetic deployment policy.`);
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
  expect(core.stack.modelProfiles.modelRoleProfiles('LLM').backups).not.toContainEqual(expect.objectContaining({ profileId: active.profileId }));
}, 20_000);
