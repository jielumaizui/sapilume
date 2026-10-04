import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelTransport } from '../adapters/remote-model/remote-model-transport.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../modules/evolution/behavior-policy.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { openMigratedFixtureDatabase } from '../test-support/migrated-database-fixture.js';
import { type RunningCore, startCore } from './root.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
const lateTransportReleases: Array<() => void> = [];
let fixture: { dataDir: string; uiDir: string };
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-retry-integration-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(dataDir);
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  openMigratedFixtureDatabase(join(dataDir, 'sapilume.db'), 1_000).close();
  fixture = { dataDir, uiDir };
});
afterEach(async () => {
  vi.useRealTimers();
  while (lateTransportReleases.length > 0) lateTransportReleases.pop()!();
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function activatedRetryCandidate(withLateRecovery = false, activate = true) {
  const { dataDir, uiDir } = fixture;
  let sends = 0;
  let lateRecoverySends = 0;
  let notifyLateSend: (() => void) | undefined;
  const lateSendReached = new Promise<void>((resolve) => {
    notifyLateSend = resolve;
  });
  let releaseLateSend: (() => void) | undefined;
  const lateSendGate = new Promise<void>((resolve) => {
    releaseLateSend = resolve;
  });
  const transport: ModelTransport = async (_url, init) => {
    sends += 1;
    const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
    const input = JSON.parse(body.messages[1]!.content) as {
      spans: Array<{ spanId: string; sourceRevisionId: string; text: string }>;
      explicitCommand?: { operation: string };
    };
    if (input.explicitCommand?.operation === 'REMEMBER' && input.spans[0]?.text.includes('persistent transport failure')) {
      return new Response('', { status: 503 });
    }
    if (input.explicitCommand?.operation === 'REMEMBER' && input.spans.some((span) => span.text.includes('late recovery'))) {
      lateRecoverySends += 1;
      if (lateRecoverySends <= 6) return new Response('', { status: 503 });
      if (lateRecoverySends === 7) {
        notifyLateSend?.();
        await lateSendGate;
      }
    }
    const span = input.spans[0];
    if (span === undefined) throw new Error('synthetic interpretation span missing');
    return new Response(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              content: JSON.stringify({
                interpretations: [
                  {
                    statement: span.text,
                    type: 'UserDirective',
                    targetSpanIds: [span.spanId],
                    sourceRevisionIds: [span.sourceRevisionId],
                    applicability: {
                      summary: 'task collaboration',
                      activities: ['task collaboration'],
                      objects: [],
                      toolsTechnologies: [],
                      environments: [],
                      audiences: [],
                    },
                    allowedInfluence: ['RETRIEVAL'],
                    temporalValidity: { kind: 'STANDING' },
                    assertionStatus: 'AUTO_DERIVED',
                    confidence: 0.9,
                    rationaleSummary: 'synthetic exact source interpretation',
                    relations: [],
                  },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const core = await startCore({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    modelTransport: transport,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  const userId = core.stack.userControl.getState().userId;
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('synthetic Agent unavailable');
  const profile = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'retry-fixture-model',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8192, outputBudgetTokens: 1024, timeoutMs: 5000 },
  });
  await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
  const active = await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: active.profileId,
      profileGeneration: active.generation,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      destinationFingerprint: active.destinationFingerprint,
    }),
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  const sources: string[] = [];
  const failedOperations: string[] = [];
  const drainMaintenance = async () => {
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2_000, interval: 1 },
    );
  };
  const runs = Array.from(
    { length: 3 },
    (_, group) =>
      core.stack.agentRuntime.ensureNativeRun({
        turnId: `retry-seed-turn-${group}`,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'retry-installation',
        agentSessionGeneration: 1,
        nativeSessionId: `retry-seed-session-${group}`,
        nativeTurnId: `retry-seed-turn-${group}`,
      }).record,
  );
  for (let index = 0; index < 13; index += 1) {
    vi.setSystemTime(Date.now() + 1000);
    const group = index < 4 ? 0 : index < 8 ? 1 : 2;
    const failure = (index >= 4 && index < 8) || index === 12;
    const source = core.stack.runFeedback.record({
      userId,
      runId: runs[group]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: failure ? `Use persistent transport failure case ${index}.` : `Use success case ${index}.`,
    });
    sources.push(source.sourceId);
    await drainMaintenance();
    const key = `retry-seed-${index}`;
    let result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember case ${index}.`,
      callerIdempotencyKey: key,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    for (let pass = 0; pass < 6 && result.finalResult === null; pass += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
      result = core.stack.commandRouter.browserCommandReceipt(key)!;
    }
    expect(result.finalResult, JSON.stringify({ index, result })).toBe(failure ? 'FAILED' : 'SAVED');
    await drainMaintenance();
    if (failure) failedOperations.push(result.operationId);
  }
  expect(failedOperations).toHaveLength(5);
  for (const operationId of failedOperations) {
    const trace = core.stack.cognition.readEvolutionFailureTraces(100).find((row) => row.operationId === operationId);
    expect(trace?.rounds).toHaveLength(3);
    expect(trace?.rounds.map((round) => round.httpAttempts)).toEqual([3, 3, 3]);
  }
  expect(sends).toBeGreaterThanOrEqual(53);
  let lateOperation: { readonly key: string; readonly operationId: string; readonly complete: Promise<unknown>; readonly release: () => void } | null = null;
  if (withLateRecovery) {
    const source = core.stack.runFeedback.record({
      userId,
      runId: runs[2]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: 'Use late recovery after two failed interpretation rounds.',
    });
    sources.push(source.sourceId);
    await drainMaintenance();
    const key = 'retry-late-recovery';
    const first = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: 'Remember the late recovery case.',
      callerIdempotencyKey: key,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(first.outcome).toBe('PROCESSING');
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    expect(lateRecoverySends).toBe(3);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
        return lateRecoverySends === 6;
      },
      { timeout: 2_000, interval: 1 },
    );
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    expect(lateRecoverySends).toBe(6);
    vi.setSystemTime(Date.now() + 60_000);
    const complete = core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await lateSendReached;
    const receipt = core.stack.commandRouter.browserCommandReceipt(key);
    if (receipt === null || releaseLateSend === undefined) throw new Error('late recovery operation did not reach its third round');
    expect(receipt.finalResult).toBeNull();
    lateTransportReleases.push(releaseLateSend);
    lateOperation = { key, operationId: receipt.operationId, complete, release: releaseLateSend };
  }
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
  const programme = core.stack.evolution.summary();
  if (programme.programmeId === null) throw new Error('Evolution programme unavailable');
  for (const sourceId of sources)
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programme.programmeId, source: sourceId }),
    });
  const evaluation = core.stack.evolution.createCognitionRetryEvaluation({
    commandId: randomUUID(),
    expectedCommandGeneration: programme.commandGeneration,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(evaluation).toMatchObject({ state: 'PASS', workId: null });
  const candidate = core.stack.evolution.evaluationDetail(evaluation.evaluationId, -1);
  expect(core.stack.db.get('SELECT target FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluationId)).toEqual({
    target: 'COGNITION_RETRY_BUDGET_V1',
  });
  expect(candidate?.evaluation.state).toBe('PASS');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', evaluation.evaluationId)).toEqual({ count: 13 });
  const candidateId = core.stack.db.get<{ candidate_id: string }>(
    'SELECT candidate_id FROM ev_evaluations WHERE evaluation_id = ?',
    evaluation.evaluationId,
  )?.candidate_id;
  if (candidateId === undefined) throw new Error('retry candidate missing');
  const receipt = activate
    ? core.stack.evolution.activateContext({
        commandId: randomUUID(),
        evaluationId: evaluation.evaluationId,
        expectedProgrammeRevision: core.stack.evolution.summary().revision,
        expectedEvaluationRevision: candidate!.evaluation.revision,
        expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
      })
    : null;
  if (receipt !== null) expect(receipt.policyRevision).toBe(core.stack.evolution.overview().policy!.revision);
  const accepted = core.stack.db.get<{ bundle_json: string }>('SELECT bundle_json FROM ev_candidates WHERE candidate_id = ?', candidateId);
  expect(JSON.parse(accepted!.bundle_json).cognition.maxRetryRounds).toBe(2);
  return { core, userId, runs, sources, evaluation, candidateId, receipt, lateOperation, drainMaintenance, sentCount: () => sends };
}

it('renews the same retry cap from new complete CG sequences without remote evaluation calls', async () => {
  const { core, userId, runs, evaluation, candidateId, drainMaintenance, sentCount } = await activatedRetryCandidate();
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('retry renewal programme missing');
  const before = sentCount();
  const renewalSources: string[] = [];
  for (let index = 0; index < 13; index += 1) {
    vi.setSystemTime(Date.now() + 1_000);
    const failure = (index >= 4 && index < 8) || index === 12;
    const source = core.stack.runFeedback.record({
      userId,
      runId: runs[index < 4 ? 0 : index < 8 ? 1 : 2]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: failure ? `Use persistent transport failure continuation ${index}.` : `Use successful continuation ${index}.`,
    });
    renewalSources.push(source.sourceId);
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
    });
    await drainMaintenance();
    const key = `retry-continuation-${index}`;
    let result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember continuation case ${index}.`,
      callerIdempotencyKey: key,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    for (let pass = 0; pass < 5 && result.finalResult === null; pass += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
      result = core.stack.commandRouter.browserCommandReceipt(key)!;
    }
    expect(result.finalResult, JSON.stringify({ index, result })).toBe(failure ? 'FAILED' : 'SAVED');
  }
  const active = core.stack.db.get<{ valid_until_ms: number }>('SELECT valid_until_ms FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluationId);
  if (active === undefined) throw new Error('retry active evaluation missing');
  vi.setSystemTime(active.valid_until_ms - 6 * 86_400_000);
  core.stack.evolution.scanFeedback(Date.now());
  const renewal = core.stack.db.get<{ evaluation_id: string; candidate_id: string; state: string }>(
    "SELECT evaluation_id, candidate_id, state FROM ev_evaluations WHERE intent = 'RENEW_ACTIVE' ORDER BY created_at_ms DESC LIMIT 1",
  );
  expect(renewal).toMatchObject({ candidate_id: candidateId, state: 'AWAITING_JUDGMENT' });
  if (renewal === undefined) throw new Error('retry renewal missing');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', renewal.evaluation_id)).toEqual({ count: 13 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_work WHERE evaluation_id = ?', renewal.evaluation_id)).toEqual({ count: 0 });
  const units = core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    renewal.evaluation_id,
  );
  for (const [index, unit] of units.entries()) {
    const current = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      renewal.evaluation_id,
    );
    if (current === undefined) throw new Error('retry renewal judgment input missing');
    expect(
      core.stack.evolution.recordAcceptabilityJudgment({
        userId,
        commandId: randomUUID(),
        expectedEvaluationRevision: current.revision,
        expectedJudgmentRevision: 0,
        judgment: {
          kind: 'AcceptabilityJudgmentV1',
          judgmentId: randomUUID(),
          evaluationId: renewal.evaluation_id,
          unitId: unit.unit_id,
          validityGeneration: current.validity_generation,
          choice: 'ACCEPTABLE',
          note: '',
          reportedBy: 'USER',
        },
      }),
    ).toMatchObject({ evaluationState: index === units.length - 1 ? 'PASS' : 'AWAITING_JUDGMENT' });
  }
  expect(sentCount()).toBeGreaterThan(before);
  const sendsAfterProduction = sentCount();
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id);
  if (revision === undefined) throw new Error('retry renewal revision missing');
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal.evaluation_id,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision.revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(sentCount()).toBe(sendsAfterProduction);
  expect(core.stack.evolution.activeContextPolicy(Date.now())?.evaluationId).toBe(renewal.evaluation_id);
  const target = core.stack.sourceEvidence.findSourceDeletionTarget(renewalSources[0]!);
  if (target === null) throw new Error('retry renewal Source missing');
  const deletion = core.stack.sourceDeletionCommands.request({ sourceId: renewalSources[0]!, expectedSourceGeneration: target.sourceGeneration });
  let deletionView = core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
  for (let pass = 0; pass < 100 && deletionView?.status !== 'completed'; pass += 1)
    deletionView = core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
  expect(deletionView?.status).toBe('completed');
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'SUSPENDED', reasonCode: 'SOURCE_DELETED' });
  vi.setSystemTime(Date.now() + 86_400_000);
  for (let index = 0; index < 13; index += 1) {
    vi.setSystemTime(Date.now() + 1_000);
    const failure = (index >= 4 && index < 8) || index === 12;
    const source = core.stack.runFeedback.record({
      userId,
      runId: runs[index < 4 ? 0 : index < 8 ? 1 : 2]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: failure ? `Use persistent transport failure requalification ${index}.` : `Use successful requalification ${index}.`,
    });
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
    });
    await drainMaintenance();
    const key = `retry-requalification-${index}`;
    let result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember requalification case ${index}.`,
      callerIdempotencyKey: key,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    for (let pass = 0; pass < 5 && result.finalResult === null; pass += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
      result = core.stack.commandRouter.browserCommandReceipt(key)!;
    }
    expect(result.finalResult, JSON.stringify({ index, result })).toBe(failure ? 'FAILED' : 'SAVED');
  }
  const suspended = core.stack.evolution.overview().policy!;
  const requalification = core.stack.evolution.requalifySuspendedContext({
    commandId: randomUUID(),
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedPolicyRevision: suspended.revision,
  });
  expect(core.stack.db.get('SELECT target, state, intent FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({
    target: 'COGNITION_RETRY_BUDGET_V1',
    state: 'PASS',
    intent: 'REQUALIFY_SUSPENDED',
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({
    count: 13,
  });
  const approval = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId);
  if (approval === undefined) throw new Error('retry requalification approval missing');
  const restored = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: requalification.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: approval.revision,
    expectedPolicyRevision: suspended.revision,
  });
  expect(restored.candidateId).toBe(candidateId);
});

it('observes later real CG retry facts in a zero-budget shadow without changing production or sending extra requests', async () => {
  const { core, userId, runs, evaluation, candidateId, drainMaintenance, sentCount } = await activatedRetryCandidate(false, false);
  const shadow = core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(core.stack.db.get('SELECT target, mode FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)).toEqual({
    target: 'COGNITION_RETRY_BUDGET_V1',
    mode: 'SHADOW',
  });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'BASELINE' });
  const source = core.stack.runFeedback.record({
    userId,
    runId: runs[2]!.runId,
    exposureId: null,
    commandId: randomUUID(),
    text: 'Use a later successful interpretation for retry shadow.',
  });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('Evolution programme missing');
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
  });
  await drainMaintenance();
  vi.setSystemTime(Date.now() + 1000);
  const result = await core.stack.commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember the later shadow case.',
    callerIdempotencyKey: 'retry-shadow-live',
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
  });
  expect(result.finalResult).toBe('SAVED');
  const beforeScan = sentCount();
  core.stack.evolution.scanFeedback(Date.now());
  core.stack.evolution.scanFeedback(Date.now());
  expect(sentCount()).toBe(beforeScan);
  expect(core.stack.db.get('SELECT observed_unit_count FROM ev_observations WHERE observation_id = ?', shadow.shadowId)).toEqual({ observed_unit_count: 1 });
  expect(
    core.stack.db.get(
      "SELECT unit_id, json_extract(candidate_result_json, '$.kind') AS kind FROM ev_evaluation_units WHERE evaluation_id = ?",
      shadow.shadowId,
    ),
  ).toEqual({
    unit_id: result.operationId,
    kind: 'SAME_SUCCESS',
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_work WHERE evaluation_id = ?', shadow.shadowId)).toEqual({ count: 0 });
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluationId)).toEqual({ state: 'PASS' });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'BASELINE' });
  vi.setSystemTime(Date.now() + 7 * 86_400_000 + 1);
  await vi.waitFor(async () => {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)).toEqual({ state: 'INSUFFICIENT' });
  });
  expect(
    JSON.parse(core.stack.db.get<{ result_json: string }>('SELECT result_json FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)!.result_json),
  ).toMatchObject({
    total: 1,
    evaluable: 1,
    technicalViolations: 0,
    unknown: 0,
    unjudged: 0,
  });
  expect(core.stack.db.get('SELECT state, observed_unit_count FROM ev_observations WHERE observation_id = ?', shadow.shadowId)).toEqual({
    state: 'INCONCLUSIVE',
    observed_unit_count: 1,
  });
});

it('invalidates a retry shadow when a newly observed Source loses its exact analysis grant', async () => {
  const { core, userId, runs, candidateId, drainMaintenance } = await activatedRetryCandidate(false, false);
  const shadow = core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
  });
  const source = core.stack.runFeedback.record({
    userId,
    runId: runs[1]!.runId,
    exposureId: null,
    commandId: randomUUID(),
    text: 'Use a later input whose analysis permission will be revoked.',
  });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('Evolution programme missing');
  const grant = core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
  });
  await drainMaintenance();
  vi.setSystemTime(Date.now() + 1000);
  const result = await core.stack.commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember the permission revocation case.',
    callerIdempotencyKey: 'retry-shadow-revocation',
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
  });
  expect(result.finalResult).toBe('SAVED');
  core.stack.evolution.scanFeedback(Date.now());
  expect(core.stack.db.get('SELECT observed_unit_count FROM ev_observations WHERE observation_id = ?', shadow.shadowId)).toEqual({ observed_unit_count: 1 });
  core.stack.dataLifecycle.revokeGrant(grant.permissionId);
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)).toEqual({ state: 'INVALIDATED' });
  expect(core.stack.evolution.overview().shadow).toBeNull();
});

it('stops retry shadow acceptance after explicit cancellation', async () => {
  const { core, userId, runs, candidateId, drainMaintenance } = await activatedRetryCandidate(false, false);
  const shadow = core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
  });
  const revision = core.stack.evolution.overview().shadow?.revision;
  if (revision === undefined) throw new Error('retry shadow revision missing');
  expect(core.stack.evolution.cancelShadow({ commandId: randomUUID(), shadowId: shadow.shadowId, expectedSessionRevision: revision })).toEqual({
    cancelled: true,
  });
  const source = core.stack.runFeedback.record({
    userId,
    runId: runs[0]!.runId,
    exposureId: null,
    commandId: randomUUID(),
    text: 'Use successful input after retry shadow cancellation.',
  });
  await drainMaintenance();
  const result = await core.stack.commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember after cancelling the shadow.',
    callerIdempotencyKey: 'retry-shadow-cancelled',
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
  });
  expect(result.finalResult).toBe('SAVED');
  core.stack.evolution.scanFeedback(Date.now());
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)).toEqual({ state: 'CANCELLED' });
  expect(core.stack.db.get('SELECT observed_unit_count FROM ev_observations WHERE observation_id = ?', shadow.shadowId)).toEqual({ observed_unit_count: 0 });
});

it('does not fold an operation created before retry shadow start into its later denominator', async () => {
  const { core, candidateId, lateOperation } = await activatedRetryCandidate(true, false);
  if (lateOperation === null) throw new Error('late recovery operation missing');
  const shadow = core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
  });
  lateOperation.release();
  await lateOperation.complete;
  await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
  let receipt = core.stack.commandRouter.browserCommandReceipt(lateOperation.key)!;
  for (let pass = 0; pass < 6 && receipt.finalResult === null; pass += 1) {
    vi.setSystemTime(Date.now() + 60_000);
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    receipt = core.stack.commandRouter.browserCommandReceipt(lateOperation.key)!;
  }
  expect(receipt.finalResult).toBe('SAVED');
  core.stack.evolution.scanFeedback(Date.now());
  expect(core.stack.db.get('SELECT observed_unit_count FROM ev_observations WHERE observation_id = ?', shadow.shadowId)).toEqual({ observed_unit_count: 0 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', shadow.shadowId)).toEqual({ count: 0 });
});

it('derives and activates a smaller failure retry cap from real terminal CG traces', async () => {
  const { core, userId, runs, sources, evaluation, drainMaintenance } = await activatedRetryCandidate();
  const liveSource = core.stack.runFeedback.record({
    userId,
    runId: runs[2]!.runId,
    exposureId: null,
    commandId: randomUUID(),
    text: 'Use persistent transport failure after activation.',
  });
  await drainMaintenance();
  const key = 'retry-live-use';
  let live = await core.stack.commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember the active retry policy.',
    callerIdempotencyKey: key,
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [liveSource.evidenceSpanId] },
  });
  for (let pass = 0; pass < 5 && live.finalResult === null; pass += 1) {
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    vi.setSystemTime(Date.now() + 60_000);
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    live = core.stack.commandRouter.browserCommandReceipt(key)!;
  }
  expect(live.finalResult).toBe('FAILED');
  const liveTrace = core.stack.cognition.readEvolutionFailureTraces(100).find((row) => row.operationId === live.operationId);
  expect(liveTrace?.effectiveMaxRounds).toBe(2);
  expect(liveTrace?.rounds.map((round) => round.httpAttempts)).toEqual([3, 3]);
  expect(core.stack.db.get('SELECT policy_evaluation_id FROM cg_operations WHERE operation_id = ?', live.operationId)).toEqual({
    policy_evaluation_id: evaluation.evaluationId,
  });
  const target = core.stack.sourceEvidence.findSourceDeletionTarget(sources[0]!);
  if (target === null) throw new Error('training Source deletion target missing');
  const deletion = core.stack.sourceDeletionCommands.request({ sourceId: sources[0]!, expectedSourceGeneration: target.sourceGeneration });
  let deletionView = core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
  for (let pass = 0; pass < 100 && deletionView?.status !== 'completed'; pass += 1) {
    deletionView = core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
  }
  expect(deletionView?.status).toBe('completed');
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluationId)).toEqual({ state: 'INVALIDATED' });
});

it('rolls back the approved smaller cap when an older in-flight operation recovers in round three', async () => {
  const { core, evaluation, lateOperation } = await activatedRetryCandidate(true);
  if (lateOperation === null) throw new Error('late recovery operation missing');
  lateOperation.release();
  await lateOperation.complete;
  await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
  let receipt = core.stack.commandRouter.browserCommandReceipt(lateOperation.key)!;
  for (let pass = 0; pass < 6 && receipt.finalResult === null; pass += 1) {
    vi.setSystemTime(Date.now() + 60_000);
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    receipt = core.stack.commandRouter.browserCommandReceipt(lateOperation.key)!;
  }
  expect(receipt.finalResult).toBe('SAVED');
  const trace = core.stack.cognition.readEvolutionFailureTraces(100).find((row) => row.operationId === lateOperation.operationId);
  expect(trace?.rounds.map((round) => round.httpAttempts)).toEqual([3, 3, 1]);
  expect(trace?.effectiveMaxRounds).toBe(3);
  core.stack.evolution.scanFeedback(Date.now());
  expect(core.stack.db.get('SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluationId)).toMatchObject({
    state: 'INVALIDATED',
    result_json: JSON.stringify({ reasonCode: 'RETRY_RECOVERY_LOSS', operationId: lateOperation.operationId }),
  });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'BASELINE', reasonCode: 'RETRY_RECOVERY_LOSS' });
});

it('suspends the approved retry bundle when the user changes its frozen round setting', async () => {
  const { core, evaluation } = await activatedRetryCandidate();
  core.stack.configurationCatalog.change({
    changes: [{ key: 'cognition.interpretation.max_rounds', value: 2, expectedRevision: 0 }],
  });
  expect(core.stack.evolution.snapshotCognitionPolicyForOperation(Date.now())).toBeNull();
  expect(core.stack.evolution.overview().policy).toMatchObject({
    state: 'SUSPENDED',
    activeEvaluationId: evaluation.evaluationId,
    reasonCode: 'COGNITION_BINDING_CHANGED',
  });
});

it('keeps a real retry and QUIET bundle active only until expiry when fresh retry facts lack the nudge consumer', async () => {
  const { core, userId, runs, drainMaintenance } = await activatedRetryCandidate();
  const programmeId = core.stack.evolution.summary().programmeId!;
  const base = Date.now();
  const epoch = core.stack.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')!.restore_epoch;
  const suggestionBundle = {
    ...BASELINE_BEHAVIOR_BUNDLE,
    context: { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: 75 as const },
  };
  for (const [index, rating] of (['TOO_FREQUENT', 'TOO_FREQUENT', 'QUIET_BETTER'] as const).entries()) {
    vi.setSystemTime(base + index * 7 * 86_400_000);
    const candidateId = randomUUID();
    const evaluationId = randomUUID();
    core.stack.db.run(
      `INSERT INTO ev_candidates
         (candidate_id, programme_id, target, bundle_json, payload_digest, training_evaluation_id,
          prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
       VALUES (?, ?, 'CONTEXT_SELECTION_V1', ?, ?, ?, '{"kind":"NOT_ESTIMATED"}', 'TEST_SUGGESTION', '{}', 'TEST', ?, ?)`,
      candidateId,
      programmeId,
      JSON.stringify(suggestionBundle),
      behaviorPolicyDigest(suggestionBundle),
      evaluationId,
      Date.now(),
      Date.now() + 30 * 86_400_000,
    );
    core.stack.db.run(
      `INSERT INTO ev_evaluations
         (evaluation_id, programme_id, mode, intent, target, candidate_id, state, result_json,
          metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
          execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', ?, 'PASS', '{}',
               'TEST', ?, ?, '{}', '{}', '{}', ?, ?)`,
      evaluationId,
      programmeId,
      candidateId,
      Date.now() + 30 * 86_400_000,
      epoch,
      Date.now(),
      Date.now(),
    );
    const offer = core.stack.evolution.eligibleNudge(Date.now());
    expect(offer?.candidateId).toBe(candidateId);
    const presentation = core.stack.evolution.acknowledgeNudge({
      commandId: randomUUID(),
      candidateId,
      promptRevision: offer!.promptRevision,
    });
    core.stack.evolution.recordNudgeFeedback({
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: { kind: 'NudgeFeedbackV1', feedbackId: randomUUID(), presentationId: presentation.presentationId, rating, note: '', reportedBy: 'USER' },
    });
  }
  const before = core.stack.evolution.overview();
  const nudge = core.stack.evolution.createNudgeEvaluation({
    commandId: randomUUID(),
    expectedCommandGeneration: before.commandGeneration,
    expectedBaselineRevision: before.policy!.revision,
  });
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', nudge.evaluationId)!.revision;
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: nudge.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision,
    expectedPolicyRevision: before.policy!.revision,
  });
  const active = core.stack.evolution.activeContextPolicy(Date.now())!;
  const activeBundle = core.stack.db.get<{ bundle_json: string }>('SELECT bundle_json FROM ev_candidates WHERE candidate_id = ?', active.candidateId)!;
  expect(JSON.parse(activeBundle.bundle_json)).toMatchObject({ cognition: { maxRetryRounds: 2 }, nudge: { mode: 'QUIET' } });
  for (let index = 0; index < 13; index += 1) {
    vi.setSystemTime(Date.now() + 1_000);
    const failure = (index >= 4 && index < 8) || index === 12;
    const source = core.stack.runFeedback.record({
      userId,
      runId: runs[index < 4 ? 0 : index < 8 ? 1 : 2]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: failure ? `Use persistent transport failure mixed continuation ${index}.` : `Use successful mixed continuation ${index}.`,
    });
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
    });
    await drainMaintenance();
    const key = `retry-nudge-continuation-${index}`;
    let result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember mixed continuation ${index}.`,
      callerIdempotencyKey: key,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
    for (let pass = 0; pass < 5 && result.finalResult === null; pass += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      await core.stack.durableWorkRunner.withClaimsSuspended(async () => undefined);
      result = core.stack.commandRouter.browserCommandReceipt(key)!;
    }
    expect(result.finalResult).toBe(failure ? 'FAILED' : 'SAVED');
  }
  const freshTraces = core.stack.cognition.readEvolutionFailureTraces(100).filter((trace) => trace.createdAtMs >= base + 14 * 86_400_000);
  expect(freshTraces).toHaveLength(13);
  expect(freshTraces.filter((trace) => trace.state === 'failed')).toHaveLength(5);
  vi.setSystemTime(active.validUntilMs - 6 * 86_400_000);
  core.stack.evolution.scanFeedback(Date.now());
  expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ev_evaluations WHERE intent = 'RENEW_ACTIVE'")).toEqual({ count: 0 });
  expect(core.stack.evolution.overview().policy?.state).toBe('ACTIVE');
  vi.setSystemTime(active.validUntilMs + 1);
  core.stack.evolution.scanFeedback(Date.now());
  expect(core.stack.evolution.overview().policy?.state).toBe('SUSPENDED');
});
