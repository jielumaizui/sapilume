import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelTransport } from '../adapters/remote-model/remote-model-transport.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { type RunningCore, startCore } from './root.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function verifyGuidanceShadow(
  core: RunningCore,
  userId: string,
  runId: string,
  evaluationId: string,
  interpretationGuidance: string[],
  drainMaintenance: () => Promise<void>,
): Promise<void> {
  const candidate = core.stack.db.get<{ candidate_id: string }>('SELECT candidate_id FROM ev_evaluations WHERE evaluation_id = ?', evaluationId);
  if (candidate === undefined) throw new Error('guidance candidate missing');
  const beforeShadowBudget = core.stack.evolution.summary();
  core.stack.evolution.configure({
    commandId: randomUUID(),
    expectedRevision: beforeShadowBudget.revision,
    mode: 'BOUNDED_AUTO' as const,
    remoteAttemptBudget: 0,
  });
  expect(() =>
    core.stack.evolution.startShadow({
      commandId: randomUUID(),
      candidateId: candidate.candidate_id,
      expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
    }),
  ).toThrow();
  core.stack.evolution.configure({
    commandId: randomUUID(),
    expectedRevision: core.stack.evolution.summary().revision,
    mode: 'BOUNDED_AUTO' as const,
    remoteAttemptBudget: 20,
  });
  const shadow = core.stack.evolution.startShadow({
    commandId: randomUUID(),
    candidateId: candidate.candidate_id,
    expectedBaselineRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(core.stack.db.get('SELECT target, mode FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)).toEqual({
    target: 'COGNITION_GUIDANCE_V1',
    mode: 'SHADOW',
  });
  const shadowSource = core.stack.runFeedback.record({
    userId,
    runId: runId,
    exposureId: null,
    commandId: randomUUID(),
    text: 'Keep this newly observed task instruction clear.',
  });
  const shadowProgrammeId = core.stack.evolution.summary().programmeId;
  if (shadowProgrammeId === null) throw new Error('guidance shadow programme missing');
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: shadowProgrammeId, source: shadowSource.sourceId }),
  });
  await drainMaintenance();
  vi.setSystemTime(Date.now() + 1_000);
  const beforeProduction = interpretationGuidance.length;
  const shadowCommand = await core.stack.commandRouter.submitBrowserCommand({
    kind: 'REMEMBER',
    commandText: 'Remember the new shadow instruction.',
    callerIdempotencyKey: 'guidance-shadow-live',
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [shadowSource.evidenceSpanId] },
  });
  expect(shadowCommand.finalResult).toBe('SAVED');
  core.stack.evolution.scanFeedback(Date.now());
  await vi.waitUntil(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      return (
        core.stack.db.get<{ complete: number }>(
          'SELECT baseline_result_json IS NOT NULL AND candidate_result_json IS NOT NULL AS complete FROM ev_evaluation_units WHERE evaluation_id = ?',
          shadow.shadowId,
        )?.complete === 1
      );
    },
    { timeout: 2_000, interval: 1 },
  );
  expect(
    interpretationGuidance.length - beforeProduction,
    JSON.stringify({
      shadow: core.stack.db.get('SELECT state, observed_unit_count, cg_terminal_cursor FROM ev_observations WHERE observation_id = ?', shadow.shadowId),
      units: core.stack.db.all('SELECT ordinal, refs_json, invalidation_reason FROM ev_evaluation_units WHERE evaluation_id = ?', shadow.shadowId),
      work: core.stack.db.all('SELECT state, next_step, wait_reason FROM ev_work WHERE evaluation_id = ?', shadow.shadowId),
      evaluation: core.stack.db.get('SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId),
    }),
  ).toBe(3);
  expect(core.stack.db.get('SELECT observed_unit_count FROM ev_observations WHERE observation_id = ?', shadow.shadowId)).toEqual({ observed_unit_count: 1 });
  expect(
    core.stack.db.get(
      'SELECT baseline_result_json IS NOT NULL AS baseline, candidate_result_json IS NOT NULL AS candidate FROM ev_evaluation_units WHERE evaluation_id = ?',
      shadow.shadowId,
    ),
  ).toEqual({ baseline: 1, candidate: 1 });
  const shadowUnit = core.stack.db.get<{ unit_id: string; blind_left_arm: 'BASELINE' | 'CANDIDATE' }>(
    'SELECT unit_id, blind_left_arm FROM ev_evaluation_units WHERE evaluation_id = ?',
    shadow.shadowId,
  );
  const shadowEvaluation = core.stack.db.get<{ revision: number; validity_generation: number }>(
    'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
    shadow.shadowId,
  );
  if (shadowUnit === undefined || shadowEvaluation === undefined) throw new Error('guidance shadow judgment input missing');
  expect(
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: shadowEvaluation.revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: shadow.shadowId,
        unitId: shadowUnit.unit_id,
        validityGeneration: shadowEvaluation.validity_generation,
        choice: 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    }),
  ).toMatchObject({ evaluationState: 'AWAITING_JUDGMENT' });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'BASELINE' });
  vi.setSystemTime(Date.now() + 7 * 86_400_000 + 1);
  await vi.waitUntil(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      return core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)?.state === 'INSUFFICIENT';
    },
    { timeout: 2_000, interval: 1 },
  );
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)).toEqual({ state: 'INSUFFICIENT' });
  expect(
    JSON.parse(core.stack.db.get<{ result_json: string }>('SELECT result_json FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)!.result_json),
  ).toMatchObject({ total: 1, evaluable: 1, technicalViolations: 0, unknown: 0, unjudged: 0 });
}

async function verifyGuidanceRetryBundleRenewal(
  core: RunningCore,
  userId: string,
  runIds: readonly string[],
  drainMaintenance: () => Promise<void>,
  setProductionFailure: (enabled: boolean) => void,
): Promise<string> {
  const programmeId = core.stack.evolution.summary().programmeId;
  if (programmeId === null) throw new Error('combined CG programme missing');
  const record = async (cohort: string, count: number) => {
    setProductionFailure(true);
    for (let index = 0; index < count; index += 1) {
      vi.setSystemTime(Date.now() + 1_000);
      const failure = (index >= 4 && index < 8) || index === count - 1;
      const source = core.stack.runFeedback.record({
        userId,
        runId: runIds[index < 4 ? 0 : index < 8 ? 1 : 2]!,
        exposureId: null,
        commandId: randomUUID(),
        text: failure ? `Use persistent transport failure ${cohort} ${index}.` : `Use successful ${cohort} instruction ${index}.`,
      });
      core.stack.dataLifecycle.grantUse({
        useKind: 'EVOLUTION_ANALYSIS',
        userId,
        scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
      });
      await drainMaintenance();
      const key = `combined-${cohort}-${index}`;
      let result = await core.stack.commandRouter.submitBrowserCommand({
        kind: 'REMEMBER',
        commandText: `Remember ${cohort} instruction ${index}.`,
        callerIdempotencyKey: key,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
      });
      for (let pass = 0; pass < 6 && result.finalResult === null; pass += 1) {
        vi.setSystemTime(Date.now() + 60_000);
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
        await waitForImmediate();
        result = core.stack.commandRouter.browserCommandReceipt(key)!;
      }
      expect(result.finalResult).toBe(failure ? 'FAILED' : 'SAVED');
    }
    setProductionFailure(false);
  };
  await record('retry-evidence', 13);
  expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('SCANNED');
  const retries = core.stack.db.all<{ evaluation_id: string; revision: number; state: string }>(
    "SELECT evaluation_id, revision, state FROM ev_evaluations WHERE programme_id = ? AND target = 'COGNITION_RETRY_BUDGET_V1'",
    programmeId,
  );
  expect(retries).toHaveLength(1);
  const retry = retries[0]!;
  expect(retry.state).toBe('PASS');
  const mixed = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: retry.evaluation_id,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: retry.revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
  const bundle = core.stack.db.get<{ bundle_json: string }>('SELECT bundle_json FROM ev_candidates WHERE candidate_id = ?', mixed.candidateId);
  if (bundle === undefined) throw new Error('combined CG candidate missing');
  expect(JSON.parse(bundle.bundle_json).cognition).toMatchObject({
    guidanceText: 'Prefer the latest explicit user correction when interpreting a statement.',
    maxRetryRounds: 2,
  });
  await record('renewal-evidence', 13);
  const activeEvaluation = core.stack.db.get<{ valid_until_ms: number }>(
    'SELECT valid_until_ms FROM ev_evaluations WHERE evaluation_id = ?',
    retry.evaluation_id,
  );
  if (activeEvaluation === undefined) throw new Error('combined CG active validity missing');
  vi.setSystemTime(activeEvaluation.valid_until_ms - 6 * 86_400_000);
  core.stack.evolution.scanFeedback(Date.now());
  const renewal = core.stack.db.get<{ evaluation_id: string; state: string }>(
    "SELECT evaluation_id, state FROM ev_evaluations WHERE candidate_id = ? AND intent = 'RENEW_ACTIVE' ORDER BY created_at_ms DESC LIMIT 1",
    mixed.candidateId,
  );
  expect(renewal).toMatchObject({ state: 'QUEUED' });
  if (renewal === undefined) throw new Error('combined CG renewal missing');
  for (let pass = 0; pass < 150; pass += 1) {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await waitForImmediate();
    const state = core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id)?.state;
    if (state === 'AWAITING_JUDGMENT') break;
    const wait = core.stack.db.get<{ next_due_at_ms: number }>('SELECT next_due_at_ms FROM ev_work WHERE evaluation_id = ?', renewal.evaluation_id);
    if (wait !== undefined && wait.next_due_at_ms > Date.now()) vi.setSystemTime(wait.next_due_at_ms);
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id)).toEqual({ state: 'AWAITING_JUDGMENT' });
  const units = core.stack.db.all<{ unit_id: string; refs_json: string; candidate_result_json: string | null }>(
    'SELECT unit_id, refs_json, candidate_result_json FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    renewal.evaluation_id,
  );
  expect(units).toHaveLength(13);
  expect(units.every((unit) => JSON.parse(unit.refs_json).consumer === 'CG_GUIDANCE' && unit.candidate_result_json !== null)).toBe(true);
  expect(units.some((unit) => JSON.parse(unit.refs_json).retryFact.kind === 'FAILED')).toBe(true);
  for (const [index, unit] of units.entries()) {
    const state = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      renewal.evaluation_id,
    );
    if (state === undefined) throw new Error('combined CG judgment state missing');
    expect(
      core.stack.evolution.recordAcceptabilityJudgment({
        userId,
        commandId: randomUUID(),
        expectedEvaluationRevision: state.revision,
        expectedJudgmentRevision: 0,
        judgment: {
          kind: 'AcceptabilityJudgmentV1',
          judgmentId: randomUUID(),
          evaluationId: renewal.evaluation_id,
          unitId: unit.unit_id,
          validityGeneration: state.validity_generation,
          choice: 'ACCEPTABLE',
          note: '',
          reportedBy: 'USER',
        },
      }).evaluationState,
    ).toBe(index === units.length - 1 ? 'PASS' : 'AWAITING_JUDGMENT');
  }
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id);
  if (revision === undefined) throw new Error('combined CG approval state missing');
  const renewed = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal.evaluation_id,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision.revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(renewed.candidateId).toBe(mixed.candidateId);
  return renewal.evaluation_id;
}

it('runs an authorized guidance proposal and both CG preview arms through real Core and SQLite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-guidance-integration-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const proposalInputs: Array<readonly { signalId: string; correctionText: string }[]> = [];
  const interpretationGuidance: string[] = [];
  let previewFailuresRemaining = 0;
  let productionFailuresEnabled = false;
  const transport: ModelTransport = async (_url, init) => {
    const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
    const input = JSON.parse(body.messages[1]!.content) as
      | Array<{ signalId: string; correctionText: string }>
      | { spans: Array<{ spanId: string; sourceRevisionId: string; text: string }>; guidanceText?: string; explicitCommand?: { operation: string } };
    let content: unknown;
    if (Array.isArray(input)) {
      proposalInputs.push(input);
      content = {
        guidanceText: 'Prefer the latest explicit user correction when interpreting a statement.',
        signalIds: input.slice(0, 3).map((unit) => unit.signalId),
        issueFamily: 'EXPLICIT_CORRECTION',
        prediction: 'Fewer interpretation corrections',
        risk: 'May miss an implicit qualification',
        rationale: 'Recurring explicit correction',
      };
    } else {
      interpretationGuidance.push(input.guidanceText ?? '');
      if (productionFailuresEnabled && input.explicitCommand?.operation === 'REMEMBER' && input.spans[0]?.text.includes('persistent transport failure')) {
        return new Response('', { status: 503 });
      }
      if (previewFailuresRemaining > 0) {
        previewFailuresRemaining -= 1;
        return new Response('temporary provider failure', { status: 503 });
      }
      const span = input.spans[0];
      if (span === undefined) throw new Error('synthetic interpretation span missing');
      content = {
        interpretations: [
          {
            statement: input.guidanceText ? `${span.text} Apply the explicit correction.` : span.text,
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
    }
    return new Response(
      JSON.stringify({
        model: body.model,
        system_fingerprint: 'guidance-integration-fixture',
        choices: [{ message: { content: JSON.stringify(content) } }],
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
  const runs = Array.from(
    { length: 3 },
    (_, group) =>
      core.stack.agentRuntime.ensureNativeRun({
        turnId: `guidance-seed-turn-${group}`,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'guidance-installation',
        agentSessionGeneration: 1,
        nativeSessionId: `guidance-seed-session-${group}`,
        nativeTurnId: `guidance-seed-turn-${group}`,
      }).record,
  );
  const profile = await core.stack.modelProfiles.saveModelProfile({
    role: 'LLM',
    endpointUrl: 'https://models.example.test/v1/chat/completions',
    modelId: 'guidance-fixture-model',
    credential: { action: 'clear' },
    limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
  });
  await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
  const active = await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
  for (const modelPurpose of ['COGNITION_INTERPRETATION', 'EVOLUTION_PROPOSAL', 'EVOLUTION_EVALUATION'] as const) {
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
  const cognitionIds: string[] = [];
  const drainMaintenance = async () => {
    await vi.waitUntil(
      async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
      },
      { timeout: 2_000, interval: 1 },
    );
  };
  const labels = Array.from({ length: 12 }, (_, index) => `family-${Math.floor(index / 4)}-case-${index % 4}`);
  for (const [index, label] of labels.entries()) {
    const source = core.stack.runFeedback.record({
      userId,
      runId: runs[Math.floor(index / 4)]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `Use the ${label} rule for this independent task family.`,
    });
    await drainMaintenance();
    const saved = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember the ${label} rule.`,
      callerIdempotencyKey: `guidance-seed-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
    });
    expect(saved, JSON.stringify(saved)).toMatchObject({ finalResult: 'SAVED' });
    await drainMaintenance();
    const cognition = core.stack.db.get<{ cognition_id: string }>(
      'SELECT cognition_id FROM cg_cognitions ORDER BY created_at_ms DESC, cognition_id DESC LIMIT 1',
    );
    if (cognition === undefined) throw new Error('real Cognition was not created');
    cognitionIds.push(cognition.cognition_id);
  }
  expect(new Set(cognitionIds).size).toBe(12);
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 20 });
  const correctionTexts: string[] = [];
  for (const [index, cognitionId] of cognitionIds.entries()) {
    const commandText = `Apply the independent correction for case ${index}.`;
    correctionTexts.push(commandText);
    expect(
      await core.stack.commandRouter.submitBrowserCommand({
        kind: 'CORRECT',
        commandText,
        callerIdempotencyKey: `guidance-correction-${index}`,
        targetHint: { kind: 'COGNITION_ID', cognitionId },
        useForEvolution: true,
      }),
    ).toMatchObject({ finalResult: 'SAVED', detailCode: 'COGNITION_CORRECTED' });
    await drainMaintenance();
  }
  expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED', inserted: 12 });
  const evaluation = core.stack.db.get<{ evaluation_id: string }>("SELECT evaluation_id FROM ev_evaluations WHERE target = 'COGNITION_GUIDANCE_V1'");
  if (evaluation === undefined) throw new Error('guidance evaluation missing');
  const operationCount = core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_operations')!.count;
  expect(await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] })).toBeGreaterThan(0);
  expect(proposalInputs).toHaveLength(1);
  expect(proposalInputs[0]).toHaveLength(8);
  expect(proposalInputs[0]!.every((unit) => correctionTexts.slice(0, 8).includes(unit.correctionText))).toBe(true);
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)).toEqual({ state: 'QUEUED' });
  previewFailuresRemaining = 8;
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  const workId = `evaluation:${evaluation.evaluation_id}`;
  const retryWork = () =>
    core.stack.db.get<{ cg_round_no: number; next_due_at_ms: number; next_step: string }>(
      'SELECT cg_round_no, next_due_at_ms, next_step FROM ev_work WHERE work_id = ?',
      workId,
    );
  expect(retryWork()).toMatchObject({ cg_round_no: 2, next_step: 'CG_BASELINE' });
  expect(core.stack.db.all('SELECT round_no, COUNT(*) AS attempts FROM ev_model_attempts WHERE work_id = ? GROUP BY round_no', workId)).toEqual([
    { round_no: 1, attempts: 3 },
  ]);
  expect(core.stack.db.get('SELECT baseline_result_json FROM ev_evaluation_units WHERE evaluation_id = ? AND ordinal = 0', evaluation.evaluation_id)).toEqual({
    baseline_result_json: null,
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(retryWork()!.next_due_at_ms);
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  expect(retryWork()).toMatchObject({ cg_round_no: 3, next_step: 'CG_BASELINE' });
  vi.setSystemTime(retryWork()!.next_due_at_ms);
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  expect(retryWork()).toMatchObject({ cg_round_no: 1, next_step: 'CG_CANDIDATE' });
  expect(previewFailuresRemaining).toBe(0);
  expect(
    core.stack.db.all('SELECT round_no, COUNT(*) AS attempts FROM ev_model_attempts WHERE work_id = ? GROUP BY round_no ORDER BY round_no', workId),
  ).toEqual([
    { round_no: 1, attempts: 3 },
    { round_no: 2, attempts: 3 },
    { round_no: 3, attempts: 3 },
  ]);
  const recovered = core.stack.db.get<{ baseline_result_json: string }>(
    'SELECT baseline_result_json FROM ev_evaluation_units WHERE evaluation_id = ? AND ordinal = 0',
    evaluation.evaluation_id,
  );
  expect(JSON.parse(recovered!.baseline_result_json)).toMatchObject({ successfulRound: 3, roundHttpAttempts: 3 });
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_operations')).toEqual({ count: operationCount });
  expect(
    core.stack.db.get(
      'SELECT baseline_result_json, candidate_result_json FROM ev_evaluation_units WHERE evaluation_id = ? AND ordinal = 0',
      evaluation.evaluation_id,
    ),
  ).toMatchObject({
    baseline_result_json: expect.any(String),
    candidate_result_json: expect.any(String),
  });
  expect(interpretationGuidance).toContain('Prefer the latest explicit user correction when interpreting a statement.');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE work_id = ?', `evaluation:${evaluation.evaluation_id}`)).toEqual({
    count: 10,
  });
  for (let pass = 0; pass < 150; pass += 1) {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await waitForImmediate();
    if (
      core.stack.db.get<{ wait_reason: string | null }>(
        'SELECT wait_reason FROM ev_work WHERE evaluation_id = ? AND kind = ?',
        evaluation.evaluation_id,
        'EVALUATION',
      )?.wait_reason === 'WAIT_NEXT_DAY'
    )
      break;
  }
  const workState = core.stack.db.get(
    'SELECT state, next_step, wait_reason FROM ev_work WHERE evaluation_id = ? AND kind = ?',
    evaluation.evaluation_id,
    'EVALUATION',
  );
  expect(
    workState,
    JSON.stringify({
      workState,
      evaluation: core.stack.db.get('SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id),
      budget: core.stack.db.get('SELECT budget_day, budget_attempts FROM ev_programme'),
      attempts: core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE work_id = ?', `evaluation:${evaluation.evaluation_id}`),
    }),
  ).toMatchObject({ wait_reason: 'WAIT_NEXT_DAY' });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE work_id = ?', `evaluation:${evaluation.evaluation_id}`)).toEqual({
    count: 17,
  });
  const nextDay = Date.now() + 86_400_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(nextDay);
  for (let pass = 0; pass < 150; pass += 1) {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await waitForImmediate();
    if (
      core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)?.state === 'AWAITING_JUDGMENT'
    )
      break;
  }
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)).toEqual({ state: 'AWAITING_JUDGMENT' });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE work_id = ?', `evaluation:${evaluation.evaluation_id}`)).toEqual({
    count: 32,
  });
  expect(
    core.stack.db.get(
      'SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND baseline_result_json IS NOT NULL AND candidate_result_json IS NOT NULL',
      evaluation.evaluation_id,
    ),
  ).toEqual({ count: 12 });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_operations')).toEqual({ count: operationCount });
  const judgedUnits = core.stack.db.all<{
    unit_id: string;
    blind_left_arm: 'BASELINE' | 'CANDIDATE';
    baseline_result_json: string;
    candidate_result_json: string;
  }>(
    'SELECT unit_id, blind_left_arm, baseline_result_json, candidate_result_json FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    evaluation.evaluation_id,
  );
  expect(judgedUnits).toHaveLength(12);
  for (const [index, unit] of judgedUnits.entries()) {
    expect(unit.baseline_result_json).not.toBe(unit.candidate_result_json);
    const evaluationState = core.stack.db.get<{ revision: number; validity_generation: number }>(
      'SELECT revision, validity_generation FROM ev_evaluations WHERE evaluation_id = ?',
      evaluation.evaluation_id,
    );
    if (evaluationState === undefined) throw new Error('evaluation state missing during blind judgment');
    const candidateWin = index < 2 || index === 8 || index === 9;
    const judgment = core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: evaluationState.revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: evaluation.evaluation_id,
        unitId: unit.unit_id,
        validityGeneration: evaluationState.validity_generation,
        choice: candidateWin ? (unit.blind_left_arm === 'CANDIDATE' ? 'A' : 'B') : 'TIE',
        note: '',
        reportedBy: 'USER',
      },
    });
    expect(judgment.evaluationState).toBe(index === 11 ? 'PASS' : 'AWAITING_JUDGMENT');
  }
  expect(
    core.stack.db.get<{ state: string; result_json: string }>(
      'SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?',
      evaluation.evaluation_id,
    ),
  ).toMatchObject({
    state: 'PASS',
    result_json: expect.stringContaining('COGNITION_GUIDANCE_IMPROVED'),
  });
  await verifyGuidanceShadow(core, userId, runs[2]!.runId, evaluation.evaluation_id, interpretationGuidance, drainMaintenance);
  const passed = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id);
  const programme = core.stack.evolution.summary();
  if (passed === undefined || programme.programmeId === null) throw new Error('guidance activation identity missing');
  const activatedPolicy = core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: evaluation.evaluation_id,
    expectedProgrammeRevision: programme.revision,
    expectedEvaluationRevision: passed.revision,
    expectedPolicyRevision: 0,
  });
  expect(core.stack.evolution.activeContextPolicy(Date.now())?.candidateId).toBe(activatedPolicy.candidateId);
  const combinedRenewalId = await verifyGuidanceRetryBundleRenewal(
    core,
    userId,
    runs.map((run) => run.runId),
    drainMaintenance,
    (enabled) => {
      productionFailuresEnabled = enabled;
    },
  );
  for (let index = 0; index < 3; index += 1) {
    const liveSource = core.stack.runFeedback.record({
      userId,
      runId: runs[index]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `Keep task instruction ${index} visible.`,
    });
    await drainMaintenance();
    const guided = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: `Remember task instruction ${index}.`,
      callerIdempotencyKey: `guidance-live-use-${index}`,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [liveSource.evidenceSpanId] },
    });
    expect(guided, JSON.stringify(guided)).toMatchObject({ finalResult: 'SAVED' });
    expect(interpretationGuidance.at(-1)).toContain('Prefer the latest explicit user correction');
    const guidedIdentity = core.stack.db.get<{ cognitionId: string }>(
      'SELECT final_cognition_id AS cognitionId FROM cg_explicit_commands WHERE caller_idempotency_key = ?',
      `guidance-live-use-${index}`,
    );
    if (guidedIdentity?.cognitionId === undefined) throw new Error('guided Cognition missing');
    expect(
      core.stack.db.get<{ policyEvaluationId: string }>(
        `SELECT operation.policy_evaluation_id AS policyEvaluationId FROM cg_operations AS operation
         JOIN cg_explicit_commands AS command ON command.operation_id = operation.operation_id
         WHERE command.caller_idempotency_key = ?`,
        `guidance-live-use-${index}`,
      )?.policyEvaluationId,
    ).toBe(combinedRenewalId);
    expect(
      await core.stack.commandRouter.submitBrowserCommand({
        kind: 'CORRECT',
        commandText: `Correct guided task instruction ${index}.`,
        callerIdempotencyKey: `guidance-live-correction-${index}`,
        targetHint: { kind: 'COGNITION_ID', cognitionId: guidedIdentity.cognitionId },
        useForEvolution: true,
      }),
    ).toMatchObject({ finalResult: 'SAVED', detailCode: 'COGNITION_CORRECTED' });
    await drainMaintenance();
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED' });
    expect(
      core.stack.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_observation_units AS unit
         JOIN ev_observations AS observation ON observation.observation_id = unit.observation_id
         WHERE observation.evaluation_id = ?`,
        combinedRenewalId,
      )?.count,
    ).toBe(index + 1);
  }
  expect(core.stack.evolution.overview().policy).toMatchObject({
    state: 'ACTIVE',
    activeCandidateId: activatedPolicy.candidateId,
    reasonCode: 'NEGATIVE_FEEDBACK_THRESHOLD',
  });
  const trainingSource = core.stack.db.get<{ source_id: string }>(
    `SELECT json_extract(refs_json, '$.sourceId') AS source_id FROM ev_evaluation_units
     WHERE evaluation_id = ? AND split = 'TRAINING' ORDER BY ordinal LIMIT 1`,
    evaluation.evaluation_id,
  );
  if (trainingSource === undefined) throw new Error('training correction Source missing');
  const target = core.stack.sourceEvidence.findSourceDeletionTarget(trainingSource.source_id);
  if (target === null) throw new Error('training correction Source deletion target missing');
  const deletion = core.stack.sourceDeletionCommands.request({ sourceId: trainingSource.source_id, expectedSourceGeneration: target.sourceGeneration });
  let deletionView = core.stack.dataLifecycle.sourceDeletionOperationView(deletion.operationId);
  for (let pass = 0; pass < 100 && deletionView?.status !== 'completed'; pass += 1) {
    deletionView = core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
  }
  expect(deletionView?.status).toBe('completed');
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'SUSPENDED' });
  expect(core.stack.evolution.snapshotContextPolicyForRun(Date.now())).toBeNull();
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)).toEqual({ state: 'INVALIDATED' });
  expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', combinedRenewalId)).toEqual({ state: 'INVALIDATED' });
  expect(
    core.stack.db.get<{ bundle_json: string }>('SELECT bundle_json FROM ev_candidates WHERE training_evaluation_id = ?', evaluation.evaluation_id)?.bundle_json,
  ).not.toContain('Prefer the latest explicit user correction');
  // Includes fresh Core startup, both preview arms, shadow and renewal;
  // each bounded operation above retains its own deadline.
}, 20_000);
