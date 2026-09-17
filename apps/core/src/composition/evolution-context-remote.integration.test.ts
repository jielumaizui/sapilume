import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelTransport } from '../adapters/remote-model/openai-compatible-transport.js';
import { startCore, type RunningCore } from './root.js';
import { openControlCenter } from './control-center-launcher.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { loopbackHttp } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { verifyMixedContextRetryRenewal } from './evolution-mixed-renewal-fixture.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const cognitionTransport: ModelTransport = async (_url, init) => {
  const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
  const request = JSON.parse(body.messages[1]!.content) as { spans: Array<{ spanId: string; sourceRevisionId: string; text: string }> };
  const span = request.spans[0];
  if (span === undefined) throw new Error('synthetic cognition span missing');
  if (span.text.includes('persistent transport failure')) return new Response('', { status: 503 });
  return new Response(
    JSON.stringify({
      model: body.model,
      system_fingerprint: 'evolution-context-replay-fixture',
      choices: [
        {
          message: {
            content: JSON.stringify({
              interpretations: [
                {
                  statement: span.text,
                  type: 'WorldClaim',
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
                  rationaleSummary: 'synthetic evidence bound result',
                  relations: [],
                },
              ],
            }),
          },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};

async function recordNativeContextUnit(
  input: {
    core: RunningCore;
    userId: string;
    agentRegistrationId: string;
    captureGeneration: number;
    contextGeneration: number;
    taskText: string;
  },
  index: number,
  cohort: string,
  recordFeedback = true,
): Promise<string> {
  const { core, userId, agentRegistrationId, captureGeneration, contextGeneration, taskText } = input;
  const nativeTurnId = `${cohort}-turn-${index}`;
  const nativeSessionId = `${cohort}-session-${Math.floor(index / 4)}`;
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: nativeTurnId,
    agentRegistrationId: agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    agentSessionGeneration: 1,
    nativeSessionId,
    nativeTurnId,
  }).record;
  const payloadSha256 = `sha256:${createHash('sha256').update(taskText).digest('hex')}`;
  const accepted = core.stack.sourceEvidence.connectorCapture.accept(
    {
      agentRegistrationId: agentRegistrationId,
      connectorInstallationId: 'p4-remote-installation',
      nativeSessionId,
      nativeTurnId,
      eventKind: 'USER_PROMPT_SUBMITTED',
      origin: 'LIVE',
      bridgeRequestId: randomUUID(),
      agentSessionGeneration: 1,
      permissionGeneration: captureGeneration,
      deletionGenerationObserved: 0,
      stopCycle: null,
      stopHookActive: null,
      payloadSha256,
      payload: taskText,
      cwdHint: '/synthetic/context',
      occurredAtMs: Date.now(),
      capturedAtMs: Date.now(),
    },
    { maxPendingEvents: 20, maxPendingPayloadBytes: 10_000 },
  );
  const source = core.stack.sourceEvidence.connectorCapture.capture({
    connectorTurnId: accepted.connectorTurnId,
    userId,
    agentRegistrationId: agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    nativeSessionId,
    nativeTurnId,
    eventKind: 'USER_PROMPT_SUBMITTED',
    payload: taskText,
    payloadSha256,
    cwdHint: '/synthetic/context',
    permissionGeneration: captureGeneration,
    deletionGenerationObserved: 0,
    occurredAtMs: Date.now(),
    capturedAtMs: Date.now(),
    receivedAtMs: Date.now(),
  });
  expect(
    core.stack.agentRuntime.linkSourceFact({
      kind: 'SOURCE_TURN',
      agentRegistrationId: agentRegistrationId,
      connectorInstallationId: 'p4-remote-installation',
      nativeSessionId,
      nativeTurnId,
      sourceId: source.sourceId,
      sourceRevisionId: source.sourceRevisionId,
      evidenceSpanId: source.evidenceSpanId,
    }),
  ).toBe(true);
  if (accepted.inboxId === null) throw new Error('native Source inbox receipt missing');
  const inboxClaim = core.stack.sourceEvidence.connectorCapture.claim(accepted.inboxId, 30_000);
  if (inboxClaim === null) throw new Error('native Source inbox not claimable');
  core.stack.sourceEvidence.connectorCapture.complete(accepted.inboxId, inboxClaim.claimToken, source.sourceRevisionId);
  const delivery = await core.stack.agentRuntime.requestContextForRun(
    {
      turnId: nativeTurnId,
      nativeTurnId,
      agentRegistrationId: agentRegistrationId,
      connectorInstallationId: 'p4-remote-installation',
      agentSessionGeneration: 1,
      nativeSessionId,
      userId,
      contextPermissionGeneration: contextGeneration,
      deletionGenerationObserved: 0,
      taskText,
      currentCwd: '/synthetic/context',
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  expect(delivery.delivery.outcome, JSON.stringify(delivery.delivery)).toBe('PREPARED');
  if (recordFeedback) {
    core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [run.runId],
        primaryExposureId: delivery.delivery.exposureId,
        contextHelpfulness: 'NOT_HELPFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: ['TOO_LONG'],
        itemJudgments: [],
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  return source.sourceId;
}

async function verifyRemoteShadowDeletionRace(input: {
  core: RunningCore;
  userId: string;
  agentRegistrationId: string;
  captureGeneration: number;
  contextGeneration: number;
  taskText: string;
  candidateId: string;
  holdEmbedding: (hold: { readonly entered: () => void; readonly release: Promise<void> } | null) => void;
}): Promise<void> {
  const shadow = input.core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId: input.candidateId,
    expectedBaselineRevision: 0,
  });
  const sourceId = await recordNativeContextUnit(input, 1, 'shadow-delete-race', false);
  expect(input.core.stack.db.get(`SELECT owner, ref_kind FROM ev_dependencies WHERE evaluation_id = ? AND ref_id = ?`, shadow.shadowId, sourceId)).toEqual({
    owner: 'SE',
    ref_kind: 'SOURCE',
  });
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  input.holdEmbedding({ entered, release: blocked });
  let startTimeout: ReturnType<typeof setTimeout> | null = null;
  try {
    const pending = input.core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await Promise.race([
      started,
      new Promise<never>((_, reject) => {
        startTimeout = setTimeout(() => reject(new Error('remote shadow call did not start')), 5_000);
      }),
    ]);
    const target = input.core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
    if (target === null) throw new Error('remote shadow Source deletion target missing');
    const deletion = input.core.stack.sourceDeletionCommands.request({ sourceId, expectedSourceGeneration: target.sourceGeneration });
    let view = input.core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
    for (let pass = 0; pass < 100 && view?.status !== 'completed'; pass += 1) {
      view = input.core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
    }
    expect(view?.status).toBe('completed');
    release();
    await pending;
    expect(input.core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)).toEqual({ state: 'INVALIDATED' });
    expect(input.core.stack.db.get('SELECT candidate_result_json FROM ev_evaluation_units WHERE evaluation_id = ?', shadow.shadowId)).toEqual({
      candidate_result_json: null,
    });
  } finally {
    if (startTimeout !== null) clearTimeout(startTimeout);
    release();
    input.holdEmbedding(null);
  }
}

function captureControlledContextSource(input: {
  core: RunningCore;
  userId: string;
  agentRegistrationId: string;
  captureGeneration: number;
  taskText: string;
}) {
  const payloadSha256 = `sha256:${createHash('sha256').update(input.taskText).digest('hex')}`;
  const turn = input.core.stack.sourceEvidence.connectorCapture.accept(
    {
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: 'p4-remote-installation',
      nativeSessionId: 'controlled-session',
      nativeTurnId: 'controlled-turn',
      eventKind: 'USER_PROMPT_SUBMITTED',
      origin: 'LIVE',
      bridgeRequestId: randomUUID(),
      agentSessionGeneration: 1,
      permissionGeneration: input.captureGeneration,
      deletionGenerationObserved: 0,
      stopCycle: null,
      stopHookActive: null,
      payloadSha256,
      payload: input.taskText,
      cwdHint: '/synthetic/controlled',
      occurredAtMs: Date.now(),
      capturedAtMs: Date.now(),
    },
    { maxPendingEvents: 20, maxPendingPayloadBytes: 10_000 },
  );
  return input.core.stack.sourceEvidence.connectorCapture.capture({
    connectorTurnId: turn.connectorTurnId,
    userId: input.userId,
    agentRegistrationId: input.agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    nativeSessionId: 'controlled-session',
    nativeTurnId: 'controlled-turn',
    eventKind: 'USER_PROMPT_SUBMITTED',
    payload: input.taskText,
    payloadSha256,
    cwdHint: '/synthetic/controlled',
    permissionGeneration: input.captureGeneration,
    deletionGenerationObserved: 0,
    occurredAtMs: Date.now(),
    capturedAtMs: Date.now(),
    receivedAtMs: Date.now(),
  });
}

async function startRemoteContextCore(qa = false, qaIdentityKind: 'IMMUTABLE_REVISION' | 'MUTABLE_ALIAS' = 'IMMUTABLE_REVISION') {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p4-remote-replay-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const start = (await import('../../dist/composition/root.js')).startCore as unknown as typeof startCore;
  const embeddingCalls: string[] = [];
  let embeddingHold: { readonly entered: () => void; readonly release: Promise<void> } | null = null;
  let qaProviderFingerprint = 'evolution-qa-fixture';
  const platform = new FakePlatformAdapter(dataDir);
  const core = await start({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
    modelTransport: async (url, init) => {
      const body = JSON.parse(init.body) as {
        model: string;
        input?: string[];
        messages?: Array<{ content: string }>;
        response_format?: { json_schema?: { name?: string } };
      };
      if (body.response_format?.json_schema?.name === 'sapilume_evidence_answer') {
        const request = JSON.parse(body.messages![1]!.content) as { question: string; evidence: Array<{ alias: string; quote: string }> };
        const first = request.evidence[0]!;
        const result = request.question.includes('not stated')
          ? { kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE' }
          : { kind: 'ANSWER', claims: [{ text: first.quote, citations: [first.alias] }] };
        return new Response(
          JSON.stringify({
            model: body.model,
            system_fingerprint: qaProviderFingerprint,
            choices: [{ message: { content: JSON.stringify({ result }) } }],
            usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (body.input === undefined) return cognitionTransport(url, init);
      embeddingCalls.push(body.input[0]!);
      if (embeddingHold !== null) {
        embeddingHold.entered();
        await embeddingHold.release;
      }
      return new Response(JSON.stringify({ model: body.model, data: [{ index: 0, embedding: [3, 4] }], usage: { prompt_tokens: 7, total_tokens: 7 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  cores.push(core);
  const userId = core.stack.userControl.getState().userId;
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('synthetic Agent unavailable');
  const initial = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'seed-turn',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p4-remote-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'seed-session',
    nativeTurnId: 'seed-turn',
  }).record;
  const profile = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'p4-remote-cognition-model',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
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
  const taskText = 'Synthetic deployment policy';
  for (const [index, name] of ['alpha', 'bravo', 'cider', 'delta'].entries()) {
    const source = core.stack.runFeedback.record({
      userId,
      runId: initial.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `${taskText} ${name} uses a fixed rollback window.`,
    });
    const remembered = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember synthetic policy ${name}.`,
      callerIdempotencyKey: `p4-remote-world-claim-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(remembered, JSON.stringify(remembered)).toMatchObject({ finalResult: 'SAVED' });
    for (let pass = 0; pass < 20; pass += 1) {
      if ((await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })) === 0) break;
    }
  }
  const embeddingProfile = await core.stack.modelProfiles.saveModelProfile({
    role: 'EMBEDDING',
    endpointUrl: 'https://models.example.test/v1/embeddings',
    modelId: 'p4-remote-embedding-model',
    credential: { action: 'clear' },
    limits: { kind: 'EMBEDDING', dimension: 2, timeoutMs: 5_000 },
  });
  await core.stack.modelProfiles.smokeModelProfile({
    role: 'EMBEDDING',
    profileId: embeddingProfile.profileId,
    expectedGeneration: embeddingProfile.generation,
  });
  const activeEmbedding = await core.stack.modelProfiles.activateModelProfile({
    role: 'EMBEDDING',
    profileId: embeddingProfile.profileId,
    expectedGeneration: embeddingProfile.generation,
  });
  for (const modelPurpose of ['EMBEDDING_INDEX', 'EMBEDDING_QUERY', 'EVOLUTION_EVALUATION'] as const) {
    core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: activeEmbedding.profileId,
        profileGeneration: activeEmbedding.generation,
        modelRole: 'EMBEDDING',
        modelPurpose,
        destinationFingerprint: activeEmbedding.destinationFingerprint,
      }),
    });
  }
  core.stack.cognitionVectorGeneration.requestRebuild();
  for (let pass = 0; pass < 30 && core.stack.cognitionVectorGeneration.status().readiness === 'BUILDING'; pass += 1) {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  }
  expect(core.stack.cognitionVectorGeneration.status().readiness).toBe('CURRENT');
  const captureGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'NEW_CONVERSATION_CAPTURE',
    userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  const contextGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  if (qa) {
    for (const modelPurpose of ['EVIDENCE_ANSWER', 'EVOLUTION_EVALUATION'] as const) {
      core.stack.dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: active.profileId,
          profileGeneration: active.generation,
          modelRole: 'LLM',
          modelPurpose,
          destinationFingerprint: active.destinationFingerprint,
        }),
      });
    }
    expect(await core.stack.context.qualifyEvidenceAnswer({ modelIdentityKind: qaIdentityKind, signal: new AbortController().signal })).toMatchObject({
      state: 'QUALIFIED',
    });
  }
  const recordNativeUnit = (index: number, cohort: string) =>
    recordNativeContextUnit(
      {
        core,
        userId,
        agentRegistrationId: connection.agentRegistrationId,
        captureGeneration: captureGrant.generation,
        contextGeneration: contextGrant.generation,
        taskText,
      },
      index,
      cohort,
    );
  return {
    core,
    dataDir,
    platform,
    userId,
    connection,
    captureGrant,
    contextGrant,
    taskText,
    active,
    embeddingCalls,
    recordNativeUnit,
    holdEmbedding: (hold: typeof embeddingHold) => {
      embeddingHold = hold;
    },
    setQaProviderFingerprint: (fingerprint: string) => {
      qaProviderFingerprint = fingerprint;
    },
  };
}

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
});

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
