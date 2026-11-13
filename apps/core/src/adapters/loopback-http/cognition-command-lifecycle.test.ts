import type { ModelProfileView } from './contracts/user-control.js';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';
import type { ModelTransport } from '../cognition-model/cognition-json-adapter.js';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe('Cognition HTTP command lifetime', () => {
  it.each(
    (['OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const).flatMap((adapterKind) =>
      (['json_schema', 'json_object'] as const).map((structuredOutput) => ({ adapterKind, structuredOutput })),
    ),
  )(
    'saves, smokes, activates and completes extraction through HTTP ($adapterKind, $structuredOutput)',
    async ({ adapterKind, structuredOutput }) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const signals: AbortSignal[] = [];
      const transport: ModelTransport = async (_url, init) => {
        const body = JSON.parse(init.body) as {
          model: string;
          messages?: Array<{ role: string; content: string }>;
          input?: Array<{ role: string; content: string }>;
        };
        const request = JSON.parse((body.messages ?? body.input)!.find((message) => message.role === 'user')!.content) as {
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
        const completion = {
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
        };
        const content = completion.choices[0]!.message.content;
        return Response.json(
          adapterKind === 'OPENAI_COMPATIBLE'
            ? completion
            : adapterKind === 'OPENAI_RESPONSES'
              ? {
                  model: body.model,
                  status: 'completed',
                  output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content }] }],
                  usage: { input_tokens: 100, output_tokens: 100 },
                }
              : {
                  model: body.model,
                  type: 'message',
                  role: 'assistant',
                  stop_reason: 'end_turn',
                  content: [{ type: 'text', text: content }],
                  usage: { input_tokens: 100, output_tokens: 100 },
                },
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
        const saved = await loopbackHttp({
          port: core.port,
          path: '/api/v1/model-profiles/llm',
          method: 'PUT',
          headers: commandHeaders,
          body: JSON.stringify({
            endpointUrl: 'https://models.example.test/request',
            modelId: 'synthetic-slow-extraction',
            adapterKind,
            structuredOutput,
            credential: { action: 'clear' },
            inputBudgetTokens: 16000,
            outputBudgetTokens: 4096,
            timeoutMs: 60000,
          }),
        });
        expect(saved.status, saved.body).toBe(200);
        const profile = (JSON.parse(saved.body) as { profile: ModelProfileView }).profile;
        expect(profile).toMatchObject({ adapterKind, limits: { structuredOutput } });
        for (const action of ['smoke', 'activate']) {
          const response = await post('/api/v1/model-profiles/llm/' + action, { profileId: profile.profileId, expectedGeneration: profile.generation });
          expect(response.status, response.body).toBe(200);
          expect(JSON.parse(response.body).profile).toMatchObject({ adapterKind, state: action === 'smoke' ? 'verified' : 'active' });
        }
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
        const command = {
          operation: 'DISTILL',
          commandText: 'Extract the decision standard from these exact USER episodes.',
          idempotencyKey: randomUUID(),
          evidenceRefs: spanIds,
          modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
        };
        const response = await post('/api/v1/cognition-commands', command);
        expect(response.status).toBe(200);
        const receipt = JSON.parse(response.body) as { outcome: string; operationId: string };
        expect(receipt.outcome).toBe('PROCESSING');
        expect(performance.now() - startedAt).toBeLessThan(10_000);
        expect(signals).toHaveLength(1);
        expect(signals[0]!.aborted).toBe(false);
        const conflict = await post('/api/v1/cognition-commands', { ...command, commandText: 'A different instruction under the same key.' });
        expect(conflict.status, conflict.body).toBe(409);
        expect(conflict.body).toContain('COGNITION_COMMAND_IDEMPOTENCY_CONFLICT');
        expect(signals).toHaveLength(1);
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
    },
    20_000,
  );
});
