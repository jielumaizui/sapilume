import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startCore, type RunningCore } from '../../composition/root.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { SqliteCognitionJudgmentReviewStore } from './cognition-judgment-review-store.js';
import { SqliteCognitionEvidenceGapStore } from './cognition-evidence-gap-store.js';
import { JudgmentReviewWork } from '../../modules/cognition/judgment-review-work.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { autonomyModelSourcePolicy } from '../../composition/autonomy-model-source-policy.js';
import { AutonomyPolicy } from '../../modules/user-control/autonomy-policy.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../../modules/user-control/autonomy-envelope.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function challengeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-judgment-review-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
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
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    proactiveReviewEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
    expectedProactiveReviewRevision: 0,
  });
  const standard = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: 'I check maintenance history when choosing a production dependency.',
    payload: {
      trigger: { decisionDomain: 'dependency choice', situationSummary: 'Choose a dependency', requiredCues: ['maintenance history'], excludedCues: [] },
      judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' }],
      evidenceRequirements: [
        {
          role: 'CHALLENGE',
          description: 'Independent counterexample',
          acceptableSourceKindIds: ['FILE'],
          minIndependentGroups: 1,
          requiresObjectiveObservation: false,
        },
      ],
      applicability: {
        summary: 'production dependencies',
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
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('Codex test registration missing');
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'review-turn',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'review-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'review-session',
    nativeTurnId: 'review-native-turn',
  }).record;
  const command = {
    userId: core.stack.userControl.getState().userId,
    runId: run.runId,
    exposureId: null,
    commandId: randomUUID(),
    text: `“${standard.normativeText}”这条规则不适用`,
  };
  const feedback = core.stack.runFeedback.record(command);
  return { core, standard, command, feedback };
}

async function answeredChallenge(text: string) {
  const fixture = await challengeFixture();
  const pending = fixture.core.stack.judgmentReviews.list()[0]!;
  const prepared = fixture.core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: pending.opportunityId,
    expectedGeneration: pending.generation,
    safeToInterrupt: true,
    sessionId: randomUUID(),
  });
  const offered = fixture.core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: prepared.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  const answered = fixture.core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: offered.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text,
  });
  return { ...fixture, answered };
}

it('creates one durable review opportunity for an exact challenge, not for a Run end', async () => {
  const { core, standard, command, feedback } = await challengeFixture();
  expect(feedback.judgmentAttribution?.kind).toBe('REJECTS_STANDARD');
  expect(core.stack.judgmentReviews.list()).toMatchObject([
    { target: { kind: 'JUDGMENT_REVISION', judgmentRevisionId: standard.revisionId }, triggerRef: feedback.evidenceSpanId, state: 'PENDING' },
  ]);
  core.stack.runFeedback.record(command);
  expect(core.stack.judgmentReviews.list()).toHaveLength(1);
});

it('invalidates a pending review in the same correction transaction without erasing historical feedback attribution', async () => {
  const { core, standard, feedback } = await challengeFixture();
  const opportunity = core.stack.judgmentReviews.list()[0]!;
  const corrected = core.stack.judgmentStandards.correct({
    commandId: randomUUID(),
    cognitionId: standard.cognitionId,
    expectedRevisionId: standard.revisionId,
    relation: 'SUPERSEDES',
    normativeText: 'I check maintained alternatives before choosing a dependency.',
    payload: standard.payload,
    temporalValidity: standard.temporalValidity,
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  }).standard;
  expect(corrected.revisionId).not.toBe(standard.revisionId);
  expect(core.stack.judgmentReviews.require(opportunity.opportunityId)).toMatchObject({ state: 'INVALIDATED', reason: 'TARGET_INVALIDATED' });
  expect(core.stack.judgmentStandards.feedbackTarget(standard.revisionId)).not.toBeNull();
  expect(core.stack.judgmentStandards.activeReviewTarget(standard.revisionId)).toBeNull();
  expect(
    core.stack.judgmentReviews.observeMaterialChallenge({
      judgmentRevisionId: standard.revisionId,
      evidenceSpanId: feedback.evidenceSpanId,
    }),
  ).toBeNull();
  expect(core.stack.judgmentReviews.list()).toHaveLength(1);
});

it('saves an exact USER answer before any finding analysis and rejects a stale generation', async () => {
  const { core } = await challengeFixture();
  const opportunity = core.stack.judgmentReviews.list()[0]!;
  const prepared = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: opportunity.opportunityId,
    expectedGeneration: opportunity.generation,
    safeToInterrupt: true,
    sessionId: 'review-test-session',
  });
  expect(prepared.state).toBe('DELIVERY_UNCONFIRMED');
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ct_p5_review_render_receipts')).toEqual({ count: 0 });
  const rendered = core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: opportunity.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  expect(rendered.state).toBe('OFFERED');
  const commandId = randomUUID();
  const text = 'I still need an independent counterexample before trusting this rule.';
  const answered = core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: opportunity.opportunityId,
    expectedGeneration: rendered.generation,
    commandId,
    text,
  });
  expect(answered.state).toBe('ANSWERED');
  expect(answered.answerEvidenceSpanId).toBeTruthy();
  expect(
    core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [answered.answerEvidenceSpanId!] }).spans[0]?.quote,
  ).toBe(text);
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_review_findings')).toEqual({ count: 0 });
  expect(() =>
    core.stack.judgmentReviewCommands.captureAnswer({
      opportunityId: opportunity.opportunityId,
      expectedGeneration: rendered.generation,
      commandId: randomUUID(),
      text,
    }),
  ).toThrow();
});

it('settles an explicit missing requirement into one immutable finding and one Cognition gap', async () => {
  const { core } = await challengeFixture();
  const opportunity = core.stack.judgmentReviews.list()[0]!;
  const prepared = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: opportunity.opportunityId,
    expectedGeneration: opportunity.generation,
    safeToInterrupt: true,
    sessionId: 'review-test-session',
  });
  const offered = core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: opportunity.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  const answered = core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: opportunity.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: 'Missing: Independent counterexample',
  });
  expect(answered.state).toBe('ANSWERED');
  expect(await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] })).toBeGreaterThan(0);
  const completed = core.stack.judgmentReviews.require(opportunity.opportunityId);
  expect(completed.state).toBe('COMPLETED');
  expect(core.stack.judgmentReviews.findingFor(opportunity.opportunityId)).toMatchObject({
    items: [{ kind: 'MISSING', requirementOrdinal: 0 }],
  });
  expect(core.stack.db.all('SELECT target_kind, state FROM cg_evidence_gaps WHERE target_kind = ?', 'REVIEW_FINDING_ITEM')).toEqual([
    { target_kind: 'REVIEW_FINDING_ITEM', state: 'OPEN' },
  ]);
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_review_findings')).toEqual({ count: 1 });
});

it('analyzes an ambiguous saved answer once through the exact review grant and accepts only its bounded finding', async () => {
  const { core } = await challengeFixture();
  const pending = core.stack.judgmentReviews.list()[0]!;
  const prepared = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: pending.opportunityId,
    expectedGeneration: pending.generation,
    safeToInterrupt: true,
    sessionId: 'review-model-session',
  });
  const offered = core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: prepared.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: offered.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: 'I need to examine the competing evidence more carefully.',
  });
  const model = {
    profileId: 'review-model',
    profileGeneration: 1,
    destinationFingerprint: `sha256:${'b'.repeat(64)}`,
    capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    timeoutMs: 10_000,
    adapter: {
      async interpret() {
        throw new Error('wrong purpose');
      },
      async review(
        request: { answerText: string },
        options: {
          attempt?: {
            beforeSend(): void | Promise<void>;
            settle(input: { state: 'COMPLETED'; inputTokens: number; outputTokens: number; latencyMs: number; errorCode: null }): void;
          };
        },
      ) {
        expect(request.answerText).toContain('competing evidence');
        await options.attempt?.beforeSend();
        options.attempt?.settle({ state: 'COMPLETED', inputTokens: 10, outputTokens: 10, latencyMs: 1.7, errorCode: null });
        return { items: [{ kind: 'CHALLENGE' as const, requirementOrdinal: null }] };
      },
    },
  };
  const userId = core.stack.userControl.getState().userId;
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: model.profileId,
      profileGeneration: model.profileGeneration,
      modelRole: 'LLM',
      modelPurpose: 'JUDGMENT_REVIEW',
      destinationFingerprint: model.destinationFingerprint,
    }),
  });
  const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
  const work = new JudgmentReviewWork(
    store,
    new SqliteCognitionEvidenceGapStore(core.stack.db),
    core.stack.judgmentStandards,
    core.stack.sourceEvidence,
    core.stack.p5Settings,
    {
      modelResolver: async () => model,
      dataLifecycle: core.stack.dataLifecycle,
      userId: () => userId,
      modelProfileCurrent: () => true,
    },
    (opportunityId) => core.stack.judgmentReviews.targetReadable(opportunityId),
  );
  const claim = store.claimDue(Date.now(), 1)[0]!;
  await work.executeClaim(claim, new AbortController().signal);
  expect(core.stack.judgmentReviews.findingFor(pending.opportunityId)?.items).toMatchObject([{ kind: 'CHALLENGE' }]);
  expect(store.require(pending.opportunityId).state).toBe('COMPLETED');
  expect(core.stack.db.get('SELECT model_attempt_state FROM cg_judgment_review_opportunities WHERE opportunity_id = ?', pending.opportunityId)).toEqual({
    model_attempt_state: 'SENT',
  });
  const attempt = core.stack.db.get<{ model_attempt_json: string }>(
    'SELECT model_attempt_json FROM cg_judgment_review_opportunities WHERE opportunity_id = ?',
    pending.opportunityId,
  );
  expect(JSON.parse(attempt!.model_attempt_json)).toMatchObject({
    settlement: { state: 'SENT', inputTokens: 10, outputTokens: 10, latencyMs: 1, errorCode: null },
  });
});

it('finishes with an insufficient finding when model profile resolution fails before any send', async () => {
  const { core, answered } = await answeredChallenge('The evidence is mixed.');
  const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
  const work = new JudgmentReviewWork(
    store,
    new SqliteCognitionEvidenceGapStore(core.stack.db),
    core.stack.judgmentStandards,
    core.stack.sourceEvidence,
    core.stack.p5Settings,
    {
      modelResolver: async () => {
        throw new Error('synthetic profile resolution failure');
      },
      modelProfileCurrent: () => true,
      dataLifecycle: core.stack.dataLifecycle,
      userId: () => core.stack.userControl.getState().userId,
    },
    (opportunityId) => core.stack.judgmentReviews.targetReadable(opportunityId),
  );
  await work.executeClaim(store.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  expect(store.require(answered.opportunityId)).toMatchObject({ state: 'COMPLETED', modelAttemptState: null });
  expect(core.stack.judgmentReviews.findingFor(answered.opportunityId)).toMatchObject({
    reason: 'LOCAL_ANALYSIS_INSUFFICIENT',
    items: [{ kind: 'INSUFFICIENT' }],
  });
  expect(store.claimDue(Date.now(), 1)).toEqual([]);
});

it('rejects a revoked review grant immediately before send without creating an accepted cut', async () => {
  const { core, answered } = await answeredChallenge('The evidence is mixed.');
  const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
  const userId = core.stack.userControl.getState().userId;
  const model = {
    profileId: 'review-model',
    profileGeneration: 1,
    destinationFingerprint: `sha256:${'b'.repeat(64)}`,
    capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    timeoutMs: 10_000,
  };
  const grant = core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: model.profileId,
      profileGeneration: model.profileGeneration,
      modelRole: 'LLM',
      modelPurpose: 'JUDGMENT_REVIEW',
      destinationFingerprint: model.destinationFingerprint,
    }),
  });
  let transportCalls = 0;
  const work = new JudgmentReviewWork(
    store,
    new SqliteCognitionEvidenceGapStore(core.stack.db),
    core.stack.judgmentStandards,
    core.stack.sourceEvidence,
    core.stack.p5Settings,
    {
      modelResolver: async () => ({
        ...model,
        adapter: {
          async interpret() {
            throw new Error('wrong purpose');
          },
          async review(_request, options) {
            core.stack.dataLifecycle.revokeGrant(grant.permissionId);
            await options.attempt?.beforeSend();
            transportCalls += 1;
            return { items: [{ kind: 'SUPPORT', requirementOrdinal: null }] };
          },
        },
      }),
      modelProfileCurrent: () => true,
      dataLifecycle: core.stack.dataLifecycle,
      userId: () => userId,
    },
    (opportunityId) => core.stack.judgmentReviews.targetReadable(opportunityId),
  );
  await work.executeClaim(store.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  expect(transportCalls).toBe(0);
  expect(store.require(answered.opportunityId).modelAttemptState).toBeNull();
  expect(core.stack.judgmentReviews.findingFor(answered.opportunityId)?.items).toMatchObject([{ kind: 'INSUFFICIENT' }]);
  expect(
    core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [answered.answerEvidenceSpanId!] }).spans[0]?.quote,
  ).toBe('The evidence is mixed.');
});

it('keeps an accepted answer but does not start a model attempt after its review kind is disabled', async () => {
  const { core, answered } = await answeredChallenge('The evidence is mixed.');
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    disabledReviewKinds: ['CONTESTED'],
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedDisabledReviewKindsRevision: 0,
  });
  const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
  let modelResolutions = 0;
  const work = new JudgmentReviewWork(
    store,
    new SqliteCognitionEvidenceGapStore(core.stack.db),
    core.stack.judgmentStandards,
    core.stack.sourceEvidence,
    core.stack.p5Settings,
    {
      modelResolver: async () => {
        modelResolutions += 1;
        return null;
      },
      modelProfileCurrent: () => true,
      dataLifecycle: core.stack.dataLifecycle,
      userId: () => core.stack.userControl.getState().userId,
    },
    (opportunityId) => core.stack.judgmentReviews.targetReadable(opportunityId),
  );
  await work.executeClaim(store.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  expect(modelResolutions).toBe(0);
  expect(store.require(answered.opportunityId)).toMatchObject({ state: 'COMPLETED', modelAttemptState: null });
  expect(core.stack.judgmentReviews.findingFor(answered.opportunityId)).toMatchObject({
    reason: 'ANALYSIS_DISABLED_NO_ACCEPTED_CUT',
    items: [{ kind: 'INSUFFICIENT' }],
  });
});

it('recovers a crashed send intent as unknown and never sends that review a second time', async () => {
  const { core, answered } = await answeredChallenge('The evidence is mixed.');
  const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
  const first = store.claimDue(Date.now(), 1)[0]!;
  store.beginModelAttempt({
    claim: first,
    snapshot: { attemptId: 'crashed-attempt', answerEvidenceSpanId: answered.answerEvidenceSpanId },
    nowMs: Date.now(),
    check: () => undefined,
  });
  expect(store.require(answered.opportunityId).modelAttemptState).toBe('SEND_INTENT_DURABLE');
  store.recoverExpiredClaims(first.leaseUntilMs + 1);
  expect(store.require(answered.opportunityId).modelAttemptState).toBe('SENT_UNKNOWN');
  let resolverCalls = 0;
  const work = new JudgmentReviewWork(
    store,
    new SqliteCognitionEvidenceGapStore(core.stack.db),
    core.stack.judgmentStandards,
    core.stack.sourceEvidence,
    core.stack.p5Settings,
    {
      modelResolver: async () => {
        resolverCalls += 1;
        return null;
      },
      modelProfileCurrent: () => true,
      dataLifecycle: core.stack.dataLifecycle,
      userId: () => core.stack.userControl.getState().userId,
    },
    (opportunityId) => core.stack.judgmentReviews.targetReadable(opportunityId),
  );
  const recovered = store.claimDue(first.leaseUntilMs + 2, 1)[0]!;
  await work.executeClaim(recovered, new AbortController().signal);
  expect(resolverCalls).toBe(0);
  expect(store.require(answered.opportunityId)).toMatchObject({ state: 'COMPLETED', modelAttemptState: 'SENT_UNKNOWN' });
  expect(core.stack.judgmentReviews.findingFor(answered.opportunityId)).toMatchObject({
    reason: 'MODEL_REVIEW_UNAVAILABLE',
    items: [{ kind: 'INSUFFICIENT' }],
  });
});

it('defers unsafe presentation and expires never-presented, uncertain, and confirmed delivery distinctly', async () => {
  const { core } = await challengeFixture();
  const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
  const pending = core.stack.judgmentReviews.list()[0]!;
  const deferred = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: pending.opportunityId,
    expectedGeneration: pending.generation,
    safeToInterrupt: false,
    sessionId: 'review-test-session',
  });
  expect(deferred).toMatchObject({ state: 'DEFERRED', reason: 'WAITING_SAFE_BOUNDARY' });
  expect(deferred.nextEligibleAtMs).toBeGreaterThan(Date.now());
  expect(store.expireDue(pending.expiresAtMs)).toBe(1);
  expect(store.require(pending.opportunityId)).toMatchObject({ state: 'EXPIRED', reason: 'NOT_PRESENTED_BEFORE_EXPIRY' });
  expect(store.expireDue(pending.expiresAtMs)).toBe(0);

  const second = await challengeFixture();
  const secondStore = new SqliteCognitionJudgmentReviewStore(second.core.stack.db);
  const unconfirmed = second.core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: second.core.stack.judgmentReviews.list()[0]!.opportunityId,
    expectedGeneration: 1,
    safeToInterrupt: true,
    sessionId: 'review-test-session',
  });
  expect(secondStore.expireDue(unconfirmed.expiresAtMs)).toBe(1);
  expect(secondStore.require(unconfirmed.opportunityId)).toMatchObject({ state: 'EXPIRED', reason: 'DELIVERY_NO_RESPONSE_UNCONFIRMED' });

  const third = await challengeFixture();
  const thirdStore = new SqliteCognitionJudgmentReviewStore(third.core.stack.db);
  const prepared = third.core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: third.core.stack.judgmentReviews.list()[0]!.opportunityId,
    expectedGeneration: 1,
    safeToInterrupt: true,
    sessionId: 'review-test-session',
  });
  const offered = third.core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: prepared.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  expect(thirdStore.expireDue(offered.expiresAtMs)).toBe(1);
  expect(thirdStore.require(offered.opportunityId)).toMatchObject({ state: 'EXPIRED', reason: 'PRESENTED_NO_RESPONSE_CONFIRMED' });
});

it('makes a snoozed review presentable again only when its owner-local due time arrives', async () => {
  const { core } = await challengeFixture();
  const pending = core.stack.judgmentReviews.list()[0]!;
  const prepared = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: pending.opportunityId,
    expectedGeneration: pending.generation,
    safeToInterrupt: true,
    sessionId: 'snooze-session',
  });
  const offered = core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: prepared.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  const snoozed = core.stack.judgmentReviewCommands.snooze({ opportunityId: offered.opportunityId, expectedGeneration: offered.generation });
  expect(snoozed.state).toBe('DEFERRED');
  expect(core.stack.judgmentReviews.listPresentable(snoozed.nextEligibleAtMs! - 1)).toEqual([]);
  expect(core.stack.judgmentReviews.listPresentable(snoozed.nextEligibleAtMs!)).toMatchObject([{ opportunityId: snoozed.opportunityId, state: 'DEFERRED' }]);
  expect(
    new SqliteCognitionJudgmentReviewStore(core.stack.db).prepare({
      opportunityId: snoozed.opportunityId,
      expectedGeneration: snoozed.generation,
      presentationRef: randomUUID(),
      nowMs: snoozed.nextEligibleAtMs!,
    }).state,
  ).toBe('DELIVERY_UNCONFIRMED');
});

it('discovers an established standard only after its real temporal review boundary and never from page opening alone', async () => {
  const { core, standard } = await challengeFixture();
  const dueAtMs = Date.now() + 120;
  const expiring = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: 'I check the validity date of a dependency review.',
    payload: standard.payload,
    temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: dueAtMs },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  }).standard;
  expect(expiring.projection.baseMaturity).toBe('ESTABLISHED');
  expect(
    core.stack.judgmentReviews.list().filter((item) => item.target.kind === 'JUDGMENT_REVISION' && item.target.judgmentRevisionId === expiring.revisionId),
  ).toEqual([]);
  expect(
    core.stack.judgmentReviews
      .listPresentable(Date.now())
      .some((item) => item.target.kind === 'JUDGMENT_REVISION' && item.target.judgmentRevisionId === expiring.revisionId),
  ).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, dueAtMs - Date.now() + 5)));
  const due = core.stack.judgmentReviews
    .listPresentable(Date.now())
    .filter((item) => item.target.kind === 'JUDGMENT_REVISION' && item.target.judgmentRevisionId === expiring.revisionId);
  expect(due).toMatchObject([{ state: 'PENDING', reviewKind: 'TEMPORAL' }]);
  expect(core.stack.judgmentReviews.listPresentable(Date.now()).filter((item) => item.opportunityId === due[0]?.opportunityId)).toHaveLength(1);
});

it('offers a tentative standard when its explicit user-set review boundary arrives', async () => {
  const { core, standard } = await challengeFixture();
  const dueAtMs = Date.now() + 100;
  const tentative = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: 'For now I check the source before relying on this dependency.',
    payload: standard.payload,
    temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: dueAtMs },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  }).standard;
  expect(tentative.projection.baseMaturity).toBe('TENTATIVE');
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, dueAtMs - Date.now() + 5)));
  expect(
    core.stack.judgmentReviews
      .listPresentable(Date.now())
      .filter((item) => item.target.kind === 'JUDGMENT_REVISION' && item.target.judgmentRevisionId === tentative.revisionId),
  ).toMatchObject([{ state: 'PENDING', reviewKind: 'TEMPORAL' }]);
});

it('does not create a temporal review for a boundary crossed while that review kind was disabled', async () => {
  const { core, standard } = await challengeFixture();
  const dueAtMs = Date.now() + 100;
  const expiring = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: 'I revisit this dependency review at its expiry.',
    payload: standard.payload,
    temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: dueAtMs },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  }).standard;
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    disabledReviewKinds: ['TEMPORAL'],
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedDisabledReviewKindsRevision: 0,
  });
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, dueAtMs - Date.now() + 5)));
  expect(
    core.stack.judgmentReviews
      .listPresentable(Date.now())
      .filter((item) => item.target.kind === 'JUDGMENT_REVISION' && item.target.judgmentRevisionId === expiring.revisionId),
  ).toEqual([]);
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    disabledReviewKinds: [],
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedDisabledReviewKindsRevision: 1,
  });
  expect(
    core.stack.judgmentReviews
      .listPresentable(Date.now())
      .filter((item) => item.target.kind === 'JUDGMENT_REVISION' && item.target.judgmentRevisionId === expiring.revisionId),
  ).toEqual([]);
});

it('invalidates an opportunity in the same source-deletion transaction', async () => {
  const { core, feedback } = await challengeFixture();
  const opportunity = core.stack.judgmentReviews.list()[0]!;
  const source = core.stack.db.get<{ source_id: string }>(
    `SELECT revision.source_id FROM se_evidence_spans AS span
     JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
     JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
     WHERE span.evidence_span_id = ?`,
    feedback.evidenceSpanId,
  );
  if (source === undefined) throw new Error('trigger source missing');
  const target = core.stack.sourceEvidence.findSourceDeletionTarget(source.source_id);
  if (target === null) throw new Error('deletion target missing');
  core.stack.sourceDeletionCommands.request({ sourceId: source.source_id, expectedSourceGeneration: target.sourceGeneration });
  expect(core.stack.judgmentReviews.require(opportunity.opportunityId)).toMatchObject({ state: 'INVALIDATED', reason: 'TARGET_INVALIDATED' });
  expect(core.stack.judgmentReviews.targetReadable(opportunity.opportunityId)).toBe(false);
});

it('keeps explicit reported outcomes as Source facts without asking a redundant outcome question', async () => {
  const { core, command } = await challengeFixture();
  const unknown = core.stack.runFeedback.record({
    userId: command.userId,
    runId: command.runId,
    commandId: randomUUID(),
    expectedFeedbackRevision: 0,
    feedback: {
      kind: 'TaskOutcomeFeedbackV1',
      feedbackId: randomUUID(),
      runIds: [command.runId],
      primaryExposureId: null,
      contextHelpfulness: null,
      taskOutcome: 'UNKNOWN',
      reasonCodes: [],
      itemJudgments: [],
      note: '',
      reportedBy: 'USER',
    },
  });
  expect(core.stack.judgmentReviews.list()).toHaveLength(1);
  const feedback = {
    kind: 'TaskOutcomeFeedbackV1' as const,
    feedbackId: randomUUID(),
    runIds: [command.runId],
    primaryExposureId: null,
    contextHelpfulness: null,
    taskOutcome: 'PARTIAL' as const,
    reasonCodes: [],
    itemJudgments: [],
    note: 'We completed only the first half.',
    reportedBy: 'USER' as const,
  };
  const saved = core.stack.runFeedback.record({ userId: command.userId, runId: command.runId, commandId: randomUUID(), expectedFeedbackRevision: 0, feedback });
  expect(core.stack.judgmentReviews.list()).toHaveLength(1);
  expect(core.stack.judgmentReviews.list().some((item) => item.target.kind === 'OUTCOME_REF')).toBe(false);
  expect(unknown.evidenceSpanId).not.toBe(saved.evidenceSpanId);
  expect(core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [saved.evidenceSpanId] }).spans[0]).toMatchObject({
    role: 'USER',
  });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_evidence_gaps WHERE target_kind = ?', 'REVIEW_FINDING_ITEM')).toEqual({ count: 0 });
});

it('rolls back a finding and its gap together and rejects a stale worker after lease recovery', async () => {
  const { core } = await challengeFixture();
  const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
  const pending = core.stack.judgmentReviews.list()[0]!;
  const prepared = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: pending.opportunityId,
    expectedGeneration: pending.generation,
    safeToInterrupt: true,
    sessionId: 'claim-test',
  });
  const offered = core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: prepared.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: offered.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: 'Missing: Independent counterexample',
  });
  const first = store.claimDue(Date.now(), 1)[0]!;
  expect(store.claimDue(Date.now(), 1)).toEqual([]);
  const item = { target: pending.target, kind: 'MISSING' as const, requirementOrdinal: 0 };
  expect(() =>
    store.settleFinding({
      claim: first,
      items: [item],
      reason: null,
      nowMs: Date.now(),
      addGaps: () => {
        throw new Error('synthetic gap failure');
      },
    }),
  ).toThrow('synthetic gap failure');
  expect(store.findingFor(pending.opportunityId)).toBeNull();
  expect(store.require(pending.opportunityId).state).toBe('ANALYSIS_PENDING');
  store.recoverExpiredClaims(first.leaseUntilMs);
  const second = store.claimDue(first.leaseUntilMs, 1)[0]!;
  expect(second.claimToken).not.toBe(first.claimToken);
  expect(() => store.settleFinding({ claim: first, items: [item], reason: null, nowMs: first.leaseUntilMs, addGaps: () => undefined })).toThrow(
    'JUDGMENT_REVIEW_CLAIM_STALE',
  );
  expect(store.settleFinding({ claim: second, items: [item], reason: null, nowMs: first.leaseUntilMs, addGaps: () => undefined })).toMatchObject({
    items: [{ kind: 'MISSING', requirementOrdinal: 0 }],
  });
  expect(store.require(pending.opportunityId).state).toBe('COMPLETED');
});

it('terminally invalidates claimed analysis when its standard basis is deleted', async () => {
  const { core, standard } = await challengeFixture();
  const opportunity = core.stack.judgmentReviews.list()[0]!;
  const prepared = core.stack.judgmentReviewCommands.prepareWorkshop({
    opportunityId: opportunity.opportunityId,
    expectedGeneration: opportunity.generation,
    safeToInterrupt: true,
    sessionId: 'invalidated-review-session',
  });
  const offered = core.stack.judgmentReviewCommands.confirmWorkshopRender({
    opportunityId: prepared.opportunityId,
    expectedGeneration: prepared.generation,
    presentationRef: prepared.presentationRef!,
  });
  core.stack.judgmentReviewCommands.captureAnswer({
    opportunityId: offered.opportunityId,
    expectedGeneration: offered.generation,
    commandId: randomUUID(),
    text: 'I will check it next time.',
  });
  const basis = core.stack.db.get<{ source_id: string }>('SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?', standard.sourceRevisionId);
  if (basis === undefined) throw new Error('standard basis source missing');
  const deletionTarget = core.stack.sourceEvidence.findSourceDeletionTarget(basis.source_id);
  if (deletionTarget === null) throw new Error('standard basis deletion target missing');
  core.stack.sourceDeletionCommands.request({ sourceId: basis.source_id, expectedSourceGeneration: deletionTarget.sourceGeneration });
  expect(core.stack.judgmentReviews.targetReadable(opportunity.opportunityId)).toBe(false);
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  expect(core.stack.judgmentReviews.require(opportunity.opportunityId)).toMatchObject({ state: 'INVALIDATED', reason: 'TARGET_INVALIDATED' });
  expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_review_findings')).toEqual({ count: 0 });
  expect(new SqliteCognitionJudgmentReviewStore(core.stack.db).claimDue(Date.now() + 60_000, 1)).toEqual([]);
});

it.each(['ALLOWED', 'MISSING_BASIS', 'OUTSIDE_SCOPE', 'REVOKED_SECOND'] as const)(
  'checks both normative and answer Sources before physical review send: %s',
  async (change) => {
    const { core, answered, standard } = await answeredChallenge('The evidence is mixed.');
    const store = new SqliteCognitionJudgmentReviewStore(core.stack.db);
    const sources = core.stack.sourceEvidence;
    const answerSource = sources.evidenceProvenance([answered.answerEvidenceSpanId!]).items[0]!.sourceId;
    const normSource = sources.evidenceProvenance([standard.evidenceSpanId]).items[0]!.sourceId;
    const sourceIds = [answerSource, normSource].sort();
    const lifecycle = core.stack.dataLifecycle;
    const userId = core.stack.userControl.getState().userId;
    const profile = {
      profileId: 'review-source-cut-model',
      profileGeneration: 1,
      destinationFingerprint: `sha256:${'b'.repeat(64)}`,
      capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
      timeoutMs: 10_000,
    };
    const grants = sourceIds
      .filter((sourceId) => change !== 'MISSING_BASIS' || sourceId !== normSource)
      .map((sourceId) =>
        lifecycle.grantUse({
          useKind: 'MODEL_PROCESSING',
          userId,
          scope: exactDataUseScope({
            source: sourceId,
            processingLocation: 'REMOTE',
            provider: profile.profileId,
            profileGeneration: 1,
            modelRole: 'LLM',
            modelPurpose: 'JUDGMENT_REVIEW',
            destinationFingerprint: profile.destinationFingerprint,
          }),
        }),
      );
    if (change === 'OUTSIDE_SCOPE') {
      const autonomy = new AutonomyPolicy(new SqliteConfigurationRepository(core.stack.db));
      autonomy.configure({
        mode: 'BOUNDED_AUTO',
        expectedRevision: autonomy.readEffective().revision,
        envelope: {
          version: 'autonomy-envelope-v1',
          sourceScope: { kind: 'SOURCE_SET', sourceIds: [answerSource] },
          agentRegistrationIds: [],
          models: [{ role: 'LLM', profileId: profile.profileId, generation: 1, purposes: ['JUDGMENT_REVIEW'] }],
          capabilityLearning: false,
          useQualifiedCapabilities: false,
          automaticActivation: false,
          publicSearchAuthorization: null,
          ...AUTONOMY_RECOMMENDED_BUDGET,
        },
      });
    }
    let physicalCalls = 0;
    const work = new JudgmentReviewWork(
      store,
      new SqliteCognitionEvidenceGapStore(core.stack.db),
      core.stack.judgmentStandards,
      sources,
      core.stack.p5Settings,
      {
        modelResolver: async () => ({
          ...profile,
          adapter: {
            async interpret() {
              throw new Error('wrong purpose');
            },
            async review(request, options) {
              expect(request.normativeText).toBe(standard.normativeText);
              expect(request.answerText).toBe('The evidence is mixed.');
              if (change === 'REVOKED_SECOND') lifecycle.revokeGrant(grants[1]!.permissionId);
              await options.attempt?.beforeSend();
              physicalCalls += 1;
              options.attempt?.settle({ state: 'COMPLETED', inputTokens: 10, outputTokens: 5, latencyMs: 1, errorCode: null });
              return { items: [{ kind: 'CHALLENGE', requirementOrdinal: null }] };
            },
          },
        }),
        modelProfileCurrent: () => true,
        dataLifecycle: lifecycle,
        userId: () => userId,
        modelInputSourceAllowed: autonomyModelSourcePolicy(core.stack.db),
      },
      (opportunityId) => core.stack.judgmentReviews.targetReadable(opportunityId),
    );
    await work.executeClaim(store.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    expect(physicalCalls).toBe(change === 'ALLOWED' ? 1 : 0);
    const attempt = core.stack.db.get<{ model_attempt_json: string | null }>(
      'SELECT model_attempt_json FROM cg_judgment_review_opportunities WHERE opportunity_id = ?',
      answered.opportunityId,
    )!.model_attempt_json;
    if (change === 'ALLOWED') {
      expect(JSON.parse(attempt!).inputPermissions).toEqual(
        grants.map((grant) => ({ permissionId: grant.permissionId, permissionGeneration: grant.generation })),
      );
      expect(core.stack.judgmentReviews.findingFor(answered.opportunityId)?.items).toMatchObject([{ kind: 'CHALLENGE' }]);
    } else {
      expect(attempt).toBeNull();
      expect(core.stack.judgmentReviews.findingFor(answered.opportunityId)?.items).toMatchObject([{ kind: 'INSUFFICIENT' }]);
    }
    expect(sources.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [answered.answerEvidenceSpanId!] }).spans[0]?.quote).toBe(
      'The evidence is mixed.',
    );
  },
);
