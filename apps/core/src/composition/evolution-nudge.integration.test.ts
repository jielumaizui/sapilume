import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import { EvolutionInputUnavailable } from '../modules/evolution/evolution-comparison.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../modules/evolution/behavior-policy.js';
import type { NudgeFeedbackV1 } from '../modules/source-evidence/nudge-feedback.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { startCore } from './root.js';

const roots: string[] = [];
const cores: Array<Awaited<ReturnType<typeof startCore>>> = [];
const DAY = 86_400_000;

afterEach(async () => {
  vi.restoreAllMocks();
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-nudge-integration-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const core = await startCore({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  const userId = core.stack.userControl.getState().userId;
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
  const programmeId = core.stack.evolution.summary().programmeId!;
  const base = Date.now();
  let now = base;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const at = (days: number) => {
    now = base + days * DAY;
  };
  const seedSuggestion = () => {
    const candidateId = randomUUID();
    const evaluationId = randomUUID();
    const bundle = { ...BASELINE_BEHAVIOR_BUNDLE, context: { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: 75 as const } };
    core.stack.db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json,
        payload_digest, training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version,
        created_at_ms, proposal_expires_at_ms)
       VALUES (?, ?, NULL, 'CONTEXT_SELECTION_V1', ?, ?, ?, '{"kind":"NOT_ESTIMATED"}', 'TEST_SUGGESTION', '{}', 'TEST', ?, ?)`,
      candidateId,
      programmeId,
      JSON.stringify(bundle),
      behaviorPolicyDigest(bundle),
      evaluationId,
      now,
      now + 30 * DAY,
    );
    core.stack.db.run(
      `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
        state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
        execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', ?, NULL,
        'PASS', '{}', 'TEST', ?, ?, '{}', '{}', '{}', ?, ?)`,
      evaluationId,
      programmeId,
      candidateId,
      now + 30 * DAY,
      core.stack.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')!.restore_epoch,
      now,
      now,
    );
    return candidateId;
  };
  const present = (rating: NudgeFeedbackV1['rating']) => {
    const offer = core.stack.evolution.eligibleNudge(Date.now());
    expect(offer).not.toBeNull();
    const ackCommand = { commandId: randomUUID(), candidateId: offer!.candidateId, promptRevision: offer!.promptRevision };
    const ack = core.stack.evolution.acknowledgeNudge(ackCommand);
    expect(core.stack.evolution.acknowledgeNudge(ackCommand)).toEqual(ack);
    const feedback: NudgeFeedbackV1 = {
      kind: 'NudgeFeedbackV1',
      feedbackId: randomUUID(),
      presentationId: ack.presentationId,
      rating,
      note: '',
      reportedBy: 'USER',
    };
    const saved = core.stack.evolution.recordNudgeFeedback({ commandId: randomUUID(), expectedFeedbackRevision: 0, feedback });
    const source = core.stack.sourceEvidence.runFeedback.findNudgeFeedback(userId, feedback.feedbackId)!;
    expect(
      core.stack.dataLifecycle.checkEligibility({
        useKind: 'EVOLUTION_ANALYSIS',
        userId,
        scope: exactDataUseScope({ operation: programmeId, source: source.record.sourceId }),
      }).eligible,
    ).toBe(true);
    return { ack, feedback, sourceRevisionId: saved.sourceRevisionId };
  };
  return { core, programmeId, userId, dataDir, uiDir, at, seedSuggestion, present };
}

function activateQuiet({ core, at, seedSuggestion, present }: Awaited<ReturnType<typeof fixture>>) {
  for (const [index, rating] of (['TOO_FREQUENT', 'TOO_FREQUENT', 'QUIET_BETTER'] as const).entries()) {
    at(index * 7);
    seedSuggestion();
    present(rating);
  }
  const before = core.stack.evolution.overview();
  const result = core.stack.evolution.createNudgeEvaluation({
    commandId: randomUUID(),
    expectedCommandGeneration: before.commandGeneration,
    expectedBaselineRevision: before.policy!.revision,
  });
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId)).toEqual({ state: 'PASS' });
  expect(
    core.stack.db.get<{ target: string; result_json: string }>('SELECT target, result_json FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId),
  ).toMatchObject({ target: 'IMPROVEMENT_NUDGE_V1', result_json: expect.stringContaining('lowSample') });
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId)!.revision;
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: result.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision,
    expectedPolicyRevision: before.policy!.revision,
  });
  expect(core.stack.evolution.overview().policy?.state).toBe('ACTIVE');
  return result;
}

it('learns from three actual dates, applies QUIET after approval, and rolls back a late missed-needed report', async () => {
  const setup = await fixture();
  const { core, programmeId, at, seedSuggestion, present } = setup;
  const result = activateQuiet(setup);
  expect(core.stack.evolution.evaluationDetail(result.evaluationId, -1, 5)?.units.map((unit) => unit.nudgeRating)).toEqual([
    'TOO_FREQUENT',
    'TOO_FREQUENT',
    'QUIET_BETTER',
  ]);
  at(28);
  seedSuggestion();
  expect(core.stack.evolution.eligibleNudge(Date.now())?.mode).toBe('QUIET');
  const first = present('QUIET_BETTER');
  at(42);
  seedSuggestion();
  present('QUIET_BETTER');
  at(45);
  core.stack.evolution.scanFeedback(Date.now(), false);
  expect(core.stack.db.get<{ nudge_state: string }>('SELECT nudge_state FROM ev_observations WHERE evaluation_id = ?', result.evaluationId)).toEqual({
    nudge_state: 'HELPFUL',
  });
  core.stack.evolution.recordNudgeFeedback({
    commandId: randomUUID(),
    expectedFeedbackRevision: 1,
    feedback: { ...first.feedback, rating: 'MISSED_NEEDED_PROMPT' },
  });
  expect(core.stack.evolution.overview().policy).toMatchObject({ state: 'BASELINE' });
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId)).toEqual({
    state: 'INVALIDATED',
  });
  expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations WHERE programme_id = ?', programmeId)).toEqual({
    count: 5,
  });
});

it('invalidates the approved policy when a frozen training feedback revision changes', async () => {
  const setup = await fixture();
  const { core, at, seedSuggestion, present } = setup;
  let training: ReturnType<typeof present> | null = null;
  for (const [index, rating] of (['TOO_FREQUENT', 'TOO_FREQUENT', 'QUIET_BETTER'] as const).entries()) {
    at(index * 7);
    seedSuggestion();
    const recorded = present(rating);
    if (index === 0) training = recorded;
  }
  const before = core.stack.evolution.overview();
  const result = core.stack.evolution.createNudgeEvaluation({
    commandId: randomUUID(),
    expectedCommandGeneration: before.commandGeneration,
    expectedBaselineRevision: before.policy!.revision,
  });
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId)!.revision;
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: result.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision,
    expectedPolicyRevision: before.policy!.revision,
  });
  core.stack.evolution.recordNudgeFeedback({
    commandId: randomUUID(),
    expectedFeedbackRevision: 1,
    feedback: { ...training!.feedback, rating: 'USEFUL' },
  });
  expect(core.stack.evolution.overview().policy?.state).toBe('SUSPENDED');
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId)).toEqual({
    state: 'INVALIDATED',
  });
});

it('renews QUIET with three fresh presentations and learns a second generation toward NORMAL', async () => {
  const setup = await fixture();
  const { core, at, seedSuggestion, present } = setup;
  const first = activateQuiet(setup);
  for (const day of [28, 42, 56]) {
    at(day);
    seedSuggestion();
    expect(core.stack.evolution.eligibleNudge(Date.now())?.mode).toBe('QUIET');
    present('QUIET_BETTER');
  }
  expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('SCANNED');
  const renewal = core.stack.db.get<{ evaluation_id: string; state: string; candidate_id: string }>(
    "SELECT evaluation_id, state, candidate_id FROM ev_evaluations WHERE intent = 'RENEW_ACTIVE' ORDER BY created_at_ms DESC LIMIT 1",
  );
  expect(renewal).toMatchObject({ state: 'PASS' });
  expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', renewal!.evaluation_id)).toEqual({
    count: 3,
  });
  const revision = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', renewal!.evaluation_id)!.revision;
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal!.evaluation_id,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
  expect(core.stack.evolution.overview().policy?.activeCandidateId).toBe(renewal!.candidate_id);
  for (const day of [70, 84, 98]) {
    at(day);
    seedSuggestion();
    present('NORMAL_BETTER');
  }
  const before = core.stack.evolution.overview();
  const second = core.stack.evolution.createNudgeEvaluation({
    commandId: randomUUID(),
    expectedCommandGeneration: before.commandGeneration,
    expectedBaselineRevision: before.policy!.revision,
  });
  expect(second.evaluationId).not.toBe(first.evaluationId);
  const next = core.stack.db.get<{ bundle_json: string }>(
    `SELECT candidate.bundle_json FROM ev_candidates AS candidate
       JOIN ev_evaluations AS evaluation ON evaluation.candidate_id = candidate.candidate_id
       WHERE evaluation.evaluation_id = ?`,
    second.evaluationId,
  );
  expect(JSON.parse(next!.bundle_json).nudge.mode).toBe('NORMAL');
  const firstFacts = core.stack.db.all<{ unit_id: string }>('SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ?', first.evaluationId);
  const secondFacts = core.stack.db.all<{ unit_id: string }>('SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ?', second.evaluationId);
  expect(secondFacts).toHaveLength(3);
  expect(secondFacts.some((unit) => firstFacts.some((earlier) => earlier.unit_id === unit.unit_id))).toBe(false);
});

it('lets an expired QUIET policy qualify again only after a fresh baseline training and validation cut', async () => {
  const setup = await fixture();
  const { core, at, seedSuggestion, present } = setup;
  activateQuiet(setup);
  at(64);
  core.stack.evolution.scanFeedback(Date.now(), false);
  expect(core.stack.evolution.overview().policy?.state).toBe('SUSPENDED');
  const stale = core.stack.evolution.overview();
  expect(() =>
    core.stack.evolution.requalifySuspendedContext({
      commandId: randomUUID(),
      expectedProgrammeRevision: core.stack.evolution.summary().revision,
      expectedPolicyRevision: stale.policy!.revision,
    }),
  ).toThrow();
  for (const [index, rating] of (['TOO_FREQUENT', 'TOO_FREQUENT', 'QUIET_BETTER'] as const).entries()) {
    at(64 + index * 7);
    seedSuggestion();
    expect(core.stack.evolution.eligibleNudge(Date.now())?.mode).toBe('NORMAL');
    present(rating);
  }
  const policy = core.stack.evolution.overview().policy!;
  const result = core.stack.evolution.requalifySuspendedContext({
    commandId: randomUUID(),
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedPolicyRevision: policy.revision,
  });
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId)).toEqual({ state: 'PASS' });
  expect(
    core.stack.db
      .all<{ split: string }>('SELECT split FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal', result.evaluationId)
      .map((row) => row.split),
  ).toEqual(['TRAINING', 'TRAINING', 'VERIFICATION']);
  const evaluation = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_evaluations WHERE evaluation_id = ?', result.evaluationId)!;
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: result.evaluationId,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: evaluation.revision,
    expectedPolicyRevision: policy.revision,
  });
  expect(core.stack.evolution.overview().policy?.state).toBe('ACTIVE');
  at(92);
  seedSuggestion();
  expect(core.stack.evolution.eligibleNudge(Date.now())?.mode).toBe('QUIET');
});

it('rolls back the current renewed policy when an earlier QUIET presentation gets a late missed-needed report', async () => {
  const setup = await fixture();
  const { core, at, seedSuggestion, present } = setup;
  activateQuiet(setup);
  let earlier: ReturnType<typeof present> | null = null;
  for (const day of [28, 42, 56]) {
    at(day);
    seedSuggestion();
    const recorded = present('QUIET_BETTER');
    if (day === 28) earlier = recorded;
  }
  core.stack.evolution.scanFeedback(Date.now());
  const renewal = core.stack.db.get<{ evaluation_id: string; revision: number }>(
    "SELECT evaluation_id, revision FROM ev_evaluations WHERE intent = 'RENEW_ACTIVE' ORDER BY created_at_ms DESC LIMIT 1",
  )!;
  core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: renewal.evaluation_id,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: renewal.revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
  core.stack.evolution.recordNudgeFeedback({
    commandId: randomUUID(),
    expectedFeedbackRevision: 1,
    feedback: { ...earlier!.feedback, rating: 'MISSED_NEEDED_PROMPT' },
  });
  expect(core.stack.evolution.overview().policy?.state).toBe('BASELINE');
  expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', renewal.evaluation_id)).toEqual({
    state: 'INVALIDATED',
  });
});

it('enforces the user prompt ceiling without changing the policy or collecting a silent presentation', async () => {
  const { core, seedSuggestion } = await fixture();
  seedSuggestion();
  const before = core.stack.evolution.overview();
  expect(core.stack.evolution.eligibleNudge(Date.now())?.mode).toBe('NORMAL');
  const quietRevision = core.stack.evolution.configureNudgeLimit({ limit: 'QUIET', expectedRevision: before.nudgeLimitRevision });
  expect(core.stack.evolution.eligibleNudge(Date.now())?.mode).toBe('QUIET');
  core.stack.evolution.configureNudgeLimit({ limit: 'OFF', expectedRevision: quietRevision });
  expect(core.stack.evolution.eligibleNudge(Date.now())).toBeNull();
  expect(core.stack.evolution.overview().policy).toEqual(before.policy);
  expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations')).toEqual({ count: 0 });
});

it('keeps one presentation after a Core restart and a repeated acknowledgement', async () => {
  const { core, dataDir, uiDir, seedSuggestion } = await fixture();
  seedSuggestion();
  const offer = core.stack.evolution.eligibleNudge(Date.now())!;
  const command = { commandId: randomUUID(), candidateId: offer.candidateId, promptRevision: offer.promptRevision };
  const first = core.stack.evolution.acknowledgeNudge(command);
  expect(first.presentationId).toBeTruthy();
  await cores.pop()!.close();
  const reopened = await startCore({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(reopened);
  expect(reopened.stack.evolution.acknowledgeNudge(command)).toEqual(first);
  expect(reopened.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations')).toEqual({ count: 1 });
  expect(reopened.stack.evolution.eligibleNudge(Date.now())).toBeNull();
});

it('checks the existing three-fact cut before reading active dependencies without reusing prior training', async () => {
  const setup = await fixture();
  const { core, at, seedSuggestion, present } = setup;
  const first = activateQuiet(setup);
  const dependencies = vi.spyOn(SqliteEvolutionRepository.prototype, 'evaluationDependencies');
  const attempt = () => {
    const programme = core.stack.evolution.summary();
    const policy = core.stack.db.get<{ revision: number }>('SELECT revision FROM ev_policy_state WHERE programme_id = ?', programme.programmeId)!;
    return core.stack.evolution.createNudgeEvaluation({
      commandId: randomUUID(),
      expectedCommandGeneration: programme.commandGeneration,
      expectedBaselineRevision: policy.revision,
    });
  };
  dependencies.mockClear();
  expect(attempt).toThrow(EvolutionInputUnavailable);
  expect(dependencies).toHaveBeenCalledWith(first.evaluationId);
  at(45);
  dependencies.mockClear();
  expect(attempt).toThrow(EvolutionInputUnavailable);
  expect(dependencies).not.toHaveBeenCalled();
  for (const day of [45, 59]) {
    at(day);
    seedSuggestion();
    present('NORMAL_BETTER');
    dependencies.mockClear();
    expect(attempt).toThrow(EvolutionInputUnavailable);
    expect(dependencies).not.toHaveBeenCalled();
  }
});
