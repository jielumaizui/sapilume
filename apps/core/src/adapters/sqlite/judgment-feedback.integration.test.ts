import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCore, type RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { JudgmentSignals } from '../../modules/cognition/judgment-signals.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { SqliteCognitionJudgmentSignalStore } from './cognition-judgment-signal-store.js';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-judgment-feedback-integration-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const start = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
  const core = await start({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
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
  return { core, run, connection };
}

async function drainMaintenance(core: RunningCore): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })) === 0) return;
  }
  throw new Error('maintenance work did not drain within the bounded test passes');
}

describe('P5 exact judgment feedback through the Run transaction', () => {
  const normativeText = 'I check maintenance history and exit cost when choosing a production dependency.';

  async function enabledStandard() {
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
            acceptableSourceKindIds: ['FILE'],
            minIndependentGroups: 1,
            requiresObjectiveObservation: false,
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
    await drainMaintenance(core);
    expect(countFor([first.evidenceSpanId, second.evidenceSpanId, renewed.evidenceSpanId])).toBe(1);
    const deletedReplay = core.stack.runFeedback.record(command);
    expect(deletedReplay).toMatchObject({ created: false, state: 'DELETED' });
    expect(deletedReplay.judgmentAttribution).toBeUndefined();
    expect(deletedReplay.judgmentReference).toBeUndefined();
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
    await drainMaintenance(core);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('requires an exact rendered Pack for deictic feedback and never promotes handoff alone', async () => {
    const { core, connection, run, standard } = await enabledStandard();
    const settings = core.stack.p5Settings.read();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      proactiveReviewEnabled: true,
      expectedP5Revision: settings.p5Revision,
      expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
      expectedProactiveReviewRevision: settings.proactiveReviewRevision,
    });
    await drainMaintenance(core);
    const userId = core.stack.userControl.getState().userId;
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const nativeTurnId = randomUUID();
    const nativeSessionId = randomUUID();
    const connectorInstallationId = 'p5-04-feedback';
    const requestContext = (turnId: string, sessionId: string) =>
      core.stack.agentRuntime.requestContextForRun(
        {
          turnId,
          nativeTurnId: turnId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId,
          agentSessionGeneration: 1,
          nativeSessionId: sessionId,
          userId,
          contextPermissionGeneration: grant.generation,
          deletionGenerationObserved: 0,
          taskText: 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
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
    expect(
      core.stack.agentRuntime.reportContextHandoff({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        runId: delivery.record.runId,
        exposureId: delivery.delivery.exposureId,
        reportId: randomUUID(),
        handoff: 'REPORTED',
        observedAtMs: Date.now(),
      }),
    ).toMatchObject({ handoff: 'REPORTED' });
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
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
