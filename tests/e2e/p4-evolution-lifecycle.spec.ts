import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import { startCore } from '../../apps/core/dist/composition/root.js';
import { selectContextLines } from '../../apps/core/dist/modules/context/context-policy-selection.js';
import { exactDataUseScope } from '../../apps/core/dist/modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../apps/core/dist/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../apps/core/dist/platform/platform-adapter.js';
import { ISOLATED_AGENT_PROBES } from '../../apps/core/src/test-support/isolated-agent-probes.mjs';
import { freePort } from './process-message';

const UI_BUILD = resolve('apps/control-center/dist');

test('judges and approves a real Context candidate in the browser, then the next Run uses it', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p4-browser-lifecycle-'));
  const platform = new FakePlatformAdapter(root);
  const core = await startCore({
    dataDir: root,
    uiDir: UI_BUILD,
    port: await freePort(),
    platform,
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
    modelTransport: async (_url, init) => {
      const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
      const request = JSON.parse(body.messages[1]!.content) as {
        spans: Array<{ spanId: string; sourceRevisionId: string; text: string }>;
      };
      const span = request.spans[0]!;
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
                      rationaleSummary: 'synthetic evidence-bound result',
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
    },
  });
  try {
    core.stack.userControl.acknowledgeBookmark();
    core.stack.userControl.completeOnboarding('en');
    const userId = core.stack.userControl.getState().userId;
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('isolated Codex registration missing');
    const profile = await core.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId: 'p4-browser-model',
      credential: { action: 'clear' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
    });
    await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
    const active = await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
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
      turnId: 'p4-browser-seed',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p4-browser',
      agentSessionGeneration: 1,
      nativeSessionId: 'p4-browser-seed-session',
      nativeTurnId: 'p4-browser-seed',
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
        callerIdempotencyKey: `p4-browser-cognition-${index}`,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
      });
      expect(result.finalResult).toBe('SAVED');
      await expect
        .poll(async () => {
          await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
          return core.stack.cognitionLexicalIndex.projectionStatus().readiness;
        })
        .toBe('CURRENT');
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
    for (let index = 0; index < 12; index += 1) {
      const turnId = `p4-browser-turn-${index}`;
      const delivery = await core.stack.agentRuntime.requestContextForRun(
        {
          turnId,
          nativeTurnId: turnId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'p4-browser',
          agentSessionGeneration: 1,
          nativeSessionId: `p4-browser-session-${Math.floor(index / 4)}`,
          userId,
          contextPermissionGeneration: contextGrant.generation,
          deletionGenerationObserved: 0,
          taskText: 'Blue deployment policy',
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
      if ('transient' in delivery || delivery.delivery.outcome !== 'PREPARED') throw new Error('real Context delivery failed');
      const pack = core.stack.db.get<{ pack_id: string; metadata_json: string }>(
        `SELECT pack.pack_id, frame.metadata_json FROM ct_context_packs AS pack
         JOIN ct_context_selection_frames AS frame ON frame.pack_id = pack.pack_id
         WHERE pack.run_id = ? ORDER BY pack.created_at_ms DESC LIMIT 1`,
        delivery.record.runId,
      );
      if (pack === undefined) throw new Error('real Context frame missing');
      const frame = JSON.parse(pack.metadata_json) as {
        candidates: Array<{ revisionId: string; lineChars: number; protected: boolean; selected: boolean }>;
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
      const irrelevant = baseline.selectedRevisionIds.find((id) => !candidate.selectedRevisionIds.includes(id));
      if (irrelevant === undefined) throw new Error('real Context frame has no budget contrast');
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
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED' });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_signals WHERE programme_id = ?', programmeId)).toEqual({ count: 12 });
    const evaluation = core.stack.db.get<{ evaluation_id: string; candidate_id: string }>(
      `SELECT evaluation_id, candidate_id FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE'`,
      programmeId,
    );
    if (evaluation === undefined) throw new Error('frozen evaluation missing');
    await expect
      .poll(async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
        return core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)?.state;
      })
      .toBe('AWAITING_JUDGMENT');
    const opened = await openControlCenter({ runtimeRoot: root }, platform);
    const url = new URL(opened.openUrl);
    url.pathname = '/improvements';
    await page.goto(url.href);
    await expect(page.getByRole('heading', { name: 'Improvement programme' })).toBeVisible();
    const nudge = page.getByText('An improvement based on authorized facts is ready to review.');
    await expect(nudge).toBeVisible();
    await nudge.scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: 'Too frequent · Use for this improvement programme' }).click();
    await expect
      .poll(() => core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations WHERE feedback_ref IS NOT NULL')?.count)
      .toBe(1);
    await expect(page.getByRole('button', { name: 'Too frequent · Use for this improvement programme' })).toHaveCount(0);
    // A second eligible suggestion isolates the page's presentation identity from the first feedback.
    const secondCandidateId = randomUUID();
    const secondEvaluationId = randomUUID();
    core.stack.db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json,
         payload_digest, training_evaluation_id, prediction_json, rationale_code, binding_json,
         producer_version, created_at_ms, proposal_expires_at_ms)
       SELECT ?, programme_id, candidate_id, target, bundle_json, payload_digest, ?, prediction_json,
              rationale_code, binding_json, producer_version, ?, proposal_expires_at_ms
       FROM ev_candidates WHERE candidate_id = ?`,
      secondCandidateId,
      secondEvaluationId,
      Date.now() - 1,
      evaluation.candidate_id,
    );
    core.stack.db.run(
      `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id,
         baseline_candidate_id, state, result_json, metric_version, revision, validity_generation,
         valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json,
         input_validity_json, created_at_ms, updated_at_ms)
       SELECT ?, programme_id, mode, intent, target, ?, baseline_candidate_id, 'PASS', result_json,
              metric_version, revision, validity_generation, valid_until_ms, restore_epoch,
              activation_precondition_json, execution_binding_json, input_validity_json, ?, ?
       FROM ev_evaluations WHERE evaluation_id = ?`,
      secondEvaluationId,
      secondCandidateId,
      Date.now() - 1,
      Date.now() - 1,
      evaluation.evaluation_id,
    );
    core.stack.db.run('UPDATE ev_nudge_presentations SET presented_at_ms = ? WHERE candidate_id = ?', Date.now() - 15 * 86_400_000, evaluation.candidate_id);
    expect(core.stack.evolution.eligibleNudge(Date.now())).toMatchObject({ candidateId: secondCandidateId, mode: 'NORMAL' });
    await page.getByRole('combobox', { name: 'Improvement prompt limit' }).selectOption('QUIET');
    await page.getByRole('button', { name: 'Save prompt limit' }).click();
    await expect.poll(() => core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations')?.count).toBe(2);
    const secondPresentation = core.stack.db.get<{ candidateId: string; mode: 'NORMAL' | 'QUIET'; feedbackRef: string | null }>(
      `SELECT candidate_id AS candidateId, mode, feedback_ref AS feedbackRef
       FROM ev_nudge_presentations ORDER BY presented_at_ms DESC LIMIT 1`,
    );
    expect(secondPresentation).toMatchObject({ candidateId: secondCandidateId, feedbackRef: null });
    const secondFeedbackLabel =
      secondPresentation!.mode === 'QUIET'
        ? 'I missed a prompt I needed · Use for this improvement programme'
        : 'Too frequent · Use for this improvement programme';
    await expect(page.getByRole('button', { name: secondFeedbackLabel })).toBeVisible();
    await page.getByRole('button', { name: secondFeedbackLabel }).click();
    await expect
      .poll(() => core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations WHERE feedback_ref IS NOT NULL')?.count)
      .toBe(2);
    await page.getByRole('button', { name: 'Candidates and evaluations' }).click();
    await page
      .getByRole('listitem')
      .filter({ hasText: evaluation.evaluation_id })
      .getByRole('button', { name: /View evaluation/u })
      .click();
    await expect(page.getByRole('heading', { name: 'Independent blind judgment · Awaiting judgment' })).toBeVisible();
    await expect(page.getByText('Candidate was A')).toHaveCount(0);
    await expect(page.getByText('Candidate was B')).toHaveCount(0);
    const firstUnit = core.stack.db.get<{ unit_id: string }>(
      'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal LIMIT 1',
      evaluation.evaluation_id,
    );
    if (firstUnit === undefined) throw new Error('first evaluation unit missing');
    await page.locator('article').first().getByRole('combobox', { name: 'Your judgment' }).selectOption('TIE');
    await page.locator('article').first().getByRole('button', { name: 'Save judgment' }).click();
    await expect
      .poll(
        () =>
          core.stack.db.get<{ count: number }>(
            'SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND judgment_ref IS NOT NULL',
            evaluation.evaluation_id,
          )?.count,
      )
      .toBe(1);
    for (const unit of core.stack.db.all<{ unit_id: string }>(
      'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal LIMIT 11 OFFSET 1',
      evaluation.evaluation_id,
    )) {
      const revision = core.stack.db.get<{ revision: number }>(
        'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
        evaluation.evaluation_id,
      )?.revision;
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
    expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation.evaluation_id)?.state).toBe('PASS');
    await page.reload();
    await page.getByRole('button', { name: 'Candidates and evaluations' }).click();
    await page
      .getByRole('listitem')
      .filter({ hasText: evaluation.evaluation_id })
      .getByRole('button', { name: /View evaluation/u })
      .click();
    await expect(page.getByRole('button', { name: 'Approve for future Runs' })).toBeVisible();
    await page.getByRole('button', { name: 'Approve for future Runs' }).click();
    await expect
      .poll(
        () =>
          core.stack.db.get<{ state: string; active_candidate_id: string | null }>(
            'SELECT state, active_candidate_id FROM ev_policy_state WHERE programme_id = ?',
            programmeId,
          )?.active_candidate_id,
      )
      .toBe(evaluation.candidate_id);
    const next = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId: 'p4-browser-learned-turn',
        nativeTurnId: 'p4-browser-learned-turn',
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p4-browser',
        agentSessionGeneration: 1,
        nativeSessionId: 'p4-browser-learned-session',
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: 'Blue deployment policy',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(next.record.policyCandidateId).toBe(evaluation.candidate_id);
    expect(next.delivery.outcome).toBe('PREPARED');
    await page.getByRole('button', { name: 'Findings' }).click();
    await page.getByRole('button', { name: 'Stop improvements' }).click();
    await expect(page.getByText('Off', { exact: true })).toBeVisible();
    expect(core.stack.evolution.activeContextPolicy(Date.now())).toBeNull();
    await page.getByRole('button', { name: 'Enable local analysis' }).click();
    await expect(page.getByText('On', { exact: true })).toBeVisible();
    expect(core.stack.evolution.overview().policy?.state).toBe('BASELINE');
    const resumedProgrammeRun = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId: 'p4-browser-after-programme-restart',
        nativeTurnId: 'p4-browser-after-programme-restart',
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'p4-browser',
        agentSessionGeneration: 1,
        nativeSessionId: 'p4-browser-after-programme-restart',
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: 'Blue deployment policy',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(resumedProgrammeRun.record.policyCandidateId).toBeNull();
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});
