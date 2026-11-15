import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import { startCore } from '../../apps/core/dist/composition/root.js';
import { exactDataUseScope } from '../../apps/core/dist/modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../apps/core/dist/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../apps/core/dist/platform/platform-adapter.js';
import { ISOLATED_AGENT_PROBES } from '../../apps/core/src/test-support/isolated-agent-probes.mjs';
import { freePort } from './process-message';

test('a real Context Pack reaches Agent handoff, then only the mounted Run Inspector confirms rendering', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p5-decision-support-'));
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
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('isolated Codex registration missing');
    const userId = core.stack.userControl.getState().userId;
    expect(core.stack.p5Settings.read().decisionSupportEnabled).toBe(false);
    const settingsOpen = await openControlCenter({ runtimeRoot: root }, platform);
    const settingsUrl = new URL(settingsOpen.openUrl);
    settingsUrl.pathname = '/settings';
    await page.goto(settingsUrl.href);
    await page.getByRole('button', { name: 'Enable decision support', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Disable decision support', exact: true })).toBeVisible();
    expect(core.stack.p5Settings.read().decisionSupportEnabled).toBe(true);
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      decisionSupportEnabled: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 0,
      expectedDecisionSupportRevision: 1,
    });
    const created = core.stack.judgmentStandards.create({
      commandId: randomUUID(),
      normativeText: 'I check maintenance history and exit cost when choosing a production dependency.',
      payload: {
        trigger: {
          decisionDomain: 'production dependency',
          situationSummary: 'Choose a production dependency',
          requiredCues: ['maintenance history', 'exit cost'],
          excludedCues: [],
        },
        judgmentMoves: [{ kind: 'CHECK', prompt: 'Check the maintenance history', materiality: 'REQUIRED' }],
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
    await expect
      .poll(async () => {
        await core!.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
        return core!.stack.cognitionLexicalIndex.projectionStatus().readiness;
      })
      .toBe('CURRENT');
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const nativeTurnId = randomUUID();
    const connectorInstallationId = 'p5-03-browser';
    const nativeSessionId = randomUUID();
    const delivery = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId: nativeTurnId,
        nativeTurnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId,
        agentSessionGeneration: 1,
        nativeSessionId,
        userId,
        contextPermissionGeneration: grant.generation,
        deletionGenerationObserved: 0,
        conversationCaptureGeneration: 0,
        taskText: 'Should I choose production dependency Alpha or production dependency Beta? Check maintenance history and exit cost.',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    if ('transient' in delivery || delivery.delivery.outcome !== 'PREPARED') throw new Error(`real Context delivery failed: ${JSON.stringify(delivery)}`);
    const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', delivery.record.runId);
    if (pack === undefined) throw new Error('real Context Pack missing');
    const initial = core.stack.context.explain({ packId: pack.pack_id });
    expect(initial?.decisionSupport?.block?.content).toContain(created.normativeText);
    expect(initial?.decisionSupport?.frame.standards).toContainEqual(expect.objectContaining({ revisionId: created.revisionId }));
    expect(initial?.decisionSupport?.frame.missingConditions).toContainEqual(expect.objectContaining({ targetRevisionId: created.revisionId }));
    expect(initial?.decisionSupport?.presentation).toMatchObject({ packIncluded: true, handoffReported: false, renderConfirmed: false });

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
    expect(core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport?.presentation).toMatchObject({
      packIncluded: true,
      handoffReported: true,
      renderConfirmed: false,
    });

    const opened = await openControlCenter({ runtimeRoot: root }, platform);
    const url = new URL(opened.openUrl);
    url.pathname = `/agents`;
    url.search = `?tab=runs&inspect=agent-run&runId=${encodeURIComponent(delivery.record.runId)}`;
    await page.goto(url.href);
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByText('Context reference', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).not.toContainText('CONTEXT_COGNITION');
    await page.getByRole('button', { name: 'View exact Context basis', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Decision support', exact: true });
    await expect(panel).toContainText(created.normativeText);
    await expect(panel).toContainText('Missing condition');
    await expect(panel).toContainText('Choice or trade-off');
    await expect(panel).toContainText('Explicit decision situation');
    await expect(panel).toContainText('Established');
    await expect(panel).not.toContainText(/\b(?:DECISION|ELIGIBLE_EXPLICIT|ESTABLISHED)\b/u);
    await expect.poll(() => core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport?.presentation.renderConfirmed).toBe(true);
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_p5_render_receipts WHERE pack_id = ?', pack.pack_id)).toEqual({ count: 1 });

    await page.getByRole('button', { name: 'Record feedback' }).click();
    await page.getByLabel('Feedback text').fill('This rule you just showed is useful.');
    await page.getByRole('button', { name: 'Save to Sources and link to run' }).click();
    await expect(page.getByText('Explicit feedback linked to a judgment standard')).toBeVisible();
    await expect(page.getByText(created.normativeText, { exact: false }).last()).toBeVisible();
    await expect(page.getByRole('button', { name: 'View or correct judgment standard' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'View or delete feedback Source' })).toBeVisible();
    expect(
      core.stack.db.get<{ target_revision_id: string; kind: string; presentation_pack_id: string }>(
        `SELECT signal.target_revision_id, signal.kind, reference.presentation_pack_id
         FROM cg_judgment_signals AS signal
         JOIN cg_user_reference_facts AS reference ON reference.reference_id = signal.reference_id`,
      ),
    ).toEqual({ target_revision_id: created.revisionId, kind: 'REPORTS_USEFUL', presentation_pack_id: pack.pack_id });
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});
