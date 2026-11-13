import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decisionSupportEnvelopeApprovalText } from '../../application/decision-support-envelope-command.js';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { JudgmentSignals } from '../../modules/cognition/judgment-signals.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { ExternalEvidenceRequestResponseSchema } from '../loopback-http/contracts/judgment.js';
import { SqliteCognitionExternalEvidencePlanStore } from './cognition-external-evidence-plan-store.js';
import { SqliteJudgmentEvidenceSummaryStore } from './cognition-judgment-evidence-summary-store.js';
import { SqliteCognitionJudgmentSignalStore } from './cognition-judgment-signal-store.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { SqliteEvolutionRepository } from './evolution-repository.js';

// Resolve the compiled module during collection, matching the HTTP fixture.
const start = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-judgment-feedback-integration-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await start({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('Codex test registration missing');
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'feedback-turn',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'feedback-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'feedback-session',
    nativeTurnId: 'feedback-native-turn',
  }).record;
  return { core, run, connection, platform, dataDir };
}

async function waitForCognitionIndex(core: RunningCore): Promise<void> {
  await vi.waitFor(async () => {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(core.stack.cognitionLexicalIndex.projectionStatus().readiness).toBe('CURRENT');
  });
}

describe('P5 exact judgment feedback through the Run transaction', () => {
  const normativeText = 'I check maintenance history and exit cost when choosing a production dependency.';

  async function enabledStandard(publicGap = false) {
    const fixtureResult = await fixture();
    const { core } = fixtureResult;
    core.stack.userControl.acknowledgeBookmark();
    core.stack.userControl.completeOnboarding('en');
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      decisionSupportEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      expectedDecisionSupportRevision: 0,
    });
    const standard = core.stack.judgmentStandards.create({
      commandId: randomUUID(),
      normativeText,
      payload: {
        trigger: {
          decisionDomain: 'production dependency',
          situationSummary: 'Choose a production dependency',
          requiredCues: ['maintenance history', 'exit cost'],
          excludedCues: [],
        },
        judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' }],
        evidenceRequirements: [
          {
            role: 'CHALLENGE',
            description: 'Look for an independent counterexample',
            acceptableSourceKindIds: publicGap ? ['WEB'] : ['FILE'],
            minIndependentGroups: 1,
            requiresObjectiveObservation: publicGap,
          },
        ],
        applicability: {
          summary: 'production dependency',
          activities: ['choosing'],
          objects: ['dependency'],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        recommendedObservation: null,
      },
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    }).standard;
    return { ...fixtureResult, standard };
  }

  it('advances only after independent delivered feedback and rolls back on explicit harm', async () => {
    let nowMs = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const { core, connection, standard } = await enabledStandard(true);
    const userId = core.stack.userControl.getState().userId;
    const secondText = 'I check license obligations and security patch cadence when choosing a cloud provider.';
    const second = core.stack.judgmentStandards.create({
      commandId: randomUUID(),
      normativeText: secondText,
      payload: {
        ...standard.payload,
        trigger: {
          decisionDomain: 'cloud provider',
          situationSummary: 'Choose a cloud provider',
          requiredCues: ['license obligations', 'security patch cadence'],
          excludedCues: [],
        },
        applicability: { ...standard.payload.applicability, summary: 'cloud provider', objects: ['provider'] },
      },
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    }).standard;
    const contextGrant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = core.stack.evolution.summary().programmeId!;
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    const scope = {
      maxCadence: 'NORMAL' as const,
      maxExpressionDepth: 'COMPACT' as const,
      allowAutoActivationWithinEnvelope: true,
      interventionBudgetRevisionRef: 1 as const,
    };
    core.stack.decisionSupportEnvelope.approve({
      commandId: randomUUID(),
      scope,
      approvalText: decisionSupportEnvelopeApprovalText(scope),
      expectedGeneration: 0,
      expectedP5Revision: 1,
      expectedDecisionSupportRevision: 1,
    });
    await waitForCognitionIndex(core);
    const deliver = async (target: typeof standard, taskText: string) => {
      const turnId = randomUUID();
      const sessionId = randomUUID();
      const connectorInstallationId = 'p5-07-delivery';
      const result = await core.stack.agentRuntime.requestContextForRun(
        {
          conversationCaptureGeneration: 0,
          turnId,
          nativeTurnId: turnId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId,
          agentSessionGeneration: 1,
          nativeSessionId: sessionId,
          userId,
          contextPermissionGeneration: contextGrant.generation,
          deletionGenerationObserved: 0,
          taskText,
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
      if ('transient' in result || result.delivery.outcome !== 'PREPARED') throw new Error(`P5-07 delivery failed: ${JSON.stringify(result)}`);
      const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', result.record.runId);
      if (pack === undefined) throw new Error('P5-07 Pack missing');
      const support = core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport;
      expect(support?.frame.standards.map((item) => item.revisionId)).toContain(target.revisionId);
      if (support?.block === null || support?.block === undefined) throw new Error('P5-07 block missing');
      let reportContextHandoffResult1: ReturnType<typeof core.stack.agentRuntime.reportContextHandoff> | undefined;
      expect(() => {
        reportContextHandoffResult1 = core.stack.agentRuntime.reportContextHandoff({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId,
          nativeSessionId: sessionId,
          nativeTurnId: turnId,
          runId: result.record.runId,
          exposureId: result.delivery.exposureId,
          reportId: randomUUID(),
          handoff: 'REPORTED',
          observedAtMs: nowMs,
        });
      }).not.toThrow();
      expect(reportContextHandoffResult1).toMatchObject({ handoff: 'REPORTED' });
      expect(core.stack.context.recordDecisionRender({ packId: pack.pack_id, blockId: support.block.blockId, rendererGeneration: 1 })).toBe('RECORDED');
      const feedback = (text: string) =>
        core.stack.runFeedback.record({ userId, runId: result.record.runId, exposureId: result.delivery.exposureId, commandId: randomUUID(), text });
      return { feedback, support };
    };
    const first = await deliver(standard, 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.');
    const firstFeedback = first.feedback('刚才展示的这条规则有用');
    expect(firstFeedback.judgmentAttribution?.kind).toBe('REPORTS_USEFUL');
    nowMs += 8 * 86_400_000;
    const secondDelivery = await deliver(second, 'Should I choose cloud provider Alpha or Beta? Check license obligations and security patch cadence.');
    expect(secondDelivery.feedback('刚才展示的这条规则有用').judgmentAttribution?.kind).toBe('REPORTS_USEFUL');
    nowMs += 8 * 86_400_000;
    const third = await deliver(standard, 'Should I choose production dependency Gamma or Delta? Check maintenance history and exit cost.');
    expect(third.feedback('刚才展示的这条规则有用').judgmentAttribution?.kind).toBe('REPORTS_USEFUL');
    expect(core.stack.evolution.scanFeedback(nowMs).state).toBe('SCANNED');
    const frozen = core.stack.db.get<{ evaluation_id: string; state: string }>(
      "SELECT evaluation_id, state FROM ev_evaluations WHERE target = 'DECISION_SUPPORT_DELIVERY_V1'",
    );
    expect(frozen?.state).toBe('INSUFFICIENT');
    expect(core.stack.db.get('SELECT active_candidate_id FROM ev_policy_state WHERE programme_id = ?', programmeId)).toEqual({ active_candidate_id: null });
    nowMs += 8 * 86_400_000;
    const holdout = await deliver(second, 'Should I choose cloud provider Gamma or Delta? Check license obligations and security patch cadence.');
    expect(holdout.feedback('刚才展示的这条规则有用').judgmentAttribution?.kind).toBe('REPORTS_USEFUL');
    expect(core.stack.evolution.scanFeedback(nowMs).state).toBe('SCANNED');
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', frozen!.evaluation_id)).toEqual({ state: 'PASS' });
    expect(core.stack.db.all('SELECT split, unit_id FROM ev_evaluation_units WHERE evaluation_id = ?', frozen!.evaluation_id)).toHaveLength(4);
    expect(core.stack.db.get('SELECT kind FROM uc_behavior_activation_authorizations WHERE evaluation_id = ?', frozen!.evaluation_id)).toEqual({
      kind: 'AUTOMATION_ENVELOPE_DERIVATION',
    });
    expect(core.stack.evolution.activeDecisionSupportDelivery(nowMs)).toMatchObject({
      cadence: 'QUIET',
      expressionDepth: 'COMPACT',
      evaluationId: frozen!.evaluation_id,
    });
    for (const [target, task] of [
      [standard, 'Should I choose production dependency Epsilon or Zeta? Check maintenance history and exit cost.'],
      [second, 'Should I choose cloud provider Epsilon or Zeta? Check license obligations and security patch cadence.'],
      [standard, 'Should I choose production dependency Eta or Theta? Check maintenance history and exit cost.'],
    ] as const) {
      nowMs += 8 * 86_400_000;
      const presentation = await deliver(target, task);
      expect(presentation.feedback('刚才展示的这条规则有用，希望下次更早提醒').judgmentAttribution?.kind).toBe('REQUESTS_EARLIER');
    }
    expect(core.stack.evolution.scanFeedback(nowMs).state).toBe('SCANNED');
    const upward = core.stack.db.get<{ evaluation_id: string; state: string }>(
      "SELECT evaluation_id, state FROM ev_evaluations WHERE target = 'DECISION_SUPPORT_DELIVERY_V1' ORDER BY created_at_ms DESC LIMIT 1",
    );
    expect(upward?.state).toBe('INSUFFICIENT');
    nowMs += 8 * 86_400_000;
    const later = await deliver(second, 'Should I choose cloud provider Eta or Theta? Check license obligations and security patch cadence.');
    expect(later.feedback('刚才展示的这条规则有用，希望下次更早提醒').judgmentAttribution?.kind).toBe('REQUESTS_EARLIER');
    expect(core.stack.evolution.scanFeedback(nowMs).state).toBe('SCANNED');
    expect(core.stack.evolution.activeDecisionSupportDelivery(nowMs)).toMatchObject({ cadence: 'NORMAL', evaluationId: upward!.evaluation_id });
    nowMs += 8 * 86_400_000;
    const applied = await deliver(standard, 'Should I choose production dependency Iota or Kappa? Check maintenance history and exit cost.');
    expect(applied.support.frame.deliveryPolicy).toMatchObject({ cadence: 'NORMAL', evaluationId: upward!.evaluation_id });
    const lowerScope = { ...scope, maxCadence: 'QUIET' as const };
    core.stack.decisionSupportEnvelope.approve({
      commandId: randomUUID(),
      scope: lowerScope,
      approvalText: decisionSupportEnvelopeApprovalText(lowerScope),
      expectedGeneration: 1,
      expectedP5Revision: 1,
      expectedDecisionSupportRevision: 1,
    });
    expect(core.stack.evolution.activeDecisionSupportDelivery(nowMs)).toMatchObject({ cadence: 'QUIET', evaluationId: upward!.evaluation_id });
    expect(applied.feedback('刚才展示的这条规则太频繁').judgmentAttribution?.kind).toBe('REPORTS_TOO_FREQUENT');
    expect(core.stack.db.get('SELECT state, active_evaluation_id FROM ev_policy_state WHERE programme_id = ?', programmeId)).toEqual({
      state: 'BASELINE',
      active_evaluation_id: null,
    });
    expect(core.stack.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', upward!.evaluation_id)).toEqual({ state: 'INVALIDATED' });
    const repository = new SqliteEvolutionRepository(core.stack.db, new EvolutionConfiguration(new SqliteConfigurationRepository(core.stack.db)));
    expect(repository.decisionSupportTraining(frozen!.evaluation_id)).toHaveLength(3);
    const trainingUnits = core.stack.db.all('SELECT * FROM ev_evaluation_units WHERE evaluation_id = ?', frozen!.evaluation_id);
    type AttributionInput = Parameters<SqliteEvolutionRepository['recordDecisionSupportAttribution']>[0];
    const attribution = core.stack.db.get<
      Omit<AttributionInput, 'eligibilitySnapshot'> & { eligibilityJson: string; feedbackAtMs: number; consumed: string | null }
    >(
      `SELECT pack_id AS packId, block_id AS blockId, run_id AS runId, exposure_id AS exposureId,
        standard_revision_id AS standardRevisionId, reference_id AS referenceId, signal_id AS signalId,
        policy_candidate_id AS policyCandidateId, policy_evaluation_id AS policyEvaluationId, policy_revision AS policyRevision,
        bundle_digest AS bundleDigest, target_digest AS targetDigest, eligibility_snapshot_json AS eligibilityJson,
        feedback_at_ms AS feedbackAtMs, consumed_for_upward_authorization_id AS consumed
       FROM ev_decision_support_attributions WHERE signal_id = ?`,
      firstFeedback.judgmentAttribution!.signalId,
    );
    if (attribution === undefined) throw new Error('first actual delivery attribution missing');
    expect(attribution.consumed).not.toBeNull();
    const successorReference = randomUUID();
    const successorSignal = randomUUID();
    // A synthetic successor version isolates the version-aware reader contract; the v1→v2 owner path is exercised above.
    core.stack.db.run(
      `INSERT INTO cg_user_reference_facts
      SELECT ?, user_evidence_span_id, target_revision_id, presentation_pack_id, explicitness, 'cg01-test-successor', ?
      FROM cg_user_reference_facts WHERE reference_id = ?`,
      successorReference,
      nowMs,
      attribution.referenceId,
    );
    core.stack.db.run(
      `INSERT INTO cg_judgment_signals
      SELECT ?, user_evidence_span_id, target_revision_id, ?, kind, 'cg01-test-successor', ?
      FROM cg_judgment_signals WHERE signal_id = ?`,
      successorSignal,
      successorReference,
      nowMs,
      attribution.signalId,
    );
    expect(
      repository.recordDecisionSupportAttribution({
        ...attribution,
        referenceId: successorReference,
        signalId: successorSignal,
        eligibilitySnapshot: JSON.parse(attribution.eligibilityJson),
      }),
    ).toBe(true);
    expect(core.stack.db.get('SELECT feedback_at_ms FROM ev_decision_support_attributions WHERE signal_id = ?', successorSignal)).toEqual({
      feedback_at_ms: attribution.feedbackAtMs,
    });
    expect(repository.decisionSupportFeedbackFacts(userId, attribution.feedbackAtMs + 1).some((fact) => fact.signalId === successorSignal)).toBe(false);
    expect(repository.decisionSupportTraining(frozen!.evaluation_id)).toBeNull();
    expect(core.stack.db.all('SELECT * FROM ev_evaluation_units WHERE evaluation_id = ?', frozen!.evaluation_id)).toEqual(trainingUnits);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps presentation eligibility exact, live and fail-closed without rebuilding a standard projection', async () => {
    const { core, run, standard } = await enabledStandard();
    const userId = core.stack.userControl.getState().userId;
    const standards = core.stack.judgmentStandards;
    const signals = new JudgmentSignals(core.stack.sourceEvidence, standards, new SqliteCognitionJudgmentSignalStore(core.stack.db));
    expect(standards.isFeedbackTargetReadable(standard.revisionId)).toBe(true);
    expect(standards.feedbackTarget(standard.revisionId)).toEqual(standards.read(standard.cognitionId));
    expect(standards.isFeedbackTargetReadable(randomUUID())).toBe(false);
    expect(signals.presentationHold(standard.revisionId)).toBe(false);
    core.stack.runFeedback.record({ userId, runId: run.runId, exposureId: null, commandId: randomUUID(), text: `“${normativeText}”这条规则不适用` });
    expect(signals.presentationHold(standard.revisionId)).toBe(true);
    const basis = core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [standard.evidenceSpanId] }).spans[0];
    if (basis === undefined) throw new Error('standard basis missing');
    for (const unavailable of [
      { ...basis, role: 'AGENT_GENERATED' as const },
      { ...basis, eligibleForCognition: false },
      { ...basis, sourceRevisionId: randomUUID() },
      { ...basis, quote: 'Different exact USER bytes' },
    ]) {
      const read = vi.spyOn(core.stack.sourceEvidence, 'read').mockReturnValue({ spans: [unavailable] });
      try {
        expect(standards.isFeedbackTargetReadable(standard.revisionId)).toBe(false);
        expect(standards.feedbackTarget(standard.revisionId)).toBeNull();
        expect(signals.presentationHold(standard.revisionId)).toBe(false);
      } finally {
        read.mockRestore();
      }
    }
    const read = vi.spyOn(core.stack.sourceEvidence, 'read').mockImplementation(() => {
      throw new Error('unreadable basis corruption');
    });
    try {
      expect(() => standards.isFeedbackTargetReadable(standard.revisionId)).toThrow('unreadable basis corruption');
      expect(() => signals.presentationHold(standard.revisionId)).toThrow('unreadable basis corruption');
    } finally {
      read.mockRestore();
    }
    expect(signals.presentationHold(standard.revisionId)).toBe(true);
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(basis.sourceId);
    if (target === null) throw new Error('standard Source deletion target missing');
    const preview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: basis.sourceId,
      expectedSourceGeneration: target.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: preview.previewId, userId, sourceId: basis.sourceId });
    expect(standards.isFeedbackTargetReadable(standard.revisionId)).toBe(false);
    expect(standards.feedbackTarget(standard.revisionId)).toBeNull();
    expect(signals.presentationHold(standard.revisionId)).toBe(false);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('records a direct USER quote once without copying its body or inventing a presentation', async () => {
    const { core, run, standard } = await enabledStandard();
    const userId = core.stack.userControl.getState().userId;
    const command = {
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${normativeText}”这条规则有用`,
    };
    const first = core.stack.runFeedback.record(command);
    expect(first.judgmentAttribution).toMatchObject({
      targetRevisionId: standard.revisionId,
      presentationPackId: null,
      explicitness: 'DIRECT',
      kind: 'AFFIRMS_STANDARD',
    });
    expect(first.judgmentReference).toMatchObject({ targetRevisionId: standard.revisionId, presentationPackId: null, explicitness: 'DIRECT' });
    expect(core.stack.runFeedback.record(command)).toEqual({ ...first, created: false });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_signals')).toEqual({ count: 1 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_user_reference_facts')).toEqual({ count: 1 });
    const signals = new JudgmentSignals(core.stack.sourceEvidence, core.stack.judgmentStandards, new SqliteCognitionJudgmentSignalStore(core.stack.db));
    const countFor = (evidenceSpanIds: readonly string[], normativeText = standard.normativeText) =>
      signals.canonicalDirectSignalCount({
        evidenceSpanIds,
        normativeText,
        payloadDigest: standard.payloadDigest,
        temporalValidity: standard.temporalValidity,
      });
    expect(countFor([first.evidenceSpanId, first.evidenceSpanId])).toBe(1);
    const second = core.stack.runFeedback.record({ ...command, commandId: randomUUID() });
    expect(countFor([first.evidenceSpanId, second.evidenceSpanId])).toBe(1);
    expect(countFor([first.evidenceSpanId, second.evidenceSpanId], 'An unrelated rule.')).toBe(0);
    expect(countFor([first.evidenceSpanId])).toBe(1);
    const counterexample = core.stack.runFeedback.record({
      ...command,
      commandId: randomUUID(),
      text: `“${normativeText}”这里有反例`,
    });
    expect(counterexample.judgmentAttribution?.kind).toBe('PROVIDES_COUNTEREXAMPLE');
    expect(core.stack.judgmentStandards.read(standard.cognitionId)?.projection.contested).toBe(true);
    const counterexampleDeletion = core.stack.sourceEvidence.findSourceDeletionTarget(counterexample.sourceId);
    if (counterexampleDeletion === null) throw new Error('counterexample Source deletion target missing');
    const counterexamplePreview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: counterexample.sourceId,
      expectedSourceGeneration: counterexampleDeletion.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: counterexamplePreview.previewId, userId, sourceId: counterexample.sourceId });
    expect(core.stack.judgmentStandards.read(standard.cognitionId)?.projection.contested).toBe(false);
    const challenge = core.stack.runFeedback.record({ ...command, commandId: randomUUID(), text: `“${normativeText}”这条规则不适用` });
    expect(challenge.judgmentAttribution?.kind).toBe('REJECTS_STANDARD');
    expect(signals.presentationHold(standard.revisionId)).toBe(true);
    expect(countFor([first.evidenceSpanId, second.evidenceSpanId])).toBe(0);
    const challengeDeletion = core.stack.sourceEvidence.findSourceDeletionTarget(challenge.sourceId);
    if (challengeDeletion === null) throw new Error('challenge Source deletion target missing');
    const challengePreview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: challenge.sourceId,
      expectedSourceGeneration: challengeDeletion.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: challengePreview.previewId, userId, sourceId: challenge.sourceId });
    expect(signals.presentationHold(standard.revisionId)).toBe(false);
    expect(countFor([first.evidenceSpanId, second.evidenceSpanId])).toBe(1);
    const renewed = core.stack.runFeedback.record({ ...command, commandId: randomUUID() });
    expect(countFor([first.evidenceSpanId, second.evidenceSpanId, renewed.evidenceSpanId])).toBe(1);
    expect(JSON.stringify(core.stack.db.all('SELECT * FROM cg_judgment_signals'))).not.toContain(normativeText);
    expect(core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [first.evidenceSpanId] }).spans[0]?.quote).toBe(
      command.text,
    );
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    const deletionTarget = core.stack.sourceEvidence.findSourceDeletionTarget(first.sourceId);
    if (deletionTarget === null) throw new Error('feedback source deletion target missing');
    const preview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: first.sourceId,
      expectedSourceGeneration: deletionTarget.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: preview.previewId, userId, sourceId: first.sourceId });
    await waitForCognitionIndex(core);
    expect(countFor([first.evidenceSpanId, second.evidenceSpanId, renewed.evidenceSpanId])).toBe(1);
    const deletedReplay = core.stack.runFeedback.record(command);
    expect(deletedReplay).toMatchObject({ created: false, state: 'DELETED' });
    expect(deletedReplay.judgmentAttribution).toBeUndefined();
    expect(deletedReplay.judgmentReference).toBeUndefined();
  });

  it('presents a readable exact USER counterexample with its contested standard and drops it at deletion', async () => {
    const { core, run, connection, standard } = await enabledStandard();
    const userId = core.stack.userControl.getState().userId;
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const scope = {
      maxCadence: 'NORMAL' as const,
      maxExpressionDepth: 'COMPACT' as const,
      allowAutoActivationWithinEnvelope: false,
      interventionBudgetRevisionRef: 1 as const,
    };
    core.stack.decisionSupportEnvelope.approve({
      commandId: randomUUID(),
      scope,
      approvalText: decisionSupportEnvelopeApprovalText(scope),
      expectedGeneration: 0,
      expectedP5Revision: 1,
      expectedDecisionSupportRevision: 1,
    });
    const feedback = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${normativeText}”这里有反例`,
    });
    expect(feedback.judgmentAttribution?.kind).toBe('PROVIDES_COUNTEREXAMPLE');
    await waitForCognitionIndex(core);
    const deliver = async (nativeTurnId: string) => {
      expect(
        core.stack.sourceEvidence.connectorCapture.conversationScope({
          userId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'p5-counterexample',
          nativeSessionId: nativeTurnId,
          nativeTurnId,
        }),
      ).toEqual({ sourceId: null, conversationCaptureGeneration: 0, available: true });
      const result = await core.stack.agentRuntime.requestContextForRun(
        {
          conversationCaptureGeneration: 0,
          turnId: nativeTurnId,
          nativeTurnId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'p5-counterexample',
          agentSessionGeneration: 1,
          nativeSessionId: nativeTurnId,
          userId,
          contextPermissionGeneration: grant.generation,
          deletionGenerationObserved: 0,
          taskText: 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
      if ('transient' in result) throw new Error(`counterexample Context failed: ${JSON.stringify(result)}`);
      const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', result.record.runId);
      if (pack === undefined) throw new Error(`counterexample Pack missing: ${JSON.stringify(result)}`);
      return core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport;
    };
    const presented = await deliver(randomUUID());
    expect(presented?.frame.reason).toBe('INCLUDED');
    expect(presented?.frame.standards[0]).toMatchObject({ revisionId: standard.revisionId, contested: true });
    expect(presented?.frame.challengeItems).toMatchObject([{ signalId: feedback.judgmentAttribution?.signalId, evidenceSpanId: feedback.evidenceSpanId }]);
    const deletion = core.stack.sourceEvidence.findSourceDeletionTarget(feedback.sourceId);
    if (deletion === null) throw new Error('counterexample deletion target missing');
    const preview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: feedback.sourceId,
      expectedSourceGeneration: deletion.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: preview.previewId, userId, sourceId: feedback.sourceId });
    expect(core.stack.dataLifecycle.ownerGenerations().deletionGeneration).toBeGreaterThan(0);
    expect(core.stack.judgmentStandards.read(standard.cognitionId)?.projection.contested).toBe(false);
    await waitForCognitionIndex(core);
    const later = await deliver(randomUUID());
    expect(later?.frame.challengeItems).toEqual([]);
  });

  it('keeps the challenge shortlist at five readable sources and fills it after one is deleted', async () => {
    const { core, run, connection, standard } = await enabledStandard();
    const userId = core.stack.userControl.getState().userId;
    const feedback = Array.from({ length: 6 }, (_, index) =>
      core.stack.runFeedback.record({
        userId,
        runId: run.runId,
        exposureId: null,
        commandId: randomUUID(),
        text: `“${normativeText}”这里有反例 ${index + 1}`,
      }),
    );
    expect(feedback.every((item) => item.judgmentAttribution?.kind === 'PROVIDES_COUNTEREXAMPLE')).toBe(true);
    const first = core.stack.judgmentStandards.currentCounterexamples(standard.revisionId);
    expect(first).toHaveLength(5);
    expect(first[0]?.totalCount).toBe(6);
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const scope = {
      maxCadence: 'NORMAL' as const,
      maxExpressionDepth: 'COMPACT' as const,
      allowAutoActivationWithinEnvelope: false,
      interventionBudgetRevisionRef: 1 as const,
    };
    core.stack.decisionSupportEnvelope.approve({
      commandId: randomUUID(),
      scope,
      approvalText: decisionSupportEnvelopeApprovalText(scope),
      expectedGeneration: 0,
      expectedP5Revision: 1,
      expectedDecisionSupportRevision: 1,
    });
    await waitForCognitionIndex(core);
    const turnId = randomUUID();
    const delivered = await core.stack.agentRuntime.requestContextForRun(
      {
        conversationCaptureGeneration: 0,
        turnId,
        nativeTurnId: turnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p5-challenge-bound',
        agentSessionGeneration: 1,
        nativeSessionId: turnId,
        userId,
        contextPermissionGeneration: grant.generation,
        deletionGenerationObserved: 0,
        taskText: 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    if ('transient' in delivered) throw new Error(`bounded challenge Context failed: ${JSON.stringify(delivered)}`);
    const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', delivered.record.runId);
    if (pack === undefined) throw new Error('bounded challenge Context Pack missing');
    const explanation = core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport;
    expect(explanation?.frame.challengeTruncation).toEqual({ reason: 'CHALLENGE_TRUNCATED', remainingCount: 5 });
    expect(explanation?.block?.content).toContain('还有 5 条反例未在此展示');
    const selected = feedback.find((item) => item.judgmentAttribution?.signalId === first[0]?.signalId);
    if (selected === undefined) throw new Error('selected counterexample missing');
    const deletion = core.stack.sourceEvidence.findSourceDeletionTarget(selected.sourceId);
    if (deletion === null) throw new Error('selected counterexample deletion target missing');
    const preview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: selected.sourceId,
      expectedSourceGeneration: deletion.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: preview.previewId, userId, sourceId: selected.sourceId });
    const after = core.stack.judgmentStandards.currentCounterexamples(standard.revisionId);
    expect(after).toHaveLength(5);
    expect(after.map(({ signalId }) => signalId)).not.toContain(selected.judgmentAttribution?.signalId);
    expect(after.map(({ signalId }) => signalId)).toContain(
      feedback.find((item) => !first.some(({ signalId }) => signalId === item.judgmentAttribution?.signalId))?.judgmentAttribution?.signalId,
    );
  });

  it('keeps ambiguous and outcome-only feedback as Source/Run facts with no Cognition signal', async () => {
    const { core, run } = await enabledStandard();
    const userId = core.stack.userControl.getState().userId;
    for (const text of ['有用', '收到', '任务完成了']) {
      const result = core.stack.runFeedback.record({ userId, runId: run.runId, exposureId: null, commandId: randomUUID(), text });
      expect(result.judgmentAttribution).toBeUndefined();
      expect(
        core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [result.evidenceSpanId] }).spans[0]?.quote,
      ).toBe(text);
    }
    const outcome = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [run.runId],
        primaryExposureId: null,
        contextHelpfulness: 'HELPFUL',
        taskOutcome: 'ACHIEVED',
        reasonCodes: [],
        itemJudgments: [],
        note: `“${normativeText}”这条规则有用`,
        reportedBy: 'USER',
      },
    });
    expect(outcome.judgmentAttribution).toBeUndefined();
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_signals')).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_user_reference_facts')).toEqual({ count: 0 });
  });

  it('stops reading attribution when the target standard basis is deleted', async () => {
    const { core, run, standard } = await enabledStandard();
    const userId = core.stack.userControl.getState().userId;
    const command = {
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${normativeText}”这条规则有用`,
    };
    expect(core.stack.runFeedback.record(command).judgmentAttribution?.targetRevisionId).toBe(standard.revisionId);
    const source = core.stack.db.get<{ source_id: string }>(
      'SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?',
      standard.sourceRevisionId,
    );
    if (source === undefined) throw new Error('standard basis Source missing');
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(source.source_id);
    if (target === null) throw new Error('standard basis deletion target missing');
    const preview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: source.source_id,
      expectedSourceGeneration: target.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: preview.previewId, userId, sourceId: source.source_id });
    expect(core.stack.runFeedback.record(command).judgmentAttribution).toBeUndefined();
    expect(core.stack.runFeedback.record(command).judgmentReference).toBeUndefined();
    await waitForCognitionIndex(core);
    expect(core.stack.cognitionLexicalIndex.projectionStatus().isCurrent).toBe(true);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rebuilds a checkpoint summary without a deleted canonical basis span', async () => {
    const { core, standard } = await enabledStandard();
    const userId = core.stack.userControl.getState().userId;
    const delivered = Array.from({ length: 3 }, (_, index) => ({
      situationEvidenceKey: String(index + 1).padStart(64, '0'),
      deliveredAtMs: Date.now() + 1_000,
      fidelity: 'HANDOFF_REPORTED' as const,
      ownerFactRefs: [`AGENT_HANDOFF:${index + 1}`],
    }));
    const summary = new SqliteJudgmentEvidenceSummaryStore(core.stack.db);
    expect(summary.derive(standard.revisionId, 3, delivered).evidenceSpanIds).toContain(standard.evidenceSpanId);
    const source = core.stack.db.get<{ source_id: string }>(
      'SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?',
      standard.sourceRevisionId,
    );
    if (source === undefined) throw new Error('standard basis Source missing');
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(source.source_id);
    if (target === null) throw new Error('standard basis deletion target missing');
    const preview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: source.source_id,
      expectedSourceGeneration: target.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: preview.previewId, userId, sourceId: source.source_id });
    expect(summary.derive(standard.revisionId, 3, delivered).evidenceSpanIds).toEqual([]);
  });

  it('requires an exact rendered Pack for deictic feedback and never promotes handoff alone', async () => {
    const { core, connection, run, standard, platform, dataDir } = await enabledStandard(true);
    const settings = core.stack.p5Settings.read();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      proactiveReviewEnabled: true,
      expectedP5Revision: settings.p5Revision,
      expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
      expectedProactiveReviewRevision: settings.proactiveReviewRevision,
    });
    await waitForCognitionIndex(core);
    const userId = core.stack.userControl.getState().userId;
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const nativeTurnId = randomUUID();
    const nativeSessionId = randomUUID();
    const connectorInstallationId = 'p5-04-feedback';
    const requestContext = (
      turnId: string,
      sessionId: string,
      taskText = 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
    ) => {
      expect(
        core.stack.sourceEvidence.connectorCapture.conversationScope({
          userId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId,
          nativeSessionId: sessionId,
          nativeTurnId: turnId,
        }),
      ).toEqual({ sourceId: null, conversationCaptureGeneration: 0, available: true });
      return core.stack.agentRuntime.requestContextForRun(
        {
          conversationCaptureGeneration: 0,
          turnId,
          nativeTurnId: turnId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId,
          agentSessionGeneration: 1,
          nativeSessionId: sessionId,
          userId,
          contextPermissionGeneration: grant.generation,
          deletionGenerationObserved: 0,
          taskText,
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
    };
    expect(
      core.stack.runFeedback.record({
        userId,
        runId: run.runId,
        exposureId: null,
        commandId: randomUUID(),
        text: `“${normativeText}”这条规则不对`,
      }).judgmentAttribution?.kind,
    ).toBe('REJECTS_STANDARD');
    const held = await requestContext(randomUUID(), randomUUID());
    if ('transient' in held) throw new Error(`held Context delivery failed: ${JSON.stringify(held)}`);
    expect(held.delivery.outcome).toBe('EMPTY');
    expect(held.content).not.toContain(normativeText);
    expect(
      core.stack.runFeedback.record({
        userId,
        runId: run.runId,
        exposureId: null,
        commandId: randomUUID(),
        text: `“${normativeText}”这条规则有用`,
      }).judgmentAttribution?.kind,
    ).toBe('AFFIRMS_STANDARD');
    const delivery = await requestContext(nativeTurnId, nativeSessionId);
    if ('transient' in delivery || delivery.delivery.outcome !== 'PREPARED') throw new Error(`real Context delivery failed: ${JSON.stringify(delivery)}`);
    const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', delivery.record.runId);
    if (pack === undefined) throw new Error('real Context Pack missing');
    const support = core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport;
    expect(support?.frame.standards.map((item) => item.revisionId)).toEqual([standard.revisionId]);
    expect(support?.frame.deliveryPolicy).toMatchObject({ cadence: 'QUIET', expressionDepth: 'COMPACT' });
    const deliveries = new SqliteCognitionExternalEvidencePlanStore(core.stack.db);
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toEqual([]);
    let reportContextHandoffResult2: ReturnType<typeof core.stack.agentRuntime.reportContextHandoff> | undefined;
    expect(() => {
      reportContextHandoffResult2 = core.stack.agentRuntime.reportContextHandoff({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        runId: delivery.record.runId,
        exposureId: delivery.delivery.exposureId,
        reportId: randomUUID(),
        handoff: 'REPORTED',
        observedAtMs: Date.now(),
      });
    }).not.toThrow();
    expect(reportContextHandoffResult2).toMatchObject({ handoff: 'REPORTED' });
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toMatchObject([
      { fidelity: 'HANDOFF_REPORTED', ownerFactRefs: [expect.stringMatching(/^AGENT_HANDOFF:/u)] },
    ]);
    expect(core.stack.db.get('SELECT review_kind FROM cg_judgment_review_opportunities')).toEqual({ review_kind: 'MATERIAL_CHALLENGE' });
    expect(core.stack.judgmentReviews.list()).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: 'PENDING', reviewKind: 'MATERIAL_CHALLENGE' })]),
    );
    const feedback = (text: string) =>
      core.stack.runFeedback.record({
        userId,
        runId: delivery.record.runId,
        exposureId: delivery.delivery.exposureId,
        commandId: randomUUID(),
        text,
      });
    const handoffOnly = feedback('刚才展示的这条规则有用');
    expect(handoffOnly.judgmentAttribution).toBeUndefined();
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_user_reference_facts')).toEqual({ count: 2 });
    const exactReference = feedback(`我看到了你刚才展示的“${normativeText}”`);
    expect(exactReference.judgmentAttribution).toBeUndefined();
    expect(exactReference.judgmentReference).toMatchObject({ targetRevisionId: standard.revisionId, presentationPackId: pack.pack_id });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_user_reference_facts')).toEqual({ count: 3 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_signals')).toEqual({ count: 2 });
    expect(core.stack.context.recordDecisionRender({ packId: pack.pack_id, blockId: support!.block!.blockId, rendererGeneration: 1 })).toBe('RECORDED');
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toMatchObject([
      { fidelity: 'RENDER_CONFIRMED', ownerFactRefs: [expect.stringMatching(/^AGENT_HANDOFF:/u), `CONTEXT_RENDER:${pack.pack_id}`] },
    ]);
    expect(deliveries.readDeliveredSituations('new-revision', Date.now())).toEqual([]);
    const expiry = core.stack.db.get<{ expires_at_ms: number }>('SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ?', pack.pack_id);
    expect(expiry).toBeDefined();
    expect(deliveries.readDeliveredSituations(standard.revisionId, expiry!.expires_at_ms)).toHaveLength(1);
    const attributed = feedback('刚才展示的这条规则有用');
    expect(attributed.judgmentAttribution).toMatchObject({
      targetRevisionId: standard.revisionId,
      presentationPackId: pack.pack_id,
      explicitness: 'REFERENTIAL',
      kind: 'REPORTS_USEFUL',
    });
    expect(attributed.judgmentReference).toMatchObject({ targetRevisionId: standard.revisionId, presentationPackId: pack.pack_id });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_signals')).toEqual({ count: 3 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_user_reference_facts')).toEqual({ count: 4 });
    expect(core.stack.db.get('SELECT pack_id, standard_revision_id, signal_id, render_receipt_pack_id FROM ev_decision_support_attributions')).toMatchObject({
      pack_id: pack.pack_id,
      standard_revision_id: standard.revisionId,
      signal_id: attributed.judgmentAttribution?.signalId,
      render_receipt_pack_id: pack.pack_id,
    });
    const signals = new JudgmentSignals(core.stack.sourceEvidence, core.stack.judgmentStandards, new SqliteCognitionJudgmentSignalStore(core.stack.db));
    const proposalSignalCount = (evidenceSpanIds: readonly string[]) =>
      signals.canonicalDirectSignalCount({
        evidenceSpanIds,
        normativeText: standard.normativeText,
        payloadDigest: standard.payloadDigest,
        temporalValidity: standard.temporalValidity,
      });
    expect(proposalSignalCount([handoffOnly.evidenceSpanId, exactReference.evidenceSpanId])).toBe(0);
    expect(proposalSignalCount([attributed.evidenceSpanId, attributed.evidenceSpanId])).toBe(1);
    // Model an eight-day elapsed interval without changing the Run/Context deadlines.
    core.stack.db.run('UPDATE uc_p5_intervention_reservations SET reserved_at_ms = reserved_at_ms - 8 * 86400000');
    const secondTurn = randomUUID();
    const secondSession = randomUUID();
    const second = await requestContext(
      secondTurn,
      secondSession,
      'Should I choose production dependency Alpha or Beta for a staging service? Check maintenance history and exit cost.',
    );
    if ('transient' in second || second.delivery.outcome !== 'PREPARED') throw new Error(`second situation was not prepared: ${JSON.stringify(second)}`);
    let reportContextHandoffResult3: ReturnType<typeof core.stack.agentRuntime.reportContextHandoff> | undefined;
    expect(() => {
      reportContextHandoffResult3 = core.stack.agentRuntime.reportContextHandoff({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId,
        nativeSessionId: secondSession,
        nativeTurnId: secondTurn,
        runId: second.record.runId,
        exposureId: second.delivery.exposureId,
        reportId: randomUUID(),
        handoff: 'REPORTED',
        observedAtMs: Date.now(),
      });
    }).not.toThrow();
    expect(reportContextHandoffResult3).toMatchObject({ outcome: 'RECORDED', handoff: 'REPORTED' });
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toHaveLength(2);
    expect(core.stack.db.all('SELECT checkpoint_ordinal, result FROM cg_judgment_evidence_checkpoints')).toEqual([
      { checkpoint_ordinal: 2, result: 'PRECHECK_RECORDED' },
    ]);
    core.stack.db.run('UPDATE uc_p5_intervention_reservations SET reserved_at_ms = reserved_at_ms - 8 * 86400000');
    const thirdTurn = randomUUID();
    const thirdSession = randomUUID();
    const third = await requestContext(
      thirdTurn,
      thirdSession,
      'Should I choose production dependency Alpha or Beta for an offline device? Check maintenance history and exit cost.',
    );
    if ('transient' in third || third.delivery.outcome !== 'PREPARED') throw new Error(`third situation was not prepared: ${JSON.stringify(third)}`);
    let reportContextHandoffResult4: ReturnType<typeof core.stack.agentRuntime.reportContextHandoff> | undefined;
    expect(() => {
      reportContextHandoffResult4 = core.stack.agentRuntime.reportContextHandoff({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId,
        nativeSessionId: thirdSession,
        nativeTurnId: thirdTurn,
        runId: third.record.runId,
        exposureId: third.delivery.exposureId,
        reportId: randomUUID(),
        handoff: 'REPORTED',
        observedAtMs: Date.now(),
      });
    }).not.toThrow();
    expect(reportContextHandoffResult4).toMatchObject({ outcome: 'RECORDED', handoff: 'REPORTED' });
    expect(core.stack.db.all('SELECT checkpoint_ordinal, result FROM cg_judgment_evidence_checkpoints ORDER BY checkpoint_ordinal')).toEqual([
      { checkpoint_ordinal: 2, result: 'PRECHECK_RECORDED' },
      { checkpoint_ordinal: 3, result: 'PUBLIC_QUERY_APPROVAL_REQUIRED' },
    ]);
    expect(deliveries.readProgress(standard.revisionId, Date.now())).toMatchObject({
      distinctSituationCount: 3,
      handoffOnlyCount: 2,
      renderedCount: 1,
      nextCheckpointOrdinal: 6,
      checkpoints: [
        { ordinal: 2, result: 'PRECHECK_RECORDED', summary: null },
        { ordinal: 3, result: 'PUBLIC_QUERY_APPROVAL_REQUIRED', summary: { positiveCount: expect.any(Number), negativeCount: expect.any(Number) } },
      ],
    });
    const initialPlan = core.stack.db.get<{ snapshot_json: string }>('SELECT snapshot_json FROM cg_external_evidence_query_plans');
    expect(initialPlan).toBeUndefined();
    const pendingQuery = deliveries.readProgress(standard.revisionId, Date.now()).checkpoints.find((checkpoint) => checkpoint.ordinal === 3)?.publicQuery;
    if (pendingQuery === null || pendingQuery === undefined) throw new Error('automatic checkpoint did not expose a public-query approval target');
    expect(pendingQuery).toMatchObject({ state: 'AWAITING_CONFIRMATION', requirementOrdinal: 0 });
    const generations = core.stack.dataLifecycle.ownerGenerations();
    const approval = {
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      checkpointId: pendingQuery.checkpointId,
      gapId: pendingQuery.gapId,
      gapGeneration: pendingQuery.gapGeneration,
      publicQuestion: 'What public maintenance evidence compares dependency Alpha and Beta?',
      publicQuestionPubliclyApproved: true as const,
      expectedP5Revision: core.stack.p5Settings.read().p5Revision,
      expectedDataPermissionGeneration: generations.permissionGeneration,
      expectedDeletionGeneration: generations.deletionGeneration,
      expectedRestoreEpoch: 0,
    };
    expect(() =>
      core.stack.externalEvidenceRequest.confirmAutomatic({
        ...approval,
        publicQuestion: 'Read /Users/private/maintenance records',
      }),
    ).toThrow('QUERY_REDACTION_REQUIRED');
    expect(() => core.stack.externalEvidenceRequest.confirmAutomatic({ ...approval, expectedRevisionId: 'old-revision' })).toThrow(
      'EXTERNAL_EVIDENCE_REQUEST_STALE',
    );
    core.stack.db.exec('SAVEPOINT stale_public_query_checkpoint');
    try {
      core.stack.db.run(
        `UPDATE cg_evidence_gaps SET generation = generation + 1, state = 'PARTIALLY_ADDRESSED',
         source_cut_digest = ?, updated_at_ms = ? WHERE gap_id = ?`,
        'f'.repeat(64),
        Date.now(),
        pendingQuery.gapId,
      );
      expect(deliveries.readProgress(standard.revisionId, Date.now()).checkpoints.find((checkpoint) => checkpoint.ordinal === 3)?.publicQuery).toBeNull();
      expect(() => core.stack.externalEvidenceRequest.confirmAutomatic({ ...approval, gapGeneration: pendingQuery.gapGeneration + 1 })).toThrow(
        'EXTERNAL_EVIDENCE_REQUEST_STALE',
      );
      expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_external_evidence_query_plans')).toEqual({ count: 0 });
    } finally {
      core.stack.db.exec('ROLLBACK TO stale_public_query_checkpoint; RELEASE stale_public_query_checkpoint');
    }
    const canonical = new URL(core.url);
    const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
    const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
    if (ticket === null) throw new Error('missing browser ticket');
    const bootstrap = await http({
      port: core.port,
      path: '/api/v1/session/bootstrap',
      method: 'POST',
      headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    const session = JSON.parse(bootstrap.body) as { sessionToken: string; csrfToken: string };
    const readHeaders = { host: canonical.host, origin: canonical.origin, 'x-sapilume-web-session': session.sessionToken };
    const confirmation = await http({
      port: core.port,
      path: '/api/v1/p5/external-search/automatic-query-confirmations',
      method: 'POST',
      headers: { ...readHeaders, 'content-type': 'application/json', 'x-sapilume-csrf': session.csrfToken },
      body: JSON.stringify(approval),
    });
    expect(confirmation.status).toBe(200);
    const confirmed = ExternalEvidenceRequestResponseSchema.parse(JSON.parse(confirmation.body));
    expect(confirmed.plan).toMatchObject({ checkpointId: pendingQuery.checkpointId, checkpointOrdinal: 3, publicQueryApprovalCommandId: approval.commandId });
    expect(confirmed.plan.rounds[0]?.publicQuestion).toBe(approval.publicQuestion);
    const checkpointPlanPath = `/api/v1/cognition/judgment-standards/${standard.cognitionId}/external-evidence-checkpoints/${pendingQuery.checkpointId}/plan`;
    expect((await http({ port: core.port, path: checkpointPlanPath, headers: { host: canonical.host, origin: canonical.origin } })).status).toBe(401);
    const checkpointPlan = await http({
      port: core.port,
      path: checkpointPlanPath,
      headers: readHeaders,
    });
    expect(checkpointPlan.status).toBe(200);
    expect(checkpointPlan.headers['cache-control']).toBe('no-store');
    expect(ExternalEvidenceRequestResponseSchema.parse(JSON.parse(checkpointPlan.body)).plan.planId).toBe(confirmed.plan.planId);
    const publicProgress = await http({
      port: core.port,
      path: `/api/v1/cognition/judgment-standards/${standard.cognitionId}/external-evidence-progress`,
      headers: readHeaders,
    });
    expect(publicProgress.status).toBe(200);
    expect(publicProgress.body).not.toContain(approval.publicQuestion);
    expect(core.stack.externalEvidenceRequest.confirmAutomatic(approval).plan.planId).toBe(confirmed.plan.planId);
    expect(() => core.stack.externalEvidenceRequest.confirmAutomatic({ ...approval, commandId: randomUUID() })).toThrow('EXTERNAL_EVIDENCE_PLAN_CONFLICT');
    expect(deliveries.readProgress(standard.revisionId, Date.now()).checkpoints.find((checkpoint) => checkpoint.ordinal === 3)?.publicQuery?.state).toBe(
      'PREPARED',
    );
    const summary = core.stack.db.get<{ summary_json: string }>('SELECT summary_json FROM cg_judgment_evidence_summaries');
    expect(JSON.parse(summary!.summary_json)).toMatchObject({ ordinal: 3, situationFactRefs: expect.any(Array) });
    expect(JSON.parse(summary!.summary_json).situationFactRefs).toHaveLength(4);
    const beforeSourceDelete = JSON.parse(summary!.summary_json) as { canonicalDigest: string; positiveCount: number; challengeRefs: string[] };
    const thirdPack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', third.record.runId);
    const thirdBlockId = thirdPack === undefined ? null : core.stack.context.explain({ packId: thirdPack.pack_id })?.decisionSupport?.block?.blockId;
    if (thirdPack === undefined || thirdBlockId === undefined || thirdBlockId === null) throw new Error('third decision support Pack missing');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(core.stack.context.recordDecisionRender({ packId: thirdPack.pack_id, blockId: thirdBlockId, rendererGeneration: 1 })).toBe('RECORDED');
    const afterLateRender = core.stack.db.get<{ summary_json: string }>(
      'SELECT summary_json FROM cg_judgment_evidence_summaries WHERE judgment_revision_id = ?',
      standard.revisionId,
    );
    expect(JSON.parse(afterLateRender!.summary_json).canonicalDigest).toBe(beforeSourceDelete.canonicalDigest);
    expect(core.stack.db.get<{ snapshot_json: string }>('SELECT snapshot_json FROM cg_external_evidence_query_plans')).toBeDefined();
    const removedSignal = core.stack.db.get<{ signal_id: string }>(
      'SELECT signal_id FROM cg_judgment_signals WHERE user_evidence_span_id = ?',
      attributed.evidenceSpanId,
    );
    const feedbackTarget = core.stack.sourceEvidence.findSourceDeletionTarget(attributed.sourceId);
    if (feedbackTarget === null || removedSignal === undefined) throw new Error('feedback deletion basis missing');
    const feedbackPreview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: randomUUID(),
      userId,
      sourceId: attributed.sourceId,
      expectedSourceGeneration: feedbackTarget.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: feedbackPreview.previewId, userId, sourceId: attributed.sourceId });
    expect(core.stack.dataLifecycle.ownerGenerations().deletionGeneration).toBeGreaterThan(0);
    const afterSourceDelete = core.stack.db.get<{ summary_json: string }>(
      'SELECT summary_json FROM cg_judgment_evidence_summaries WHERE judgment_revision_id = ?',
      standard.revisionId,
    );
    const correctedSummary = JSON.parse(afterSourceDelete!.summary_json) as { canonicalDigest: string; positiveCount: number; challengeRefs: string[] };
    expect(correctedSummary.canonicalDigest).not.toBe(beforeSourceDelete.canonicalDigest);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_external_evidence_query_plans')).toEqual({ count: 0 });
    expect(JSON.parse((await http({ port: core.port, path: checkpointPlanPath, headers: readHeaders })).body)).toBeNull();
    expect(correctedSummary.positiveCount).toBe(beforeSourceDelete.positiveCount - 1);
    expect(correctedSummary.challengeRefs).not.toContain(removedSignal.signal_id);
    await waitForCognitionIndex(core);
    const ownerWatermark = core.stack.db.get<{ watermark: number }>('SELECT watermark FROM cg_owner_state WHERE owner_id = 1');
    const indexWatermark = core.stack.db.get<{ owner_watermark: number; readiness: string; backlog_count: number; latest_written: number }>(
      `SELECT owner_watermark, readiness, backlog_count,
              latest_written_owner_watermark AS latest_written
       FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
    );
    if (
      ownerWatermark === undefined ||
      indexWatermark === undefined ||
      indexWatermark.owner_watermark !== ownerWatermark.watermark ||
      indexWatermark.readiness !== 'CURRENT' ||
      indexWatermark.backlog_count !== 0
    )
      throw new Error(`lexical index did not catch up after deletion: ${JSON.stringify({ ownerWatermark, indexWatermark })}`);
    const additionalRuns = [third.record.runId];
    for (const subject of ['mobile payment app', 'data pipeline', 'robot controller', 'health dashboard', 'warehouse scanner', 'finance report']) {
      core.stack.db.run('UPDATE uc_p5_intervention_reservations SET reserved_at_ms = reserved_at_ms - 8 * 86400000');
      const turnId = randomUUID();
      const sessionId = randomUUID();
      const next = await requestContext(
        turnId,
        sessionId,
        `Should I choose production dependency Alpha or Beta for a ${subject}? Check maintenance history and exit cost.`,
      );
      if ('transient' in next || next.delivery.outcome !== 'PREPARED') throw new Error(`situation was not prepared: ${JSON.stringify(next)}`);
      additionalRuns.push(next.record.runId);
      let reportContextHandoffResult5: ReturnType<typeof core.stack.agentRuntime.reportContextHandoff> | undefined;
      expect(() => {
        reportContextHandoffResult5 = core.stack.agentRuntime.reportContextHandoff({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId,
          nativeSessionId: sessionId,
          nativeTurnId: turnId,
          runId: next.record.runId,
          exposureId: next.delivery.exposureId,
          reportId: randomUUID(),
          handoff: 'REPORTED',
          observedAtMs: Date.now(),
        });
      }).not.toThrow();
      expect(reportContextHandoffResult5).toMatchObject({ handoff: 'REPORTED' });
    }
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toHaveLength(9);
    expect(deliveries.readProgress(standard.revisionId, Date.now())).toMatchObject({
      distinctSituationCount: 9,
      renderedCount: 2,
      nextCheckpointOrdinal: null,
    });
    expect(core.stack.db.all('SELECT checkpoint_ordinal FROM cg_judgment_evidence_checkpoints ORDER BY checkpoint_ordinal')).toEqual([
      { checkpoint_ordinal: 2 },
      { checkpoint_ordinal: 3 },
      { checkpoint_ordinal: 6 },
      { checkpoint_ordinal: 9 },
    ]);
    expect(core.stack.db.all("SELECT json_extract(summary_json, '$.ordinal') AS ordinal FROM cg_judgment_evidence_summaries ORDER BY ordinal")).toEqual([
      { ordinal: 3 },
      { ordinal: 6 },
      { ordinal: 9 },
    ]);
    const sixth = core.stack.db.get<{ summary_json: string }>(
      `SELECT summary_json FROM cg_judgment_evidence_summaries AS summary
       JOIN cg_judgment_evidence_checkpoints AS checkpoint USING (checkpoint_id)
       WHERE checkpoint.checkpoint_ordinal = 6`,
    );
    expect((JSON.parse(sixth!.summary_json) as { situationFactRefs: string[] }).situationFactRefs).toContain(`CONTEXT_RENDER:${thirdPack.pack_id}`);
    for (const runId of additionalRuns) {
      expect(
        core.stack.context.applyAgentRunDeletion({
          operationId: randomUUID(),
          runId,
          runKey: randomUUID(),
          requestFingerprint: randomUUID(),
          deletionGeneration: 1,
          status: 'PARTIAL',
        }),
      ).toBe(true);
    }
    expect(core.stack.db.all('SELECT checkpoint_ordinal FROM cg_judgment_evidence_checkpoints')).toEqual([{ checkpoint_ordinal: 2 }]);
    core.stack.db.run('DELETE FROM ct_context_packs WHERE pack_id = ?', pack.pack_id);
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toHaveLength(2);
    core.stack.db.run('DELETE FROM cg_judgment_evidence_checkpoints WHERE judgment_revision_id = ?', standard.revisionId);
    deliveries.reconcileDelivered(Date.now());
    expect(core.stack.db.all('SELECT checkpoint_ordinal, result FROM cg_judgment_evidence_checkpoints')).toEqual([
      { checkpoint_ordinal: 2, result: 'PRECHECK_RECORDED' },
    ]);
    const deleteRun = (runId: string) =>
      core.stack.context.applyAgentRunDeletion({
        operationId: randomUUID(),
        runId,
        runKey: randomUUID(),
        requestFingerprint: randomUUID(),
        deletionGeneration: 1,
        status: 'PARTIAL',
      });
    expect(deleteRun(delivery.record.runId)).toBe(true);
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toHaveLength(1);
    expect(core.stack.db.all('SELECT checkpoint_ordinal FROM cg_judgment_evidence_checkpoints')).toEqual([]);
    expect(deleteRun(second.record.runId)).toBe(true);
    expect(deliveries.readDeliveredSituations(standard.revisionId, Date.now())).toEqual([]);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
