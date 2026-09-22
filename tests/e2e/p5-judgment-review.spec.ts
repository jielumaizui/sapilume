import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import { startCore } from '../../apps/core/dist/composition/root.js';
import { CODEX_AGENT_TYPE } from '../../apps/core/dist/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../apps/core/dist/platform/platform-adapter.js';
import { ISOLATED_AGENT_PROBES } from '../../apps/core/src/test-support/isolated-agent-probes.mjs';
import { freePort } from './process-message';

test('an exact challenge reaches a safe Workshop card, then saves an answer before finding work', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p5-review-browser-'));
  const platform = new FakePlatformAdapter(root);
  const core = await startCore({
    dataDir: root,
    uiDir: resolve('apps/control-center/dist'),
    port: await freePort(),
    platform,
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  try {
    core.stack.userControl.acknowledgeBookmark();
    core.stack.userControl.completeOnboarding('en');
    const settingsOpen = await openControlCenter({ runtimeRoot: root }, platform);
    const settingsUrl = new URL(settingsOpen.openUrl);
    settingsUrl.pathname = '/settings';
    await page.goto(settingsUrl.href);
    await page.getByRole('button', { name: 'Enable proactive review' }).click();
    await expect(page.getByRole('button', { name: 'Disable proactive review' })).toBeVisible();
    expect(core.stack.p5Settings.read()).toMatchObject({ p5Enabled: true, proactiveReviewEnabled: true });
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      proactiveReviewEnabled: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 0,
      expectedProactiveReviewRevision: 1,
    });
    const standard = core.stack.judgmentStandards.create({
      commandId: randomUUID(),
      normativeText: 'I check maintenance history before selecting a production dependency.',
      payload: {
        trigger: { decisionDomain: 'dependency choice', situationSummary: 'Select a dependency', requiredCues: ['maintenance history'], excludedCues: [] },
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
      turnId: randomUUID(),
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'review-browser',
      agentSessionGeneration: 1,
      nativeSessionId: randomUUID(),
      nativeTurnId: randomUUID(),
    }).record;
    const feedback = core.stack.runFeedback.record({
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${standard.normativeText}”这条规则不适用`,
    });
    expect(feedback.judgmentAttribution?.kind).toBe('REJECTS_STANDARD');
    const opportunity = core.stack.judgmentReviews.list()[0]!;
    expect(opportunity.state).toBe('PENDING');
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ct_p5_review_render_receipts')).toEqual({ count: 0 });

    const workshopOpen = await openControlCenter({ runtimeRoot: root }, platform);
    const workshopUrl = new URL(workshopOpen.openUrl);
    workshopUrl.pathname = '/workshop';
    await page.goto(workshopUrl.href);
    const panel = page.getByRole('region', { name: 'Proactive review' });
    await expect(panel).toContainText(standard.normativeText);
    await expect.poll(() => core.stack.judgmentReviews.require(opportunity.opportunityId).state).toBe('OFFERED');
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ct_p5_review_render_receipts')).toEqual({ count: 1 });
    await panel.getByLabel('Your answer').fill('Missing: Independent counterexample');
    await panel.getByRole('button', { name: 'Save answer' }).click();
    await expect(panel.getByRole('status')).toContainText('Answer saved');
    const answered = core.stack.judgmentReviews.require(opportunity.opportunityId);
    expect(answered.answerEvidenceSpanId).toBeTruthy();
    expect(
      core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [answered.answerEvidenceSpanId!] }).spans[0]?.quote,
    ).toBe('Missing: Independent counterexample');
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    await expect
      .poll(() => core.stack.judgmentReviews.findingFor(opportunity.opportunityId))
      .toMatchObject({
        items: [{ kind: 'MISSING', requirementOrdinal: 0 }],
      });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_evidence_gaps WHERE target_kind = ?', 'REVIEW_FINDING_ITEM')).toEqual({ count: 1 });
    await panel.getByRole('button', { name: 'View finding' }).click();
    await expect(panel.getByLabel('Review findings')).toContainText('Missing evidence: Independent counterexample');
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});
