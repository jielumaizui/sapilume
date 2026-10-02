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

test('approves a retry cap from real CG failures in the browser and uses it on the next command', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p4-retry-browser-'));
  const originalNow = Date.now;
  let nowMs = originalNow();
  Date.now = () => nowMs;
  const platform = new FakePlatformAdapter(root);
  let core: Awaited<ReturnType<typeof startCore>> | null = null;
  try {
    const running = await startCore({
      dataDir: root,
      uiDir: resolve('apps/control-center/dist'),
      port: await freePort(),
      platform,
      autoOpen: false,
      ...ISOLATED_AGENT_PROBES,
      modelTransport: async (_url, init) => {
        const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
        const input = JSON.parse(body.messages[1]!.content) as { spans: Array<{ spanId: string; sourceRevisionId: string; text: string }> };
        const span = input.spans[0];
        if (span === undefined) throw new Error('real CG request lacked an input span');
        if (span.text.includes('persistent transport failure')) return new Response('', { status: 503 });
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
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    core = running;
    running.stack.userControl.acknowledgeBookmark();
    running.stack.userControl.completeOnboarding('en');
    const userId = running.stack.userControl.getState().userId;
    const connection = running.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('isolated Codex registration missing');
    const profile = await running.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId: 'p4-browser-retry-model',
      credential: { action: 'clear' },
      limits: { kind: 'LLM', inputBudgetTokens: 8192, outputBudgetTokens: 1024, timeoutMs: 5000 },
    });
    await running.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
    const active = await running.stack.modelProfiles.activateModelProfile({
      role: 'LLM',
      profileId: profile.profileId,
      expectedGeneration: profile.generation,
    });
    running.stack.dataLifecycle.grantUse({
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
    const runs = Array.from(
      { length: 3 },
      (_, group) =>
        running.stack.agentRuntime.ensureNativeRun({
          turnId: `browser-retry-turn-${group}`,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'browser-retry-installation',
          agentSessionGeneration: 1,
          nativeSessionId: `browser-retry-session-${group}`,
          nativeTurnId: `browser-retry-turn-${group}`,
        }).record,
    );
    const sources: string[] = [];
    const waitForCommand = async (key: string, finalResult: 'FAILED' | 'SAVED') => {
      await expect
        .poll(
          async () => {
            const receipt = running.stack.commandRouter.browserCommandReceipt(key);
            if (receipt === null || receipt.finalResult !== null) return receipt?.finalResult;
            if (running.stack.cognition.commandView(receipt.operationId)?.state === 'retry_pending') nowMs += 60_000;
            await running.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
            return running.stack.commandRouter.browserCommandReceipt(key)?.finalResult;
          },
          { intervals: [10] },
        )
        .toBe(finalResult);
    };
    for (let index = 0; index < 13; index += 1) {
      nowMs += 1_000;
      const failure = (index >= 4 && index < 8) || index === 12;
      const source = running.stack.runFeedback.record({
        userId,
        runId: runs[index < 4 ? 0 : index < 8 ? 1 : 2]!.runId,
        exposureId: null,
        commandId: randomUUID(),
        text: failure ? `Use persistent transport failure ${index}.` : `Use successful input ${index}.`,
      });
      sources.push(source.sourceId);
      await expect
        .poll(async () => {
          await running.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
          return running.stack.readModelStatus.status('sources').readiness;
        })
        .toBe('CURRENT');
      const key = `browser-retry-input-${index}`;
      await running.stack.commandRouter.submitBrowserCommand({
        kind: 'REMEMBER',
        commandText: `Remember browser retry input ${index}.`,
        callerIdempotencyKey: key,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
      });
      await waitForCommand(key, failure ? 'FAILED' : 'SAVED');
    }
    running.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = running.stack.evolution.summary().programmeId;
    if (programmeId === null) throw new Error('improvement programme missing');
    for (const sourceId of sources)
      running.stack.dataLifecycle.grantUse({
        useKind: 'EVOLUTION_ANALYSIS',
        userId,
        scope: exactDataUseScope({ operation: programmeId, source: sourceId }),
      });
    const opened = await openControlCenter({ runtimeRoot: root }, platform);
    const url = new URL(opened.openUrl);
    url.pathname = '/improvements';
    await page.goto(url.href);
    await page.getByRole('button', { name: 'Candidates and evaluations' }).click();
    await page.getByRole('button', { name: 'View evaluation · Passed evaluation' }).click();
    await expect(page.getByRole('heading', { name: 'Failure retry evidence comparison · Passed evaluation' })).toBeVisible();
    await expect(page.getByText('Interpretation retry limit after failure (including first): 2')).toBeVisible();
    await page.getByRole('button', { name: 'Approve for future Runs' }).click();
    await expect.poll(() => running.stack.evolution.overview().policy?.state).toBe('ACTIVE');
    const liveSource = running.stack.runFeedback.record({
      userId,
      runId: runs[2]!.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: 'Use persistent transport failure after approval.',
    });
    const liveKey = 'browser-retry-live';
    const live = await running.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: 'Remember approved retry policy.',
      callerIdempotencyKey: liveKey,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [liveSource.evidenceSpanId] },
    });
    await waitForCommand(liveKey, 'FAILED');
    expect(running.stack.db.get('SELECT COUNT(*) AS count FROM cg_model_calls WHERE operation_id = ?', live.operationId)).toEqual({ count: 2 });
    expect(running.stack.db.get('SELECT COUNT(*) AS count FROM cg_model_attempt_facts WHERE operation_id = ?', live.operationId)).toEqual({ count: 6 });
  } finally {
    try {
      await core?.close();
    } finally {
      Date.now = originalNow;
      rmSync(root, { recursive: true, force: true });
    }
  }
});
