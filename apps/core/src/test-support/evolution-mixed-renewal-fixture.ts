import { randomUUID } from 'node:crypto';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { expect, vi } from 'vitest';
import type { RunningCore } from '../composition/root.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';

export async function verifyMixedContextRetryRenewal(
  core: RunningCore,
  userId: string,
  programmeId: string,
  recordNativeUnit: (index: number, cohort: string) => Promise<string>,
): Promise<void> {
  const runs = Array.from(
    { length: 3 },
    (_, group) =>
      core.stack.agentRuntime.ensureNativeRun({
        turnId: 'mixed-cognition-turn-' + group,
        agentRegistrationId: core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!.agentRegistrationId,
        connectorInstallationId: 'mixed-installation',
        agentSessionGeneration: 1,
        nativeSessionId: 'mixed-cognition-session-' + group,
        nativeTurnId: 'mixed-cognition-turn-' + group,
      }).record,
  );
  const drain = async () => {
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2_000, interval: 1 },
    );
  };
  const awaitJudgment = async (evaluationId: string) => {
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
        return core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluationId)?.state === 'AWAITING_JUDGMENT';
      },
      { timeout: 2_000, interval: 1 },
    );
  };
  const recordCognition = async (index: number, cohort: string) => {
    vi.mocked(Date.now).mockReturnValue(Date.now() + 1_000);
    const failure = (index >= 4 && index < 8) || index === 12;
    const source = core.stack.runFeedback.record({
      userId,
      runId: runs[index < 4 ? 0 : index < 8 ? 1 : 2]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: failure ? 'Use persistent transport failure ' + cohort + index : 'Use successful ' + cohort + index,
    });
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
    });
    await drain();
    const key = 'mixed-' + cohort + '-' + index;
    let receipt = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: 'Remember mixed cognition ' + cohort + index,
      callerIdempotencyKey: key,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    for (let pass = 0; pass < 6 && receipt.finalResult === null; pass += 1) {
      vi.mocked(Date.now).mockReturnValue(Date.now() + 60_000);
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      await waitForImmediate();
      receipt = core.stack.commandRouter.browserCommandReceipt(key)!;
    }
    expect(receipt.finalResult).toBe(failure ? 'FAILED' : 'SAVED');
    await drain();
    return source.sourceId;
  };
  for (let index = 0; index < 13; index += 1) await recordCognition(index, 'training');
  expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('SCANNED');
  const beforeRetry = core.stack.evolution.overview();
  const candidates = core.stack.db.all<{ evaluationId: string; state: string }>(
    "SELECT evaluation_id AS evaluationId, state FROM ev_evaluations WHERE programme_id = ? AND target = 'COGNITION_RETRY_BUDGET_V1'",
    programmeId,
  );
  expect(candidates).toHaveLength(1);
  const retry = candidates[0]!;
  expect(retry.state).toBe('PASS');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', retry.evaluationId)).toEqual({ count: 13 });
  const retryEvaluation = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', retry.evaluationId);
  if (retryEvaluation === undefined) throw new Error('mixed retry candidate missing');
  const mixed = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: retry.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: retryEvaluation.revision,
    expectedPolicyRevision: beforeRetry.policy!.revision,
  });
  const active = core.stack.db.get<{ valid_until_ms: number }>('SELECT valid_until_ms FROM ev_evaluations WHERE evaluation_id = ?', retry.evaluationId);
  if (active === undefined) throw new Error('mixed active evaluation missing');
  vi.mocked(Date.now).mockReturnValue(active.valid_until_ms - 6 * 86_400_000);
  const verificationSources: string[] = [];
  for (let index = 0; index < 13; index += 1) verificationSources.push(await recordCognition(index, 'verification'));
  for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'mixed-renewal');
  expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('SCANNED');
  const renewal = core.stack.db.get<{ evaluation_id: string; state: string }>(
    "SELECT evaluation_id, state FROM ev_evaluations WHERE intent = 'RENEW_ACTIVE' ORDER BY created_at_ms DESC LIMIT 1",
  );
  expect(renewal).toMatchObject({ state: 'QUEUED' });
  if (renewal === undefined) throw new Error('mixed renewal missing');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', renewal.evaluation_id)).toEqual({ count: 25 });
  await awaitJudgment(renewal.evaluation_id);
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id)).toEqual({
    state: 'AWAITING_JUDGMENT',
  });
  const units = core.stack.db.all<{ unit_id: string; consumer: string; candidate_result_json: string | null }>(
    `SELECT unit_id, COALESCE(json_extract(refs_json, '$.consumer'), 'CONTEXT') AS consumer,
            candidate_result_json FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal`,
    renewal.evaluation_id,
  );
  expect(units.filter((unit) => unit.consumer === 'CONTEXT')).toHaveLength(12);
  expect(units.filter((unit) => unit.consumer === 'CG_RETRY')).toHaveLength(13);
  expect(units.every((unit) => unit.candidate_result_json !== null)).toBe(true);
  for (const [index, unit] of units.entries()) {
    const revision = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      renewal.evaluation_id,
    );
    if (revision === undefined) throw new Error('mixed renewal revision missing');
    expect(
      core.stack.evolution.recordAcceptabilityJudgment({
        userId,
        commandId: randomUUID(),
        expectedEvaluationRevision: revision.revision,
        expectedJudgmentRevision: 0,
        judgment: {
          kind: 'AcceptabilityJudgmentV1',
          judgmentId: randomUUID(),
          evaluationId: renewal.evaluation_id,
          unitId: unit.unit_id,
          validityGeneration: revision.validity_generation,
          choice: 'ACCEPTABLE',
          note: '',
          reportedBy: 'USER',
        },
      }).evaluationState,
    ).toBe(index === units.length - 1 ? 'PASS' : 'AWAITING_JUDGMENT');
  }
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id);
  if (revision === undefined) throw new Error('mixed renewal approval missing');
  const renewed = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal.evaluation_id,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision.revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(renewed.candidateId).toBe(mixed.candidateId);
  const deletionTarget = core.stack.sourceEvidence.findSourceDeletionTarget(verificationSources[0]!);
  if (deletionTarget === null) throw new Error('mixed requalification deletion target missing');
  const deletion = core.stack.sourceDeletionCommands.request({
    sourceId: verificationSources[0]!,
    expectedSourceGeneration: deletionTarget.sourceGeneration,
  });
  let deletionView = core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
  for (let pass = 0; pass < 200 && deletionView?.status !== 'completed'; pass += 1)
    deletionView = core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
  expect(deletionView?.status).toBe('completed');
  expect(core.stack.evolution.overview().policy?.state).toBe('SUSPENDED');
  expect(core.stack.evolution.snapshotContextPolicyForRun(Date.now())).toBeNull();
  vi.mocked(Date.now).mockReturnValue(Date.now() + 86_400_000);
  for (let index = 0; index < 13; index += 1) await recordCognition(index, 'requalification');
  expect(core.stack.evolution.overview().policy?.state).toBe('SUSPENDED');
  expect(core.stack.evolution.snapshotContextPolicyForRun(Date.now())).toBeNull();
  for (let index = 0; index < 12; index += 1) await recordNativeUnit(index, 'mixed-requalification');
  let expectedCursor = 0;
  let expectedCount = 0;
  for (let page = 0; page < 10; page += 1) {
    const headers = core.stack.sourceEvidence.readEvolutionFeedbackHeaders(expectedCursor, 100);
    expectedCount += headers.length;
    expectedCursor = headers.at(-1)?.acceptedSeq ?? expectedCursor;
    if (headers.length < 100) break;
  }
  expect(expectedCount).toBeGreaterThan(12);
  let scanCursor = 0;
  for (let page = 0; page < 10; page += 1) {
    const result = core.stack.evolution.scanFeedback(Date.now());
    expect(result.state).toBe('SCANNED');
    scanCursor = result.cursor;
    if (result.scanned < 100) break;
  }
  expect(scanCursor).toBe(expectedCursor);
  const suspended = core.stack.evolution.overview().policy!;
  const contextCut = core.stack.evolution.contextCutPreview(Date.now(), new Set(), null, suspended.updatedAtMs);
  expect(contextCut.state).toBe('READY');
  const requalification = core.stack.evolution.requalifySuspendedContext({
    commandId: randomUUID(),
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedPolicyRevision: suspended.revision,
  });
  expect(core.stack.db.get('SELECT target, state FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({
    target: 'CONTEXT_SELECTION_V1',
    state: 'QUEUED',
  });
  await awaitJudgment(requalification.evaluationId);
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({
    state: 'AWAITING_JUDGMENT',
  });
  const comparisonUnits = core.stack.db.all<{ unit_id: string }>(
    "SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? AND json_extract(refs_json, '$.consumer') IS NULL",
    requalification.evaluationId,
  );
  expect(comparisonUnits).toHaveLength(12);
  for (const unit of comparisonUnits) {
    const current = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      requalification.evaluationId,
    );
    if (current === undefined) throw new Error('mixed requalification revision missing');
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: current.revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: requalification.evaluationId,
        unitId: unit.unit_id,
        validityGeneration: current.validity_generation,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({ state: 'PASS' });
  const approval = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId);
  if (approval === undefined) throw new Error('mixed requalification approval missing');
  const restored = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: requalification.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: approval.revision,
    expectedPolicyRevision: suspended.revision,
  });
  expect(restored.candidateId).toBe(mixed.candidateId);
}
