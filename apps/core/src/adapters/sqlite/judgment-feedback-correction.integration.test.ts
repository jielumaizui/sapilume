import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore, startCore } from '../../composition/root.js';
import { JudgmentSignals } from '../../modules/cognition/judgment-signals.js';
import { JudgmentStandardPayloadV1Schema } from '../../modules/cognition/judgment-standard-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';
import { SqliteJudgmentEvidenceSummaryStore } from './cognition-judgment-evidence-summary-store.js';
import { SqliteCognitionJudgmentSignalStore } from './cognition-judgment-signal-store.js';

const start = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function enabledStandard(statement: string) {
  const result = await startJudgmentHttpFixture(roots, cores);
  const { core } = result;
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
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('Codex synthetic registration missing');
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: randomUUID(),
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'cg01-synthetic',
    agentSessionGeneration: 1,
    nativeSessionId: randomUUID(),
    nativeTurnId: randomUUID(),
  }).record;
  const standard = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: statement,
    payload: JudgmentStandardPayloadV1Schema.parse(judgmentHttpPayload),
    temporalValidity: { kind: 'STANDING' },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  }).standard;
  return { ...result, run, standard, dataDir: join(roots[roots.length - 1]!, 'data') };
}

describe('CG-01 exact USER stance and scoped immutable correction through real Core', () => {
  it('does not discover a newly created target when replaying previously unattributed feedback', async () => {
    const { core, run, standard } = await enabledStandard('I check current maintenance history.');
    const futureText = 'I check the future dependency exit cost.';
    const command = {
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${futureText}” I agree.`,
    };
    const first = core.stack.runFeedback.record(command);
    expect(first.judgmentReference).toBeUndefined();
    expect(first.judgmentAttribution).toBeUndefined();
    const future = core.stack.judgmentStandards.create({
      commandId: randomUUID(),
      normativeText: futureText,
      payload: standard.payload,
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    }).standard;
    expect(core.stack.runFeedback.record(command)).toEqual({ ...first, created: false });
    expect(core.stack.db.get('SELECT count(*) AS count FROM cg_user_reference_facts WHERE user_evidence_span_id = ?', first.evidenceSpanId)).toEqual({
      count: 0,
    });
    const fresh = core.stack.runFeedback.record({ ...command, commandId: randomUUID() });
    expect(fresh.judgmentAttribution).toMatchObject({ targetRevisionId: future.revisionId, kind: 'AFFIRMS_STANDARD' });
  });

  it.each([
    'I check maintenance history before choosing a production dependency.',
    'I check for a counterexample before choosing a production dependency.',
    '我会检查反例，剔除没有用且不确定的规则。',
  ])('keeps quoted words out of persistent stance and contested projections: %s', async (statement) => {
    const { core, run, standard } = await enabledStandard(statement);
    const command = {
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${statement}” I agree.`,
    };
    const feedback = core.stack.runFeedback.record(command);
    expect(feedback.judgmentAttribution?.kind).toBe('AFFIRMS_STANDARD');
    expect(core.stack.db.get('SELECT kind FROM cg_judgment_signals WHERE user_evidence_span_id = ?', feedback.evidenceSpanId)).toEqual({
      kind: 'AFFIRMS_STANDARD',
    });
    expect(core.stack.judgmentStandards.read(standard.cognitionId)?.projection.contested).toBe(false);
    expect(
      core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [feedback.evidenceSpanId] }).spans[0]?.quote,
    ).toBe(command.text);
    expect(core.stack.runFeedback.record(command)).toEqual({ ...feedback, created: false });
    const negative = core.stack.runFeedback.record({ ...command, commandId: randomUUID(), text: `“${statement}” I disagree.` });
    expect(negative.judgmentAttribution?.kind).toBe('REJECTS_STANDARD');
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it.each([
    { statement: 'I check for a counterexample before choosing a production dependency.', oldKind: 'PROVIDES_COUNTEREXAMPLE', repeated: false },
    { statement: 'I avoid not useful rules before choosing a production dependency.', oldKind: 'REJECTS_STANDARD', repeated: false },
    { statement: 'I check for a counterexample before choosing a production dependency.', oldKind: 'PROVIDES_COUNTEREXAMPLE', repeated: true },
  ] as const)('corrects one replayed v1 $oldKind fact, preserving history and order (repeated: $repeated)', async ({ statement, oldKind, repeated }) => {
    let nowMs = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const { core, run, standard, dataDir, platform } = await enabledStandard(statement);
    const userId = core.stack.userControl.getState().userId;
    const command = {
      userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${standard.normativeText}” ${repeated ? `“${standard.normativeText}” ` : ''}I agree.`,
    };
    // Construct the pre-upgrade database with a real exact USER command and its old immutable interpretation.
    core.stack.p5Settings.configure({
      p5Enabled: false,
      expectedP5Revision: 1,
      judgmentStandardFormationEnabled: true,
      expectedJudgmentStandardFormationRevision: 1,
    });
    const old = core.stack.runFeedback.record(command);
    const referenceId = randomUUID();
    const signalId = randomUUID();
    core.stack.db.run(
      `INSERT INTO cg_user_reference_facts
       (reference_id, user_evidence_span_id, target_revision_id, presentation_pack_id, explicitness, interpretation_version, created_at_ms)
       VALUES (?, ?, ?, NULL, 'DIRECT', 'p5-exact-cue-v1', ?)`,
      referenceId,
      old.evidenceSpanId,
      standard.revisionId,
      nowMs,
    );
    core.stack.db.run(
      `INSERT INTO cg_judgment_signals
       (signal_id, user_evidence_span_id, target_revision_id, reference_id, kind, interpretation_version, created_at_ms)
       VALUES (?, ?, ?, ?, ?, 'p5-exact-cue-v1', ?)`,
      signalId,
      old.evidenceSpanId,
      standard.revisionId,
      referenceId,
      oldKind,
      nowMs,
    );
    const legacy = core.stack.db.get('SELECT * FROM cg_judgment_signals WHERE signal_id = ?', signalId);
    core.stack.p5Settings.configure({
      p5Enabled: true,
      expectedP5Revision: 2,
      judgmentStandardFormationEnabled: true,
      expectedJudgmentStandardFormationRevision: 1,
      proactiveReviewEnabled: true,
      expectedProactiveReviewRevision: 0,
    });
    expect(core.stack.judgmentStandards.read(standard.cognitionId)?.projection.contested).toBe(oldKind === 'PROVIDES_COUNTEREXAMPLE');
    const oldReview =
      oldKind === 'REJECTS_STANDARD'
        ? core.stack.judgmentReviews.observeMaterialChallenge({ judgmentRevisionId: standard.revisionId, evidenceSpanId: old.evidenceSpanId })
        : null;
    if (oldReview !== null) expect(core.stack.judgmentReviews.targetReadable(oldReview.opportunityId)).toBe(true);
    const cut = (at: number) =>
      Array.from({ length: 3 }, (_, index) => ({
        situationEvidenceKey: String(index + 1).padStart(64, '0'),
        deliveredAtMs: at,
        fidelity: 'HANDOFF_REPORTED' as const,
        ownerFactRefs: [`AGENT_HANDOFF:${index + 1}`],
      }));
    const summaries = new SqliteJudgmentEvidenceSummaryStore(core.stack.db);
    const beforeCut = cut(nowMs);
    const beforeSummary = summaries.derive(standard.revisionId, 3, beforeCut);
    expect(beforeSummary.negativeCount).toBe(1);
    nowMs += 1_000;
    core.stack.runFeedback.record({ ...command, commandId: randomUUID(), text: `“${standard.normativeText}” I disagree.` });
    nowMs += 1_000;
    const invalidation = vi.spyOn(core.stack.evolution, 'invalidateForFeedbackChange').mockImplementationOnce(() => {
      throw new Error('synthetic correction rollback');
    });
    expect(() => core.stack.runFeedback.record(command)).toThrow('synthetic correction rollback');
    expect(core.stack.db.get('SELECT count(*) AS count FROM cg_user_reference_facts WHERE user_evidence_span_id = ?', old.evidenceSpanId)).toEqual({
      count: 1,
    });
    invalidation.mockRestore();
    const corrected = core.stack.runFeedback.record(command);
    expect(corrected.judgmentAttribution?.kind).toBe(repeated ? undefined : 'AFFIRMS_STANDARD');
    expect(corrected.judgmentReference?.referenceId).not.toBe(referenceId);
    expect(core.stack.judgmentStandards.read(standard.cognitionId)?.projection.contested).toBe(false);
    expect(core.stack.db.get('SELECT * FROM cg_judgment_signals WHERE signal_id = ?', signalId)).toEqual(legacy);
    expect(core.stack.db.get('SELECT created_at_ms FROM cg_user_reference_facts WHERE reference_id = ?', corrected.judgmentReference!.referenceId)).toEqual({
      created_at_ms: nowMs,
    });
    expect(summaries.derive(standard.revisionId, 3, beforeCut)).toEqual(beforeSummary);
    expect(summaries.derive(standard.revisionId, 3, cut(nowMs))).toMatchObject({ positiveCount: repeated ? 0 : 1, negativeCount: 1 });
    if (oldReview !== null) expect(core.stack.judgmentReviews.targetReadable(oldReview.opportunityId)).toBe(false);
    const signals = new JudgmentSignals(core.stack.sourceEvidence, core.stack.judgmentStandards, new SqliteCognitionJudgmentSignalStore(core.stack.db));
    expect(signals.presentationHold(standard.revisionId)).toBe(true);
    expect(
      signals.canonicalDirectSignalCount({
        evidenceSpanIds: [old.evidenceSpanId],
        normativeText: standard.normativeText,
        payloadDigest: standard.payloadDigest,
        temporalValidity: standard.temporalValidity,
      }),
    ).toBe(0);
    expect(core.stack.runFeedback.record(command)).toEqual(corrected);
    expect(core.stack.db.get('SELECT count(*) AS count FROM cg_user_reference_facts WHERE user_evidence_span_id = ?', old.evidenceSpanId)).toEqual({
      count: 2,
    });
    expect(core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [old.evidenceSpanId] }).spans[0]?.quote).toBe(
      command.text,
    );
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    await core.close();
    cores.splice(cores.indexOf(core), 1);
    const restarted = await start({ dataDir, uiDir: join(dataDir, '..', 'ui'), platform, port: await freePort(), autoOpen: false, ...ISOLATED_AGENT_PROBES });
    cores.push(restarted);
    expect(restarted.stack.agentRuntime.findRun(run.runId)?.revision).toBe(corrected.runRevision + 1);
    expect(restarted.stack.runFeedback.record(command)).toEqual({ ...corrected, runRevision: corrected.runRevision + 1 });
    expect(restarted.stack.db.get('SELECT * FROM cg_judgment_signals WHERE signal_id = ?', signalId)).toEqual(legacy);
  });
});
