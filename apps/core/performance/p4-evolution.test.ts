import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, expect, it } from 'vitest';
import type { ModelTransport } from '../src/adapters/remote-model/openai-compatible-transport.js';
import { openControlCenter } from '../src/composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../src/composition/root.js';
import { selectContextLines, type ContextSelectionLine } from '../src/modules/context/context-policy-selection.js';
import { exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../src/platform/platform-adapter.js';
import { freePort, loopbackHttp } from '../src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';

const WARMUPS = 3;
const SAMPLES = 30;
const roots: string[] = [];
const cores: RunningCore[] = [];
let executed = false;
let modelCalls = 0;

afterAll(async () => {
  const errors: unknown[] = [];
  for (const core of cores.reverse()) {
    try {
      await core.close();
    } catch (error) {
      errors.push(error);
    }
  }
  for (const root of roots.reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (!executed) errors.push(new Error('P4 Context performance denominator did not execute'));
  if (errors.length > 0) throw new AggregateError(errors, 'P4 Context performance cleanup failed');
});

function percentile(values: readonly number[], part: number): number {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.ceil(ordered.length * part) - 1]!;
}

function measure<T>(action: () => T, verify: (value: T) => void): number[] {
  const samples: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const started = performance.now();
    const value = action();
    const elapsed = performance.now() - started;
    verify(value);
    if (index >= WARMUPS) samples.push(elapsed);
  }
  return samples;
}

const modelTransport: ModelTransport = async (_url, init) => {
  modelCalls += 1;
  const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
  const request = JSON.parse(body.messages[1]!.content) as { spans: Array<{ spanId: string; sourceRevisionId: string; text: string }> };
  const span = request.spans[0];
  if (span === undefined) throw new Error('real Cognition request lacked a span');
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
                  rationaleSummary: 'synthetic evidence-bound response',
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

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p4-evolution-performance-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const compiledStart = (await import('../dist/composition/root.js')).startCore as unknown as typeof startCore;
  const core = await compiledStart({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
    modelTransport,
  });
  cores.push(core);
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('isolated Codex registration missing');
  const userId = core.stack.userControl.getState().userId;
  const profile = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'p4-evolution-performance-model',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
  });
  await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
  const active = await core.stack.modelProfiles.activateModelProfile({
    role: 'LLM',
    profileId: profile.profileId,
    expectedGeneration: profile.generation,
  });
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
  const seedRun = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'p4-performance-seed',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p4-performance',
    agentSessionGeneration: 1,
    nativeSessionId: 'p4-performance-seed-session',
    nativeTurnId: 'p4-performance-seed',
  }).record;
  for (const [index, name] of ['alpha', 'bravo', 'cider', 'delta'].entries()) {
    const source = core.stack.runFeedback.record({
      userId,
      runId: seedRun.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `Blue deployment policy ${name} uses a fixed rollback window.`,
    });
    const result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember synthetic policy ${name}.`,
      callerIdempotencyKey: `p4-performance-cognition-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(result.finalResult).toBe('SAVED');
    if (result.cognitionId === null) throw new Error('real Cognition was not created');
    for (let pass = 0; pass < 20; pass += 1) {
      if ((await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })) === 0) break;
      if (pass === 19) throw new Error('Cognition maintenance did not drain');
    }
  }
  const contextGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, enabled: true, remoteAttemptBudget: 0 });
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('Evolution programme missing');
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
  });
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('web bootstrap ticket missing');
  const bootstrap = await loopbackHttp({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  const session = JSON.parse(bootstrap.body) as { sessionToken: string };
  const headers = { host: canonical.host, origin: canonical.origin, 'x-sapilume-web-session': session.sessionToken };
  return { core, userId, connection, contextGrant, programmeId, headers };
}

it('measures the first real Context loop, policy lookup, shadow, scan and bounded HTTP metadata', async () => {
  executed = true;
  const { core, userId, connection, contextGrant, programmeId, headers } = await fixture();
  const packIds: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const turnId = `p4-performance-turn-${index}`;
    const delivery = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId,
        nativeTurnId: turnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p4-performance',
        agentSessionGeneration: 1,
        nativeSessionId: `p4-performance-session-${Math.floor(index / 4)}`,
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: 'Blue deployment policy',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    if ('transient' in delivery || delivery.delivery.outcome !== 'PREPARED') {
      throw new Error(`real Context delivery failed: ${JSON.stringify(delivery)}`);
    }
    const pack = core.stack.db.get<{ pack_id: string; metadata_json: string }>(
      `SELECT pack.pack_id, frame.metadata_json FROM ct_context_packs AS pack
       JOIN ct_context_selection_frames AS frame ON frame.pack_id = pack.pack_id
       WHERE pack.run_id = ? ORDER BY pack.created_at_ms DESC LIMIT 1`,
      delivery.record.runId,
    );
    if (pack === undefined) throw new Error('real Context frame missing');
    packIds.push(pack.pack_id);
    const frame = JSON.parse(pack.metadata_json) as {
      candidates: (ContextSelectionLine & { selected: boolean })[];
      maxItems: number;
      outputBudgetChars: number;
    };
    const baseline = selectContextLines({
      candidates: frame.candidates,
      maxItems: frame.maxItems,
      maxChars: frame.outputBudgetChars,
      optionalBudgetPercent: 100,
    });
    const candidate = selectContextLines({
      candidates: frame.candidates,
      maxItems: frame.maxItems,
      maxChars: frame.outputBudgetChars,
      optionalBudgetPercent: 75,
    });
    const irrelevant = baseline.selectedRevisionIds.find((revisionId) => !candidate.selectedRevisionIds.includes(revisionId));
    if (irrelevant === undefined) throw new Error('real frame did not yield an adjacent budget contrast');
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
        itemJudgments: [{ packId: pack.pack_id, cognitiveRevisionId: irrelevant, judgment: 'PROVIDED_IRRELEVANT' }],
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  const scan = core.stack.evolution.scanFeedback(Date.now());
  expect(scan).toMatchObject({ state: 'SCANNED', scanned: 12, inserted: 12 });
  const evaluation = core.stack.db.get<{ evaluation_id: string; candidate_id: string }>(
    `SELECT evaluation_id, candidate_id FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE'`,
    programmeId,
  );
  if (evaluation === undefined) throw new Error('real frozen evaluation missing');
  const claim = core.stack.evolution.claimDue(Date.now(), 1)[0];
  if (claim?.workId !== `evaluation:${evaluation.evaluation_id}`) throw new Error('real evaluation work missing');
  const evaluateStarted = performance.now();
  await core.stack.evolution.executeClaim(claim, new AbortController().signal);
  const evaluateMs = performance.now() - evaluateStarted;
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)).toEqual({
    state: 'AWAITING_JUDGMENT',
  });
  const shadow = core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId: evaluation.candidate_id,
    expectedBaselineRevision: 0,
  });
  const callsBeforeShadow = modelCalls;
  const shadowDelivery = await core.stack.agentRuntime.requestContextForRun(
    {
      turnId: 'p4-performance-shadow-turn',
      nativeTurnId: 'p4-performance-shadow-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p4-performance',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-performance-shadow-session',
      userId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: 0,
      taskText: 'Blue deployment policy',
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  if ('transient' in shadowDelivery || shadowDelivery.delivery.outcome !== 'PREPARED') {
    throw new Error('shadow baseline Context delivery failed');
  }
  expect(shadowDelivery.record.policyEvaluationId).toBeNull();
  expect(modelCalls).toBe(callsBeforeShadow);
  const shadowClaim = core.stack.evolution.claimDue(Date.now(), 1)[0];
  if (shadowClaim?.workId !== `evaluation:${shadow.shadowId}`) throw new Error('shadow work missing');
  await core.stack.evolution.executeClaim(shadowClaim, new AbortController().signal);
  expect(modelCalls).toBe(callsBeforeShadow);
  expect(
    core.stack.db.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND candidate_result_json IS NOT NULL',
      shadow.shadowId,
    )?.count,
  ).toBe(1);
  const shadowRevision = core.stack.evolution.overview().shadow?.revision;
  if (shadowRevision === undefined) throw new Error('shadow revision missing');
  core.stack.evolution.cancelShadow({
    commandId: randomUUID(),
    shadowId: shadow.shadowId,
    expectedSessionRevision: shadowRevision,
  });
  for (const unit of core.stack.db.all<{ unit_id: string }>(
    'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    evaluation.evaluation_id,
  )) {
    const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)?.revision;
    if (revision === undefined) throw new Error('evaluation revision missing');
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: evaluation.evaluation_id,
        unitId: unit.unit_id,
        validityGeneration: 1,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
  }
  const passed = core.stack.db.get<{ revision: number; state: string }>(
    'SELECT revision, state FROM ev_evaluations WHERE evaluation_id = ?',
    evaluation.evaluation_id,
  );
  if (passed?.state !== 'PASS') throw new Error('real user comparison did not pass');
  const activation = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: evaluation.evaluation_id,
    expectedProgrammeRevision: 1,
    expectedEvaluationRevision: passed.revision,
    expectedPolicyRevision: 0,
  });
  const resolved = measure(
    () => core.stack.evolution.activeContextPolicy(Date.now()),
    (policy) => expect(policy?.candidateId).toBe(activation.candidateId),
  );
  const scanSamples = measure(
    () => core.stack.evolution.scanFeedback(Date.now()),
    (value) => expect(value.state).toBe('SCANNED'),
  );
  const comparisonRunId = core.stack.db.get<{ run_id: string }>('SELECT run_id FROM ct_context_packs WHERE pack_id = ?', packIds[0]!)?.run_id;
  if (comparisonRunId === undefined) throw new Error('real frame Run missing');
  const comparison = measure(
    () =>
      core.stack.context.compareSamePool({
        packId: packIds[0]!,
        runIds: [comparisonRunId],
        neededRevisionIds: [],
        irrelevantRevisionIds: [],
        optionalBudgetPercent: 75,
      }),
    (value) => expect(value.state).toBe('READY'),
  );
  const path = `/api/v1/evolution/evaluations/${evaluation.evaluation_id}`;
  const httpSamples: number[] = [];
  let maxBodyBytes = 0;
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const started = performance.now();
    const response = await loopbackHttp({ port: core.port, path, method: 'GET', headers });
    const elapsed = performance.now() - started;
    expect(response.status).toBe(200);
    const body = Buffer.byteLength(response.body);
    maxBodyBytes = Math.max(maxBodyBytes, body);
    if (index >= WARMUPS) httpSamples.push(elapsed);
  }
  const activeLlm = core.stack.modelProfiles.modelRoleProfiles('LLM').active;
  if (activeLlm === null) throw new Error('performance LLM A missing');
  const savedBackup = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'p4-evolution-performance-backup',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
  });
  const backup = await core.stack.modelProfiles.smokeModelProfile({
    role: 'LLM',
    profileId: savedBackup.profileId,
    expectedGeneration: savedBackup.generation,
  });
  const callsBeforeRoleReads = modelCalls;
  const roleSamples: number[] = [];
  let maxRoleBodyBytes = 0;
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const started = performance.now();
    const response = await loopbackHttp({ port: core.port, path: '/api/v1/model-profiles/llm', method: 'GET', headers });
    const elapsed = performance.now() - started;
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as { profiles: { active: { profileId: string }; backups: Array<{ profileId: string }> } };
    expect(body.profiles.active.profileId).toBe(activeLlm.profileId);
    expect(body.profiles.backups.map((profile) => profile.profileId)).toEqual([backup.profileId]);
    maxRoleBodyBytes = Math.max(maxRoleBodyBytes, Buffer.byteLength(response.body));
    if (index >= WARMUPS) roleSamples.push(elapsed);
  }
  expect(modelCalls).toBe(callsBeforeRoleReads);
  const metrics = {
    corpus: { runs: 12, evaluations: 1, evaluatedMs: evaluateMs },
    policy: { p95: percentile(resolved, 0.95), p99: percentile(resolved, 0.99) },
    contextCompare: { p95: percentile(comparison, 0.95) },
    scan: { p95: percentile(scanSamples, 0.95) },
    inspector: { p95: percentile(httpSamples, 0.95), maxBodyBytes },
    modelRoute: { p95: percentile(roleSamples, 0.95), maxBodyBytes: maxRoleBodyBytes },
  };
  console.info(`P4 first Context loop performance: ${JSON.stringify(metrics)}`);
  expect(metrics.policy.p95).toBeLessThanOrEqual(5);
  expect(metrics.policy.p99).toBeLessThanOrEqual(10);
  expect(metrics.contextCompare.p95).toBeLessThanOrEqual(10);
  expect(metrics.scan.p95).toBeLessThanOrEqual(20);
  expect(metrics.inspector.p95).toBeLessThanOrEqual(200);
  expect(metrics.inspector.maxBodyBytes).toBeLessThanOrEqual(128 * 1024);
  expect(metrics.modelRoute.p95).toBeLessThanOrEqual(200);
  expect(metrics.modelRoute.maxBodyBytes).toBeLessThanOrEqual(32 * 1024);
});
