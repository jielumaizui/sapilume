import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, expect, it, vi } from 'vitest';
import { startCore as startCompiledCore } from '../dist/composition/root.js';
import type { ModelTransport } from '../src/adapters/remote-model/remote-model-transport.js';
import { SqliteConfigurationRepository } from '../src/adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../src/adapters/sqlite/evolution-repository.js';
import { openControlCenter } from '../src/composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../src/composition/root.js';
import { selectContextLines, type ContextSelectionLine } from '../src/modules/context/context-policy-selection.js';
import { exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { assessContextJudgments, type ContextJudgedUnit } from '../src/modules/evolution/context-evaluation-gate.js';
import { EvolutionConfiguration } from '../src/modules/evolution/evolution-configuration.js';
import { CODEX_AGENT_TYPE } from '../src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../src/platform/platform-adapter.js';
import { freePort, loopbackHttp } from '../src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';
import { requestSourceBoundContext } from '../src/test-support/source-bound-context-fixture.js';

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
                    summary: 'B',
                    activities: [],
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

async function fixture(cognitionCount = 4) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p4-evolution-performance-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const compiledStart = startCompiledCore as unknown as typeof startCore;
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
  const names = ['alpha', 'bravo', 'cider', 'delta', ...Array.from({ length: Math.max(0, cognitionCount - 4) }, (_, index) => `extra-${index}`)];
  for (const [index, name] of names.entries()) {
    const source = core.stack.runFeedback.record({
      userId,
      runId: seedRun.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: cognitionCount === 20 ? `Blue ${index}` : `Blue deployment policy ${name} uses a fixed rollback window.`,
    });
    const result = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember synthetic policy ${name}.`,
      callerIdempotencyKey: `p4-performance-cognition-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(result.finalResult).toBe('SAVED');
    if (result.cognitionId === null) throw new Error('real Cognition was not created');
    await vi.waitFor(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        expect(core.stack.db.get("SELECT count(*) AS count FROM app_cognition_fts_work_receipts WHERE status <> 'done'")).toEqual({ count: 0 });
      },
      { timeout: 30_000 },
    );
  }
  const contextGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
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
    const delivery = await requestSourceBoundContext(
      core,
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
        conversationCaptureGeneration: 0,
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
  expect(scan.state).toBe('SCANNED');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_signals WHERE programme_id = ?', programmeId)).toEqual({ count: 12 });
  const evaluation = core.stack.db.get<{ evaluation_id: string; candidate_id: string }>(
    `SELECT evaluation_id, candidate_id FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE'`,
    programmeId,
  );
  if (evaluation === undefined) throw new Error('real frozen evaluation missing');
  const claim = core.stack.evolution.claimDue(Date.now(), 1)[0];
  if (claim?.workId !== `evaluation:${evaluation.evaluation_id}`) {
    throw new Error(`real evaluation work missing: ${claim?.workId ?? 'NO_CLAIM'}`);
  }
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
  const shadowDelivery = await requestSourceBoundContext(
    core,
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
      conversationCaptureGeneration: 0,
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

it('measures the complete Run, signal, evaluation and cleanup corpus through the original owners', async () => {
  executed = true;
  const { core, userId, connection, contextGrant, programmeId, headers } = await fixture(20);
  const repository = new SqliteEvolutionRepository(core.stack.db, new EvolutionConfiguration(new SqliteConfigurationRepository(core.stack.db)));
  const deletionGeneration = core.stack.dataLifecycle.ownerGenerations().deletionGeneration;
  const cutRefs: Array<{ sourceId: string; sourceRevisionId: string; commandId: string; runId: string }> = [];
  let cleanupSourceId: string | null = null;
  for (let runIndex = 0; runIndex < 1_000; runIndex += 1) {
    const turnId = `p4-large-turn-${runIndex}`;
    const common = {
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p4-large-corpus',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-large-corpus-session',
      nativeTurnId: turnId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: deletionGeneration,
      conversationCaptureGeneration: 0,
      currentCwd: null,
      signal: new AbortController().signal,
    };
    const initial = await core.stack.agentRuntime.requestContextForRun({ ...common, turnId, taskText: 'Blue deployment policy' }, () => 'ALLOWED');
    if ('transient' in initial || initial.delivery.outcome !== 'PREPARED') throw new Error(`large Run initial Context failed at ${runIndex}`);
    if (initial.content === null || initial.content.length > 2_200 || initial.delivery.durationMs > 1_500)
      throw new Error(`large Run initial Context exceeded budget at ${runIndex}`);
    let exposureId = initial.delivery.exposureId;
    for (let refreshIndex = 1; refreshIndex < 3; refreshIndex += 1) {
      const refresh = await core.stack.agentRuntime.requestExplicitContext(
        { ...common, runId: initial.record.runId, baseExposureId: exposureId, requestId: randomUUID(), queryText: 'Blue deployment policy' },
        () => 'ALLOWED',
      );
      if ('transient' in refresh || refresh.delivery.outcome !== 'PREPARED') throw new Error(`large Run refresh failed at ${runIndex}:${refreshIndex}`);
      if (refresh.content === null || refresh.content.length > 2_200 || refresh.delivery.durationMs > 1_500)
        throw new Error(`large Run refresh exceeded budget at ${runIndex}:${refreshIndex}`);
      exposureId = refresh.delivery.exposureId;
    }
    for (let feedbackIndex = 0; feedbackIndex < 5; feedbackIndex += 1) {
      const feedback =
        feedbackIndex === 0
          ? core.stack.runFeedback.record({
              userId,
              runId: initial.record.runId,
              commandId: randomUUID(),
              expectedFeedbackRevision: 0,
              feedback: {
                kind: 'TaskOutcomeFeedbackV1',
                feedbackId: randomUUID(),
                runIds: [initial.record.runId],
                primaryExposureId: exposureId,
                contextHelpfulness: 'NOT_HELPFUL',
                taskOutcome: 'PARTIAL',
                reasonCodes: ['TOO_LONG'],
                itemJudgments: [],
                note: '',
                reportedBy: 'USER',
              },
            })
          : core.stack.runFeedback.record({
              userId,
              runId: initial.record.runId,
              exposureId: null,
              commandId: randomUUID(),
              text: `Synthetic P4 Run feedback ${runIndex}:${feedbackIndex}`,
            });
      if (feedbackIndex !== 0) continue;
      cleanupSourceId ??= feedback.sourceId;
      if (cutRefs.length < 100)
        cutRefs.push({ sourceId: feedback.sourceId, sourceRevisionId: feedback.sourceRevisionId, commandId: feedback.commandId, runId: initial.record.runId });
    }
  }
  const scanSamples: number[] = [];
  const existingSignals = core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_signals')!.count;
  let insertedSignals = 0;
  for (let page = 0; page < 60; page += 1) {
    const started = performance.now();
    const result = core.stack.evolution.scanFeedback(Date.now(), false);
    const elapsed = performance.now() - started;
    expect(result.state).toBe('SCANNED');
    insertedSignals += result.inserted;
    if (page >= WARMUPS && page < WARMUPS + SAMPLES) {
      expect(result.scanned).toBe(100);
      scanSamples.push(elapsed);
    }
    if (result.scanned === 0) break;
  }
  expect(scanSamples).toHaveLength(SAMPLES);
  expect(existingSignals + insertedSignals).toBe(1_000);
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_signals')).toEqual({ count: 1_000 });
  expect(core.stack.db.get("SELECT COUNT(*) AS count FROM ar_context_delivery_results WHERE outcome = 'PREPARED'")).toEqual({ count: 3_000 });
  expect(core.stack.db.get("SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind = 'CONTEXT_COGNITION'")).toEqual({ count: 60_000 });
  expect(
    core.stack.db.get(
      `SELECT COUNT(*) AS count FROM ar_run_fact_links AS fact
       JOIN ar_run_coordination_records AS run ON run.run_id = fact.run_id
       WHERE fact.kind = 'USER_FEEDBACK' AND run.connector_installation_id = 'p4-large-corpus'`,
    ),
  ).toEqual({ count: 5_000 });
  if (cleanupSourceId === null) throw new Error('large corpus lacked a Source');
  expect(core.stack.db.get('SELECT MAX(items) AS maxItems FROM (SELECT COUNT(*) AS items FROM ct_context_pack_items GROUP BY pack_id)')).toEqual({
    maxItems: 20,
  });
  const judged: ContextJudgedUnit[] = Array.from({ length: 100 }, (_, index) => ({
    split: index < 80 ? 'TRAINING' : 'VERIFICATION',
    choice: index % 5 === 0 ? 'A' : 'TIE',
    leftArm: 'CANDIDATE',
    baselineChars: 100,
    candidateChars: 75,
  }));
  const beforeHeap = process.memoryUsage().heapUsed;
  const evaluationSamples = measure(
    () => assessContextJudgments(judged),
    (result) => expect(result).toMatchObject({ state: 'PASS', training: { total: 80 }, verification: { total: 20 } }),
  );
  const evaluationHeapBytes = Math.max(0, process.memoryUsage().heapUsed - beforeHeap);
  const units = Array.from({ length: 100 }, (_, index) => ({
    unitId: `p4-large-unit-${index}`,
    groupId: `p4-large-group-${Math.floor(index / 4)}`,
    split: index < 80 ? ('TRAINING' as const) : ('VERIFICATION' as const),
    feedbackRefs: [{ sourceRef: cutRefs[index]!.commandId, sourceVersion: cutRefs[index]!.sourceRevisionId }],
    runIds: [cutRefs[index]!.runId],
  }));
  for (let index = 0; index < 100; index += 1) {
    repository.freezeContextEvaluation({
      evaluationId: randomUUID(),
      programmeId,
      nowMs: Date.now() + index,
      validUntilMs: Date.now() + 86_400_000,
      restoreEpoch: 0,
      analysisDay: '2026-09-18',
      baseline: { candidateId: null, evaluationId: null, budgetPercent: 100, policyRevision: 0 },
      units,
      dependencies: cutRefs.map((ref) => ({ owner: 'SE' as const, refKind: 'SOURCE' as const, refId: ref.sourceId, refGeneration: ref.sourceRevisionId })),
    });
    repository.invalidateDependencies({
      owner: 'SE',
      refKind: 'SOURCE',
      refId: cleanupSourceId,
      reasonCode: 'DEPENDENCY_DELETED',
      nowMs: Date.now(),
    });
  }
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 100 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units')).toEqual({ count: 10_000 });
  const listSamples: number[] = [];
  let maxListBytes = 0;
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const started = performance.now();
    const response = await loopbackHttp({ port: core.port, path: '/api/v1/evolution/evaluations?history=true&limit=25', method: 'GET', headers });
    const elapsed = performance.now() - started;
    expect(response.status).toBe(200);
    expect((JSON.parse(response.body) as { items: unknown[]; nextCursor: unknown }).items).toHaveLength(25);
    maxListBytes = Math.max(maxListBytes, Buffer.byteLength(response.body));
    if (index >= WARMUPS) listSamples.push(elapsed);
  }
  const cleanupSamples: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const before = core.stack.db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE invalidation_reason = 'DEPENDENCY_DELETED'",
    )?.count;
    const started = performance.now();
    const complete = repository.transact(() => repository.deleteSourceSignals(cleanupSourceId, 100));
    const elapsed = performance.now() - started;
    const after = core.stack.db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE invalidation_reason = 'DEPENDENCY_DELETED'",
    )?.count;
    expect(complete).toBe(false);
    expect(after).toBe((before ?? 0) + 100);
    if (index >= WARMUPS) cleanupSamples.push(elapsed);
  }
  const metrics = {
    corpus: { runs: 1_000, exposures: 3_000, cognitionRefs: 60_000, feedbackRefs: 5_000, signals: 1_000, historyEvaluations: 100, unitRefs: 10_000 },
    evaluator: { p95: percentile(evaluationSamples, 0.95), heapBytes: evaluationHeapBytes },
    signalScan: { p95: percentile(scanSamples, 0.95) },
    historyList: { p95: percentile(listSamples, 0.95), maxBodyBytes: maxListBytes },
    cleanupQuantum: { p95: percentile(cleanupSamples, 0.95) },
  };
  console.info(`P4 historical evaluation performance: ${JSON.stringify(metrics)}`);
  expect(metrics.evaluator.p95).toBeLessThanOrEqual(500);
  expect(metrics.evaluator.heapBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  expect(metrics.signalScan.p95).toBeLessThanOrEqual(20);
  expect(metrics.historyList.p95).toBeLessThanOrEqual(200);
  expect(metrics.historyList.maxBodyBytes).toBeLessThanOrEqual(128 * 1024);
  expect(metrics.cleanupQuantum.p95).toBeLessThanOrEqual(20);
}, 180_000);
