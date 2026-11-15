import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import type { ModelTransport } from '../adapters/remote-model/remote-model-transport.js';
import { startCore, type RunningCore } from '../composition/root.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort } from './core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from './isolated-agent-probes.mjs';
import { loopbackHttpsCertificate, loopbackHttpsTransport } from './loopback-https.js';

// Collect the compiled composition before the individual test deadline starts.
const start = (await import('../../dist/composition/root.js')).startCore as unknown as typeof startCore;

const roots: string[] = [];
const cores: RunningCore[] = [];
const providerServers: Array<() => Promise<void>> = [];
export async function cleanupRemoteContextCores(): Promise<void> {
  vi.restoreAllMocks();
  while (cores.length > 0) await cores.pop()!.close();
  while (providerServers.length > 0) await providerServers.pop()!();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
}

export function deleteSharedRouteTrainingSource(
  core: RunningCore,
  sourceId: string,
  evaluationIds: readonly string[],
  routeProfile: { readonly profileId: string; readonly generation: number },
): void {
  for (const evaluationId of evaluationIds) {
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluationId)).toEqual({ state: 'PASS' });
    expect(
      core.stack.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_dependencies WHERE evaluation_id = ?
         AND owner = 'SE' AND ref_kind = 'SOURCE' AND ref_id = ?`,
        evaluationId,
        sourceId,
      )?.count,
    ).toBeGreaterThan(0);
  }
  const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
  if (target === null) throw new Error('shared route training Source missing');
  const deletion = core.stack.sourceDeletionCommands.request({ sourceId, expectedSourceGeneration: target.sourceGeneration });
  for (const evaluationId of evaluationIds)
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluationId)).toEqual({ state: 'INVALIDATED' });
  expect(core.stack.evolution.eligibleActiveLlm(routeProfile.profileId, routeProfile.generation)).toBe(false);
  const contextId = evaluationIds[1]!;
  const token = core.stack.db.get<{ validity_generation: number; payload_digest: string }>(
    `SELECT evaluation.validity_generation, candidate.payload_digest FROM ev_evaluations AS evaluation
     JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id WHERE evaluation.evaluation_id = ?`,
    contextId,
  );
  if (token === undefined) throw new Error('historical Context token missing');
  expect(core.stack.evolution.contextPolicyTokenValid(contextId, token.validity_generation - 1, token.payload_digest, Date.now())).toBe(false);
  let operation = core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
  for (let pass = 0; pass < 100 && operation?.status !== 'completed'; pass += 1) operation = core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
  expect(operation?.status).toBe('completed');
}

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

export async function recordNativeContextUnit(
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
  feedbackMode: 'TOO_LONG' | 'NEEDED_NOT_PROVIDED' | 'VECTOR_FAILURE' = 'TOO_LONG',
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
      userId,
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
      conversationCaptureGeneration: 0,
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
    const packId = core.stack.context.packIdForIdentity(delivery.delivery.contextPackIdentity!, run.runId)!;
    const missing =
      feedbackMode === 'NEEDED_NOT_PROVIDED'
        ? core.stack.db.get<{ revisionId: string }>(
            `SELECT cognitive_revision_id AS revisionId FROM cg_revisions
             WHERE lifecycle_state = 'ACTIVE' AND statement LIKE '%policy alpha uses%'
               AND cognitive_revision_id NOT IN (SELECT cognitive_revision_id FROM ct_context_pack_items WHERE pack_id = ?)
             ORDER BY cognitive_revision_id LIMIT 1`,
            packId,
          )
        : undefined;
    if (feedbackMode === 'NEEDED_NOT_PROVIDED') expect(missing).toBeDefined();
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
        contextHelpfulness: feedbackMode === 'VECTOR_FAILURE' ? 'UNSURE' : 'NOT_HELPFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: feedbackMode === 'TOO_LONG' ? ['TOO_LONG'] : feedbackMode === 'VECTOR_FAILURE' ? ['TOO_SLOW'] : ['MISSING_CONTEXT'],
        itemJudgments: missing === undefined ? [] : [{ packId: null, cognitiveRevisionId: missing.revisionId, judgment: 'NEEDED_NOT_PROVIDED' }],
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  return source.sourceId;
}

export async function verifyRemoteShadowDeletionRace(input: {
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

export function captureControlledContextSource(input: {
  core: RunningCore;
  userId: string;
  agentRegistrationId: string;
  captureGeneration: number;
  taskText: string;
}) {
  const payloadSha256 = `sha256:${createHash('sha256').update(input.taskText).digest('hex')}`;
  const turn = input.core.stack.sourceEvidence.connectorCapture.accept(
    {
      userId: input.userId,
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

export async function startRemoteContextCore(
  qa = false,
  qaIdentityKind: 'IMMUTABLE_REVISION' | 'MUTABLE_ALIAS' = 'IMMUTABLE_REVISION',
  realHttps = false,
  options: {
    readonly embedding?: (text: string) => readonly number[] | null;
    readonly sourceText?: (name: string, text: string) => string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p4-remote-replay-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const embeddingCalls: string[] = [];
  let embeddingHold: { readonly entered: () => void; readonly release: Promise<void> } | null = null;
  let qaHold: { readonly entered: () => void; readonly release: Promise<void> } | null = null;
  let qaProviderFingerprint = 'evolution-qa-fixture';
  const platform = new FakePlatformAdapter(dataDir);
  const providerRequests: string[] = [];
  const fixtureTransport: ModelTransport = async (url, init) => {
    const body = JSON.parse(init.body) as {
      model: string;
      input?: string[];
      messages?: Array<{ content: string }>;
      response_format?: { json_schema?: { name?: string } };
    };
    if (body.response_format?.json_schema?.name === 'sapilume_evidence_answer') {
      if (qaHold !== null) {
        qaHold.entered();
        await qaHold.release;
      }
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
    const embedding = options.embedding === undefined ? [3, 4] : options.embedding(body.input[0]!);
    if (embedding === null) return new Response('synthetic unavailable', { status: 503 });
    return new Response(JSON.stringify({ model: body.model, data: [{ index: 0, embedding }], usage: { prompt_tokens: 7, total_tokens: 7 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  let providerUrl = 'https://models.example.test';
  if (realHttps) {
    const server = createServer(loopbackHttpsCertificate(), (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        providerRequests.push(request.url ?? '');
        void (async () => {
          const result = await fixtureTransport(`https://localhost${request.url ?? ''}`, {
            method: request.method ?? 'POST',
            headers: {},
            body: Buffer.concat(chunks).toString('utf8'),
            signal: new AbortController().signal,
            redirect: 'manual',
          });
          if (response.destroyed) return;
          response.writeHead(result.status, { 'content-type': result.headers.get('content-type') ?? 'application/json' });
          response.end(await result.text());
        })().catch((error: unknown) => {
          if (!response.destroyed) response.destroy(error instanceof Error ? error : new Error('fixture provider failure'));
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    providerUrl = `https://localhost:${(server.address() as AddressInfo).port}`;
    providerServers.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error === undefined ? resolve() : reject(error)));
          server.closeAllConnections();
        }),
    );
  }
  const core = await start({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
    modelTransport: realHttps ? loopbackHttpsTransport() : fixtureTransport,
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
    endpointUrl: `${providerUrl}/v1/chat/completions`,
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
    const sourceText = `${taskText} ${name} uses a fixed rollback window.`;
    const source = core.stack.runFeedback.record({
      userId,
      runId: initial.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: options.sourceText?.(name, sourceText) ?? sourceText,
    });
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2_000, interval: 1 },
    );
    const remembered = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember synthetic policy ${name}.`,
      callerIdempotencyKey: `p4-remote-world-claim-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(remembered, JSON.stringify(remembered)).toMatchObject({ finalResult: 'SAVED' });
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2_000, interval: 1 },
    );
  }
  const embeddingProfile = await core.stack.modelProfiles.saveModelProfile({
    role: 'EMBEDDING',
    endpointUrl: `${providerUrl}/v1/embeddings`,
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
  const rebuildDeadlineMs = Date.now() + 30_000;
  while (core.stack.cognitionVectorGeneration.status().readiness === 'BUILDING' && Date.now() < rebuildDeadlineMs) {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    if (core.stack.cognitionVectorGeneration.status().readiness === 'BUILDING') {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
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
  const recordNativeUnit = (index: number, cohort: string, queryText = qa ? `Explain ${taskText} from the cited evidence.` : taskText) =>
    recordNativeContextUnit(
      {
        core,
        userId,
        agentRegistrationId: connection.agentRegistrationId,
        captureGeneration: captureGrant.generation,
        contextGeneration: contextGrant.generation,
        taskText: queryText,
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
    taskText: qa ? `Explain ${taskText} from the cited evidence.` : taskText,
    active,
    embeddingCalls,
    providerRequests,
    recordNativeUnit,
    restart: async () => {
      await core.close();
      const reopened = await start({
        dataDir,
        uiDir,
        platform,
        port: await freePort(),
        autoOpen: false,
        ...ISOLATED_AGENT_PROBES,
        modelTransport: realHttps ? loopbackHttpsTransport() : fixtureTransport,
      });
      cores.push(reopened);
      return reopened;
    },
    holdEmbedding: (hold: typeof embeddingHold) => {
      embeddingHold = hold;
    },
    holdQa: (hold: typeof qaHold) => {
      qaHold = hold;
    },
    setQaProviderFingerprint: (fingerprint: string) => {
      qaProviderFingerprint = fingerprint;
    },
  };
}
