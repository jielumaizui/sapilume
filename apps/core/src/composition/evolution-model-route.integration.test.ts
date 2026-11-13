import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelTransport } from '../adapters/remote-model/remote-model-transport.js';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { ModelRouteBusy } from '../modules/evolution/evolution.js';
import { EvolutionInputUnavailable } from '../modules/evolution/evolution-comparison.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { startCore, type RunningCore } from './root.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function finishModelRouteWork(core: RunningCore, evaluationId: string): Promise<void> {
  await vi.waitUntil(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      const work = core.stack.db.get<{ wait_reason: string | null; next_due_at_ms: number }>(
        'SELECT wait_reason, next_due_at_ms FROM ev_work WHERE evaluation_id = ?',
        evaluationId,
      );
      if (work?.wait_reason === 'WAIT_NEXT_DAY') vi.setSystemTime(work.next_due_at_ms);
      const state = core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluationId)?.state;
      return state !== undefined && state !== 'QUEUED' && state !== 'RUNNING';
    },
    { timeout: 2_000, interval: 1 },
  );
}

async function finishRouteRenewal(input: {
  readonly core: RunningCore;
  readonly userId: string;
  readonly programmeId: string;
  readonly connection: { readonly agentRegistrationId: string };
  readonly drainMaintenance: () => Promise<void>;
  readonly activation: { readonly candidateId: string };
  readonly created: { readonly evaluationId: string };
  readonly b: { readonly profileId: string; readonly generation: number };
}): Promise<void> {
  const { core, userId, programmeId, connection, drainMaintenance, activation, created, b } = input;
  const oldSwitchRevision = core.stack.userControl.llmRoleActivation().switchRevision;
  const original = core.stack.db.get<{ valid_until_ms: number }>('SELECT valid_until_ms FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)!;
  vi.setSystemTime(original.valid_until_ms - 6 * 86_400_000);
  for (let index = 0; index < 12; index += 1) {
    const run = core.stack.agentRuntime.ensureNativeRun({
      turnId: `route-renew-turn-${index}`,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-installation',
      agentSessionGeneration: 1,
      nativeSessionId: `route-renew-session-${index}`,
      nativeTurnId: `route-renew-turn-${index}`,
    }).record;
    const source = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `Renew independent route rule ${index} for this task.`,
    });
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
    });
    await drainMaintenance();
    const result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember renewed route rule ${index}.`,
      callerIdempotencyKey: `route-renew-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(result, JSON.stringify(result)).toMatchObject({ finalResult: 'SAVED' });
  }
  const renewal = core.stack.evolution.createModelRouteEvaluation({
    commandId: randomUUID(),
    intent: 'RENEW_ACTIVE',
    candidateId: activation.candidateId,
    expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(core.stack.db.get('SELECT candidate_id, intent FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluationId)).toEqual({
    candidate_id: activation.candidateId,
    intent: 'RENEW_ACTIVE',
  });
  await finishModelRouteWork(core, renewal.evaluationId);
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluationId)).toEqual({ state: 'AWAITING_JUDGMENT' });
  const continuation = core.stack.db.all<{ unit_id: string; split: string; baseline_result_json: string | null; candidate_result_json: string | null }>(
    'SELECT unit_id, split, baseline_result_json, candidate_result_json FROM ev_evaluation_units WHERE evaluation_id = ?',
    renewal.evaluationId,
  );
  expect(continuation.length).toBeGreaterThanOrEqual(12);
  expect(continuation.every((unit) => unit.split === 'VERIFICATION' && unit.baseline_result_json === null && unit.candidate_result_json !== null)).toBe(true);
  for (const unit of continuation) {
    const current = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      renewal.evaluationId,
    )!;
    core.stack.evolution.recordAcceptabilityJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: current.revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'AcceptabilityJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: renewal.evaluationId,
        unitId: unit.unit_id,
        validityGeneration: current.validity_generation,
        choice: 'ACCEPTABLE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluationId)).toEqual({ state: 'PASS' });
  const renewalRevision = core.stack.db.get<{ revision: number }>(
    'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
    renewal.evaluationId,
  )!.revision;
  const approved = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: renewalRevision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(approved.candidateId).toBe(activation.candidateId);
  expect(core.stack.userControl.llmRoleActivation().switchRevision).toBe(oldSwitchRevision);
  expect(core.stack.evolution.eligibleActiveLlm(b.profileId, b.generation)).toBe(true);
}

async function assertBusyRollbackOnB(input: {
  readonly core: RunningCore;
  readonly userId: string;
  readonly connection: { readonly agentRegistrationId: string };
  readonly drainMaintenance: () => Promise<void>;
  readonly busyEntered: Promise<void>;
  readonly busyGate: { release?: () => void };
  readonly policyRevision: number;
}): Promise<void> {
  const { core, userId, connection, drainMaintenance, busyEntered, busyGate, policyRevision } = input;
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'route-b-busy-turn',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'route-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'route-b-busy-session',
    nativeTurnId: 'route-b-busy-turn',
  }).record;
  const source = core.stack.runFeedback.record({
    userId,
    runId: run.runId,
    exposureId: null,
    commandId: randomUUID(),
    text: 'Use the busy B route operation rule.',
  });
  await drainMaintenance();
  const pending = core.stack.commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember the busy B route operation rule.',
    callerIdempotencyKey: 'route-b-busy-command',
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
  });
  await busyEntered;
  const revision = core.stack.userControl.llmRoleActivation().revision;
  const rollbackId = randomUUID();
  expect(() => core.stack.evolution.rollbackContext({ commandId: rollbackId, expectedPolicyRevision: policyRevision })).toThrow(ModelRouteBusy);
  expect(core.stack.userControl.llmRoleActivation().revision).toBe(revision);
  expect(core.stack.evolution.overview().policy?.state).toBe('ACTIVE');
  expect(core.stack.db.get('SELECT * FROM ev_command_receipts WHERE command_id = ?', rollbackId)).toBeUndefined();
  busyGate.release?.();
  expect(await pending).toMatchObject({ finalResult: 'SAVED' });
}

function createRouteTransport(
  modelCalls: string[],
  busyGate: { release?: () => void },
  busyGateB: { release?: () => void },
  busyStarted: () => void,
  busyStartedB: () => void,
): ModelTransport {
  return async (_url, init) => {
    const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
    modelCalls.push(body.model);
    const request = JSON.parse(body.messages[1]!.content) as {
      spans: Array<{ spanId: string; sourceRevisionId: string; text: string }>;
      guidanceText?: string;
    };
    const span = request.spans[0];
    if (span === undefined) throw new Error('synthetic span missing');
    if (body.model === 'route-A' && span.text.includes('busy route operation')) {
      busyStarted();
      await new Promise<void>((resolve) => {
        busyGate.release = resolve;
      });
    }
    if (body.model === 'route-B' && span.text.includes('busy B route operation')) {
      busyStartedB();
      await new Promise<void>((resolve) => {
        busyGateB.release = resolve;
      });
    }
    const content = {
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
    };
    return new Response(
      JSON.stringify({
        model: body.model,
        system_fingerprint: 'route-test-revision',
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

it.each([
  'rollback',
  'pause learning',
  'rollback B busy',
  'delete training source',
  'manual C',
  'manual C reverify',
  'missing B credential',
  'missing A credential',
  'renew',
  'consolidation without evidence',
] as const)('compares exact A/B interpretation and resolves %s after approved activation', async (finish) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-model-route-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const modelCalls: string[] = [];
  const busyGate: { release?: () => void } = {};
  const busyGateB: { release?: () => void } = {};
  let busyStarted!: () => void;
  const busyEntered = new Promise<void>((resolve) => {
    busyStarted = resolve;
  });
  let busyStartedB!: () => void;
  const busyEnteredB = new Promise<void>((resolve) => {
    busyStartedB = resolve;
  });
  const transport = createRouteTransport(modelCalls, busyGate, busyGateB, busyStarted, busyStartedB);
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({ dataDir, uiDir, platform, port: await freePort(), autoOpen: false, modelTransport: transport, ...ISOLATED_AGENT_PROBES });
  cores.push(core);
  const userId = core.stack.userControl.getState().userId;
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('synthetic Agent unavailable');
  const profile = async (modelId: string) => {
    const saved = await core.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId,
      credential: { action: 'set', secret: `synthetic-${modelId}-secret` },
      limits: { kind: 'LLM', inputBudgetTokens: 8192, outputBudgetTokens: 1024, timeoutMs: 5000 },
    });
    return core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: saved.generation });
  };
  const a = await profile('route-A');
  await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: a.profileId, expectedGeneration: a.generation });
  const b = await profile('route-B');
  for (const current of [a, b]) {
    for (const purpose of ['COGNITION_INTERPRETATION', 'EVOLUTION_EVALUATION'] as const) {
      core.stack.dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: current.profileId,
          profileGeneration: current.generation,
          modelRole: 'LLM',
          modelPurpose: purpose,
          destinationFingerprint: current.destinationFingerprint,
        }),
      });
    }
  }
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 20 });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('programme missing');
  const drainMaintenance = async () => {
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2_000 },
    );
  };
  const trainingSourceIds: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const run = core.stack.agentRuntime.ensureNativeRun({
      turnId: `route-turn-${index}`,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-installation',
      agentSessionGeneration: 1,
      nativeSessionId: `route-session-${index}`,
      nativeTurnId: `route-turn-${index}`,
    }).record;
    const source = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `Use independent route rule ${index} for this task.`,
    });
    trainingSourceIds.push(source.sourceId);
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
    });
    await drainMaintenance();
    const result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember route rule ${index}.`,
      callerIdempotencyKey: `route-seed-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(result, JSON.stringify(result)).toMatchObject({ finalResult: 'SAVED' });
  }
  expect(modelCalls.filter((id) => id === 'route-B')).toHaveLength(1); // smoke only
  if (finish === 'consolidation without evidence') {
    for (const current of [a, b])
      core.stack.dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: current.profileId,
          profileGeneration: current.generation,
          modelRole: 'LLM',
          modelPurpose: 'COGNITION_CONSOLIDATION',
          destinationFingerprint: current.destinationFingerprint,
        }),
      });
    expect(() =>
      core.stack.evolution.createModelRouteEvaluation({
        commandId: randomUUID(),
        intent: 'NEW_CANDIDATE',
        expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
        expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
        profileId: b.profileId,
      }),
    ).toThrow(EvolutionInputUnavailable);
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
    expect(modelCalls.filter((id) => id === 'route-B')).toHaveLength(1);
    return;
  }
  const created = core.stack.evolution.createModelRouteEvaluation({
    commandId: randomUUID(),
    intent: 'NEW_CANDIDATE',
    expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
    profileId: b.profileId,
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', created.evaluationId)).toEqual({ count: 12 });
  vi.useFakeTimers({ toFake: ['Date'] });
  await finishModelRouteWork(core, created.evaluationId);
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'AWAITING_JUDGMENT' });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE work_id = ? AND profile_id = ?', created.workId, b.profileId)).toEqual({
    count: 12,
  });
  const units = core.stack.db.all<{ unit_id: string; split: 'TRAINING' | 'VERIFICATION'; blind_left_arm: 'BASELINE' | 'CANDIDATE' }>(
    'SELECT unit_id, split, blind_left_arm FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    created.evaluationId,
  );
  const wins = { TRAINING: 0, VERIFICATION: 0 };
  for (const unit of units) {
    const win = wins[unit.split] < 2;
    if (win) wins[unit.split] += 1;
    const evaluation = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      created.evaluationId,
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
        unitId: unit.unit_id,
        validityGeneration: evaluation.validity_generation,
        choice: win ? (unit.blind_left_arm === 'CANDIDATE' ? 'A' : 'B') : 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'PASS' });
  expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
  const evaluation = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)!;
  const commandId = randomUUID();
  const activationInput = {
    commandId,
    evaluationId: created.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: evaluation.revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  };
  const contextGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  const busyRun = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'route-busy-turn',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'route-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'route-busy-session',
    nativeTurnId: 'route-busy-turn',
  }).record;
  const busySource = core.stack.runFeedback.record({
    userId,
    runId: busyRun.runId,
    exposureId: null,
    commandId: randomUUID(),
    text: 'Use the busy route operation rule.',
  });
  await drainMaintenance();
  const busyCommand = core.stack.commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember the busy route operation rule.',
    callerIdempotencyKey: 'route-busy-command',
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [busySource.evidenceSpanId] },
  });
  await busyEntered;
  expect(core.stack.db.get('SELECT state FROM cg_operations WHERE terminal_at_ms IS NULL ORDER BY created_at_ms DESC LIMIT 1')).toMatchObject({
    state: 'interpreting',
  });
  const activationRevision = core.stack.userControl.llmRoleActivation().revision;
  const approvalCount = core.stack.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals');
  expect(() => core.stack.evolution.activateContext(activationInput)).toThrow(ModelRouteBusy);
  expect(core.stack.userControl.llmRoleActivation().revision).toBe(activationRevision);
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual(approvalCount);
  expect(core.stack.db.get('SELECT * FROM ev_command_receipts WHERE command_id = ?', commandId)).toBeUndefined();
  busyGate.release?.();
  expect(await busyCommand).toMatchObject({ finalResult: 'SAVED' });
  if (finish === 'missing B credential') {
    const account = core.stack.userControl.listCognitionModelProfiles().find((entry) => entry.profileId === b.profileId)?.credentialRef;
    if (account === undefined || account === null) throw new Error('B credential reference missing');
    await platform.credentials.delete(modelProfileCredentialService('LLM'), account);
    expect(() => core.stack.evolution.activateContext(activationInput)).toThrow();
    expect(core.stack.userControl.llmRoleActivation().revision).toBe(activationRevision);
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual(approvalCount);
    return;
  }
  const oldDelivery = await core.stack.agentRuntime.requestContextForRun(
    {
      conversationCaptureGeneration: 0,
      turnId: 'route-busy-turn',
      nativeTurnId: 'route-busy-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-busy-session',
      userId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      taskText: 'Old route context',
      currentCwd: '/synthetic/route',
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(oldDelivery.delivery.outcome).not.toBe('REJECTED');
  if (finish === 'rollback') {
    core.stack.db.exec('SAVEPOINT old_prompt_binding');
    try {
      core.stack.db.run(
        "UPDATE ev_evaluations SET execution_binding_json = json_set(execution_binding_json, '$.cognitionPromptVersion', 'purpose-v1') WHERE evaluation_id = ?",
        created.evaluationId,
      );
      expect(() => core.stack.evolution.activateContext({ ...activationInput, commandId: randomUUID() })).toThrow();
      expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'PASS' });
      expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
    } finally {
      core.stack.db.exec('ROLLBACK TO old_prompt_binding');
      core.stack.db.exec('RELEASE old_prompt_binding');
    }
  }
  const activation = core.stack.evolution.activateContext(activationInput);
  expect(activation.policyRevision).toBe(1);
  expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(b.profileId);
  expect(core.stack.userControl.llmRoleActivation()).toMatchObject({ origin: 'EVOLUTION', manualBaseProfileId: a.profileId });
  expect(core.stack.evolution.eligibleActiveLlm(b.profileId, b.generation)).toBe(true);
  const staleRefresh = await core.stack.agentRuntime.requestExplicitContext(
    {
      conversationCaptureGeneration: 0,
      runId: busyRun.runId,
      baseExposureId: oldDelivery.delivery.exposureId,
      requestId: randomUUID(),
      queryText: 'Refresh old Run',
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-busy-session',
      nativeTurnId: 'route-busy-turn',
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      currentCwd: '/synthetic/route',
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(staleRefresh.delivery).toMatchObject({ outcome: 'REJECTED', detailCode: 'POLICY_CHANGED' });
  if (finish === 'pause learning') {
    const beforePolicy = core.stack.evolution.overview().policy;
    const beforeRoute = core.stack.userControl.llmRoleActivation();
    const beforeCalls = modelCalls.length;
    core.stack.evolution.configure({
      commandId: randomUUID(),
      expectedRevision: core.stack.evolution.summary().revision,
      mode: 'LEARNING_PAUSED',
      remoteAttemptBudget: core.stack.evolution.summary().remoteAttemptBudget,
    });
    expect(core.stack.evolution.summary()).toMatchObject({ mode: 'LEARNING_PAUSED', canLearn: false, canUseValidated: true });
    expect(core.stack.evolution.overview().policy).toEqual(beforePolicy);
    expect(core.stack.userControl.llmRoleActivation()).toEqual(beforeRoute);
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(b.profileId);
    expect(core.stack.evolution.eligibleActiveLlm(b.profileId, b.generation)).toBe(true);
    expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('DISABLED');
    expect(() =>
      core.stack.evolution.createModelRouteEvaluation({
        commandId: randomUUID(),
        intent: 'RENEW_ACTIVE',
        candidateId: activation.candidateId,
        expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
        expectedBaselineRevision: activation.policyRevision,
      }),
    ).toThrow();
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL', 'MAINTENANCE'] });
    expect(modelCalls).toHaveLength(beforeCalls);
    expect(core.stack.evolution.rollbackContext({ commandId: randomUUID(), expectedPolicyRevision: activation.policyRevision })).toMatchObject({
      state: 'BASELINE',
    });
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
    return;
  }
  if (finish === 'rollback B busy')
    await assertBusyRollbackOnB({
      core,
      userId,
      connection,
      drainMaintenance,
      busyEntered: busyEnteredB,
      busyGate: busyGateB,
      policyRevision: activation.policyRevision,
    });
  if (finish === 'renew') {
    await finishRouteRenewal({ core, userId, programmeId, connection, drainMaintenance, activation, created, b });
    return;
  }
  if (finish === 'delete training source') {
    const sourceId = trainingSourceIds[0]!;
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
    if (target === null) throw new Error('route training source deletion target missing');
    const deletion = core.stack.sourceDeletionCommands.request({ sourceId, expectedSourceGeneration: target.sourceGeneration });
    let view = core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
    for (let pass = 0; pass < 100 && view?.status !== 'completed'; pass += 1) view = core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
    expect(view?.status).toBe('completed');
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(a.profileId);
    expect(core.stack.evolution.eligibleActiveLlm(b.profileId, b.generation)).toBe(false);
    expect(core.stack.evolution.overview().policy?.state).not.toBe('ACTIVE');
    return;
  }
  if (finish === 'manual C' || finish === 'manual C reverify') {
    const c = await profile('route-C');
    await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: c.profileId, expectedGeneration: c.generation });
    expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(c.profileId);
    expect(core.stack.userControl.llmRoleActivation()).toMatchObject({ origin: 'MANUAL', manualBaseProfileId: c.profileId });
    expect(core.stack.evolution.overview().policy?.state).toBe('SUSPENDED');
    if (finish === 'manual C reverify') {
      expect(core.stack.evolution.overview().routeRequalification).toMatchObject({ profileId: b.profileId, needsReverify: true });
      await expect(core.stack.modelProfiles.reverifyApprovedModelProfile({ profileId: a.profileId, expectedGeneration: a.generation })).rejects.toMatchObject({
        code: 'MODEL_PROFILE_STATE_INVALID',
      });
      const reverified = await core.stack.modelProfiles.reverifyApprovedModelProfile({ profileId: b.profileId, expectedGeneration: b.generation });
      expect(reverified).toMatchObject({ profileId: b.profileId, state: 'verified', generation: b.generation });
      expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(c.profileId);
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
      for (let index = 0; index < 12; index += 1) {
        const run = core.stack.agentRuntime.ensureNativeRun({
          turnId: `route-requalify-turn-${index}`,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'route-installation',
          agentSessionGeneration: 1,
          nativeSessionId: `route-requalify-session-${index}`,
          nativeTurnId: `route-requalify-turn-${index}`,
        }).record;
        const source = core.stack.runFeedback.record({
          userId,
          runId: run.runId,
          exposureId: null,
          commandId: randomUUID(),
          text: `Requalify independent route rule ${index} for this task.`,
        });
        core.stack.dataLifecycle.grantUse({
          useKind: 'EVOLUTION_ANALYSIS',
          userId,
          scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
        });
        await drainMaintenance();
        const result = await core.stack.commandRouter.submitBrowserCommand({
          kind: 'REMEMBER',
          commandText: `Remember requalification route rule ${index}.`,
          callerIdempotencyKey: `route-requalify-${index}`,
          targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
        });
        expect(result, JSON.stringify(result)).toMatchObject({ finalResult: 'SAVED' });
      }
      const requalification = core.stack.evolution.createModelRouteEvaluation({
        commandId: randomUUID(),
        intent: 'REQUALIFY_SUSPENDED',
        candidateId: activation.candidateId,
        expectedCommandGeneration: core.stack.evolution.summary().commandGeneration,
        expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
      });
      await finishModelRouteWork(core, requalification.evaluationId);
      expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', requalification.evaluationId)).toEqual({
        state: 'AWAITING_JUDGMENT',
      });
      const rows = core.stack.db.all<{ unit_id: string; split: 'TRAINING' | 'VERIFICATION'; blind_left_arm: 'BASELINE' | 'CANDIDATE' }>(
        'SELECT unit_id, split, blind_left_arm FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
        requalification.evaluationId,
      );
      const wins = { TRAINING: 0, VERIFICATION: 0 };
      for (const unit of rows) {
        const win = wins[unit.split] < 2;
        if (win) wins[unit.split] += 1;
        const evaluation = core.stack.db.get<{ revision: number; validity_generation: number }>(
          'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
          requalification.evaluationId,
        )!;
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
      const revision = core.stack.db.get<{ revision: number }>(
        'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
        requalification.evaluationId,
      )!.revision;
      core.stack.evolution.activateContext({
        commandId: randomUUID(),
        evaluationId: requalification.evaluationId,
        expectedProgrammeRevision: core.stack.evolution.summary().revision,
        expectedEvaluationRevision: revision,
        expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
      });
      expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId).toBe(b.profileId);
      expect(core.stack.userControl.llmRoleActivation()).toMatchObject({ origin: 'EVOLUTION', manualBaseProfileId: c.profileId });
    }
    return;
  }
  if (finish === 'missing A credential') {
    const account = core.stack.userControl.listCognitionModelProfiles().find((entry) => entry.profileId === a.profileId)?.credentialRef;
    if (account === undefined || account === null) throw new Error('A credential reference missing');
    await platform.credentials.delete(modelProfileCredentialService('LLM'), account);
  }
  const restored = core.stack.evolution.rollbackContext({ commandId: randomUUID(), expectedPolicyRevision: activation.policyRevision });
  expect(restored.state).toBe('BASELINE');
  expect(core.stack.modelProfiles.modelRoleProfiles('LLM').active?.profileId ?? null).toBe(finish === 'missing A credential' ? null : a.profileId);
  expect(core.stack.userControl.llmRoleActivation()).toMatchObject({ origin: 'MANUAL', manualBaseProfileId: a.profileId });
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', created.evaluationId)).toEqual({ state: 'INVALIDATED' });
});
