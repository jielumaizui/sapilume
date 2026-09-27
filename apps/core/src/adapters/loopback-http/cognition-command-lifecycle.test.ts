import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';
import type { ModelTransport } from '../cognition-model/openai-compatible-adapter.js';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe('Cognition HTTP command lifetime', () => {
  it('returns PROCESSING at the interactive deadline while the same extraction request completes in the MODEL lane', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const signals: AbortSignal[] = [];
    const transport: ModelTransport = async (_url, init) => {
      const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
      const request = JSON.parse(body.messages[1]!.content) as {
        modelPurpose: string;
        spans: Array<{ spanId: string; sourceRevisionId: string }>;
      };
      const extraction = request.modelPurpose === 'JUDGMENT_STANDARD_EXTRACTION';
      if (extraction) {
        signals.push(init.signal);
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(init.signal.reason);
          init.signal.addEventListener('abort', abort, { once: true });
          void released.then(() => {
            init.signal.removeEventListener('abort', abort);
            resolve();
          });
        });
      }
      return new Response(
        JSON.stringify({
          model: body.model,
          usage: { prompt_tokens: 100, completion_tokens: 100 },
          choices: [
            {
              message: {
                content: JSON.stringify({
                  interpretations: [
                    {
                      statement: extraction ? 'Check maintenance history before choosing a production dependency.' : 'The synthetic orchard has three trees.',
                      type: extraction ? 'UserDecision' : 'OperationalLearning',
                      targetSpanIds: request.spans.map((span) => span.spanId),
                      sourceRevisionIds: [...new Set(request.spans.map((span) => span.sourceRevisionId))],
                      applicability: judgmentHttpPayload.applicability,
                      allowedInfluence: ['RETRIEVAL', 'REASONING', 'PLANNING'],
                      temporalValidity: { kind: 'STANDING' },
                      assertionStatus: 'AUTO_DERIVED',
                      confidence: 0.9,
                      rationaleSummary: 'The exact synthetic sources state this rule.',
                      relations: [],
                      ...(extraction
                        ? {
                            judgmentStandard: {
                              payload: judgmentHttpPayload,
                              authorEvidenceSpanId: request.spans[0]!.spanId,
                              applicabilityEvidenceSpanIds: [request.spans[0]!.spanId],
                            },
                          }
                        : {}),
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    };
    const { core, commandHeaders } = await startJudgmentHttpFixture(roots, cores, undefined, transport);
    const post = (path: string, body: unknown) =>
      loopbackHttp({
        port: core.port,
        path,
        method: 'POST',
        headers: commandHeaders,
        body: JSON.stringify(body),
      });
    try {
      const profile = await core.stack.modelProfiles.saveModelProfile({
        role: 'LLM',
        endpointUrl: 'https://models.example.test/v1/chat/completions',
        modelId: 'synthetic-slow-extraction',
        credential: { action: 'clear' },
        limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 4_096, timeoutMs: 60_000 },
      });
      await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
      await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
      const userId = core.stack.userControl.getState().userId;
      core.stack.dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: profile.profileId,
          profileGeneration: profile.generation,
          modelRole: 'LLM',
          modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
          destinationFingerprint: profile.destinationFingerprint,
        }),
      });
      expect(
        (
          await post('/api/v1/p5/settings', {
            p5Enabled: true,
            judgmentStandardFormationEnabled: true,
            expectedP5Revision: 0,
            expectedJudgmentStandardFormationRevision: 0,
          })
        ).status,
      ).toBe(200);
      const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!;
      const spanIds = Array.from({ length: 3 }, (_, index) => {
        const run = core.stack.agentRuntime.ensureNativeRun({
          turnId: `slow-extraction-${index}`,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'synthetic-installation',
          agentSessionGeneration: 1,
          nativeSessionId: `slow-session-${index}`,
          nativeTurnId: `slow-turn-${index}`,
        }).record;
        return core.stack.runFeedback.record({
          userId,
          runId: run.runId,
          exposureId: null,
          commandId: randomUUID(),
          text: `Check maintenance history before choosing a production dependency. Synthetic episode ${index}.`,
        }).evidenceSpanId;
      });
      const startedAt = performance.now();
      const response = await post('/api/v1/cognition-commands', {
        operation: 'DISTILL',
        commandText: 'Extract the decision standard from these exact USER episodes.',
        idempotencyKey: randomUUID(),
        evidenceRefs: spanIds,
        modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      });
      expect(response.status).toBe(200);
      const receipt = JSON.parse(response.body) as { outcome: string; operationId: string };
      expect(receipt.outcome).toBe('PROCESSING');
      expect(performance.now() - startedAt).toBeLessThan(10_000);
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      release();
      await vi.waitUntil(
        () => {
          const view = core.stack.cognition.commandView(receipt.operationId);
          return view !== null && view.finalResult !== null;
        },
        { timeout: 3_000 },
      );
      expect(core.stack.cognition.commandView(receipt.operationId)).toMatchObject({ finalResult: 'SAVED_WITH_LIMITS' });
      expect(core.stack.db.all('SELECT state, error_code FROM cg_model_attempt_facts WHERE operation_id = ?', receipt.operationId)).toEqual([
        { state: 'COMPLETED', error_code: null },
      ]);
      expect(
        core.stack.db.get(
          `SELECT COUNT(*) AS count FROM cg_judgment_standard_proposal_payloads
        WHERE proposal_id IN (SELECT proposal_id FROM cg_proposals WHERE operation_id = ?)`,
          receipt.operationId,
        ),
      ).toEqual({ count: 1 });
      expect(signals).toHaveLength(1);
    } finally {
      release();
    }
  }, 20_000);
});
