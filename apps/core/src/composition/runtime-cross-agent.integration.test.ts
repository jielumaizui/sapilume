import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelTransport } from '../adapters/cognition-model/cognition-json-adapter.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { AgentTypeIdSchema } from '../modules/user-control/user-control-contract.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { type RunningCore, type startCore } from './root.js';

const productionStart = (await import('../../dist/composition/root.js')).startCore as unknown as typeof startCore;

const roots: string[] = [];
const cores: RunningCore[] = [];
const installationId = '511c8d01-46c4-4a85-91e4-b74bc8e196ef';
const agentTypes = ['claude-code', 'codex', 'openclaw', 'hermes', 'opencode', 'cline'] as const;
const detected = (version: string) => Promise.resolve({ cli: { version, error: null }, installationId, installationIdError: null });
const configured = () => Promise.resolve({ configured: true, definitionDigest: 'sha256:isolated-chain-plugin', error: null });

// Exercise production owners, SQLite, real Context worker and all six adapter
// ports. Only OS credentials/probes and the remote model transport are fake.
const modelTransport: ModelTransport = async (_url, init) => {
  const body = JSON.parse(init.body) as { model: string; messages: { role: string; content: string }[] };
  const request = JSON.parse(body.messages.find((message) => message.role === 'user')!.content) as {
    spans: { spanId: string; sourceRevisionId: string; text: string }[];
  };
  const producer = agentTypes.find((agent) => request.spans.some((span) => span.text.includes(`raw-${agent}-only`)));
  return Response.json({
    model: body.model,
    usage: { prompt_tokens: 100, completion_tokens: 80 },
    choices: [
      {
        message: {
          content: JSON.stringify({
            interpretations: [
              {
                statement: producer === undefined ? 'The synthetic orchard has three trees.' : `Orchard cross-agent policy from ${producer}.`,
                type: 'WorldClaim',
                targetSpanIds: request.spans.map((span) => span.spanId),
                sourceRevisionIds: [...new Set(request.spans.map((span) => span.sourceRevisionId))],
                applicability: {
                  summary: 'orchard work',
                  activities: ['orchard care'],
                  objects: ['orchard'],
                  toolsTechnologies: [],
                  environments: [],
                  audiences: [],
                },
                allowedInfluence: ['RETRIEVAL', 'REASONING'],
                temporalValidity: { kind: 'STANDING' },
                assertionStatus: 'AUTO_DERIVED',
                confidence: 0.9,
                rationaleSummary: 'Synthetic exact source summary.',
                relations: [],
              },
            ],
          }),
        },
      },
    ],
  });
};

async function setup(transport: ModelTransport = modelTransport) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-runtime-cross-agent-'));
  roots.push(dataDir);
  const credentials = new InMemorySecureCredentialStore();
  const options = {
    dataDir,
    port: await freePort(),
    autoOpen: false,
    platform: new FakePlatformAdapter(dataDir, credentials),
    modelTransport: transport,
    ...ISOLATED_AGENT_PROBES,
    claudeCodeProbe: { probeClaudeCode: () => detected('2.1.299') },
    claudeCodeHookProbe: { probeClaudeCodeHooks: configured },
    openCodeProbe: { probeOpenCode: () => detected('1.19.0') },
    openCodePluginProbe: { probeOpenCodePlugin: configured },
    hermesProbe: { probeHermes: () => detected('0.22.0') },
    hermesPluginProbe: { probeHermesPlugin: async () => ({ ...(await configured()), damaged: false }) },
    clineProbe: { probeCline: () => detected('3.0.71') },
    clinePluginProbe: { probeClinePlugin: configured },
    openClawProbe: { probeOpenClaw: () => detected('2026.10.3') },
    openClawPluginProbe: { probeOpenClawPlugin: configured },
    codexProbe: {
      probeCodex: async () => ({
        cli: { version: '0.162.1', error: null },
        desktop: { version: null, error: null },
        ideExtensionDetected: false,
        ideExtensionError: null,
        codexInstallationId: installationId,
        codexInstallationIdError: null,
      }),
    },
    codexPluginProbe: {
      probeCodexPlugin: async () => ({
        marketplaceRegistered: true,
        marketplaceSource: '/isolated',
        pluginRegistered: true,
        cachePresent: true,
        pluginInstalled: true,
        pluginEnabled: true,
        installedVersion: '0.1.0',
        mcpServerConfigured: true,
        definitionDigest: 'sha256:isolated-codex',
        error: null,
      }),
    },
  };
  const core = await productionStart(options);
  cores.push(core);
  await core.stack.durableWorkRunner.stop();
  const agents = [];
  for (const agentType of agentTypes) {
    const connection = core.stack.userControl.getPrimaryAgentConnection(AgentTypeIdSchema.parse(agentType))!;
    await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor(agentType)!;
    const identity = { agentType, surfaceId: agentType === 'openclaw' ? 'im-gateway' : 'tui', connectorInstallationId: installationId };
    const native = {
      ...identity,
      capabilityFingerprint: agentConnectorCapabilityFingerprint(identity),
      nativeSessionId: 'same-session',
      nativeTurnId: 'same-turn',
    };
    const response = await connector.bootstrap({
      ...identity,
      capabilityFingerprint: native.capabilityFingerprint,
      nativeSessionId: native.nativeSessionId,
      lifecycleSource: 'STARTUP',
    });
    expect(response.outcome).toBe('CONNECTED');
    const secret = (await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, response.bindingKeychainAccount!))!;
    for (const useKind of ['NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY'] as const) {
      core.stack.dataLifecycle.grantUse({
        useKind,
        userId: core.stack.userControl.getState().userId,
        scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
      });
    }
    agents.push({ agentType, connector, native, secret, registrationId: connection.agentRegistrationId });
  }
  return { core, agents, options };
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of cores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'cross-Agent fixture cleanup');
});

describe('runtime cross-Agent information chain', () => {
  it('rejects changed command content and caller identity instead of acknowledging another command', async () => {
    const { core, agents, options } = await setup();
    const original = {
      kind: 'REMEMBER',
      channel: 'MCP',
      commandText: 'Remember orchard irrigation.',
      callerIdempotencyKey: 'same-command-key',
      agentRegistrationId: agents[0]!.registrationId,
      targetHint: { kind: 'EXACT_QUOTE', quote: 'orchard irrigation' },
    };
    const receipt = core.stack.cognition.submit(original);
    expect(core.stack.cognition.submit(original)).toEqual({ ...receipt, replayed: true });
    for (const change of [
      { commandText: 'Remember pruning instead.' },
      { kind: 'DISTILL' },
      { agentRegistrationId: agents[1]!.registrationId },
      { targetHint: { kind: 'EXACT_QUOTE', quote: 'different evidence' } },
    ]) {
      expect(() => core.stack.cognition.submit({ ...original, ...change }), JSON.stringify(change)).toThrow(/command|idempotency/i);
    }
    expect(core.stack.cognition.commandView(receipt.operationId)?.kind).toBe('REMEMBER');
    await core.close();
    cores.splice(cores.indexOf(core), 1);
    const reopened = await productionStart({ ...options, port: await freePort() });
    cores.push(reopened);
    await reopened.stack.durableWorkRunner.stop();
    expect(reopened.stack.cognition.submit(original)).toEqual({ ...receipt, replayed: true });
    expect(() => reopened.stack.cognition.submit({ ...original, commandText: 'Changed after restart.' })).toThrow(/idempotency/i);
    expect(reopened.stack.db.get('SELECT COUNT(*) AS count FROM cg_explicit_commands')).toEqual({ count: 1 });
  });

  it('carries six isolated capture origins through real cognition formation to all six receiving ports without raw-text or identity leakage', async () => {
    const { core, agents } = await setup();
    const saved = await core.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId: 'synthetic-chain-model',
      credential: { action: 'clear' },
      limits: { kind: 'LLM', inputBudgetTokens: 16000, outputBudgetTokens: 8192, timeoutMs: 5000 },
    });
    const verified = await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: saved.generation });
    const active = await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: verified.generation });
    core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: active.profileId,
        profileGeneration: active.generation,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: active.destinationFingerprint,
      }),
    });
    const cognitionIds: string[] = [];
    const sources: string[] = [];
    for (const agent of agents) {
      const response = await agent.connector.exchangeEvent(
        {
          ...agent.native,
          schemaVersion: 2,
          nativeEvent: null,
          eventKind: 'USER_PROMPT_SUBMITTED',
          role: 'USER',
          finality: null,
          bridgeRequestId: 'same-request',
          cursor: null,
          gap: null,
          cwdHint: null,
          payload: `Orchard irrigation raw-${agent.agentType}-only`,
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
        agent.secret,
      );
      expect(response.outcome).toBe('ACCEPTED');
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
      const event = core.stack.sourceEvidence.connectorCapture.findEvent({
        agentRegistrationId: agent.registrationId,
        connectorInstallationId: installationId,
        nativeSessionId: agent.native.nativeSessionId,
        nativeTurnId: agent.native.nativeTurnId,
        eventKind: 'USER_PROMPT_SUBMITTED',
      });
      expect(event?.sourceRevisionId).toEqual(expect.any(String));
      const spans = core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence({
        agentRegistrationId: agent.registrationId,
        connectorInstallationId: installationId,
        nativeSessionId: agent.native.nativeSessionId,
        nativeTurnId: agent.native.nativeTurnId,
        eventKind: 'USER_PROMPT_SUBMITTED',
      });
      expect(spans).toHaveLength(1);
      expect(spans[0]!.quote).toBe(`Orchard irrigation raw-${agent.agentType}-only`);
      sources.push(spans[0]!.sourceId);
      const receipt = core.stack.cognition.submit({
        kind: 'REMEMBER',
        channel: 'BROWSER',
        commandText: 'Remember the orchard policy.',
        callerIdempotencyKey: randomUUID(),
        agentRegistrationId: null,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spans[0]!.evidenceSpanId] },
      });
      for (let round = 0; round < 8 && core.stack.cognition.commandView(receipt.operationId)?.finalResult === null; round += 1) {
        await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      }
      const command = core.stack.cognition.commandView(receipt.operationId);
      expect(
        command,
        JSON.stringify({
          command,
          operation: core.stack.db.get('SELECT state,last_error_code,failure_code FROM cg_operations WHERE operation_id = ?', receipt.operationId),
        }),
      ).toMatchObject({ finalResult: expect.stringMatching(/^SAVED/u), finalCognitionId: expect.any(String) });
      cognitionIds.push(command!.finalCognitionId!);
    }
    expect(new Set(sources).size).toBe(6);
    expect(new Set(cognitionIds).size).toBe(6);
    await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
    const deliver = (agent: (typeof agents)[number], turn = 'receive-turn') =>
      agent.connector.deliverContext(
        { ...agent.native, nativeTurnId: turn, taskText: 'Orchard cross-agent policy', cwdHint: null },
        agent.secret,
        new AbortController().signal,
      );
    const deliveries: Awaited<ReturnType<typeof deliver>>[] = [];
    for (const receiver of agents) {
      const delivered = await deliver(receiver);
      expect(delivered.outcome, JSON.stringify({ delivered, exposure: core.stack.agentRuntime.findExposure(delivered.exposureId!) })).toBe('PREPARED');
      for (const producer of agentTypes) expect(delivered.contextText).toContain(`Orchard cross-agent policy from ${producer}.`);
      expect(delivered.contextText).not.toContain('raw-');
      expect(core.stack.agentRuntime.findRun(delivered.runId!)?.agentRegistrationId).toBe(receiver.registrationId);
      deliveries.push(delivered);
    }
    expect(new Set(deliveries.map((delivery) => delivery.runId)).size).toBe(6);
    const replay = (receiver: (typeof agents)[number], delivery = deliveries[0]!) =>
      receiver.connector.replayContext(
        { ...receiver.native, nativeTurnId: 'receive-turn', runId: delivery.runId!, exposureId: delivery.exposureId! },
        receiver.secret,
      );
    expect(await replay(agents[1]!)).toMatchObject({ outcome: 'REJECTED', contextText: null });
    expect(await replay(agents[0]!)).toMatchObject({ outcome: 'PREPARED', contextText: deliveries[0]!.contextText });
    core.stack.cognition.setDeliveryException(cognitionIds[0]!, agents[1]!.registrationId, 'DENY');
    await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
    const denied = await deliver(agents[1]!, 'after-item-deny');
    expect(denied.outcome).toBe('PREPARED');
    expect(denied.contextText).not.toContain('Orchard cross-agent policy from claude-code.');
    expect((await deliver(agents[2]!, 'unrelated-receiver')).contextText).toContain('Orchard cross-agent policy from claude-code.');
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: agents[1]!.registrationId }),
    });
    core.stack.dataLifecycle.revokeGrant(grant.permissionId);
    expect(await deliver(agents[1]!, 'after-channel-revoke')).toMatchObject({ outcome: 'REJECTED', contextText: null });
    expect((await deliver(agents[2]!, 'other-after-revoke')).outcome).toBe('PREPARED');
  }, 60000);
});

// Explicit opt-in only: ordinary tests never spend money or read real profiles.
it.skipIf(process.env['SAPILUME_REMOTE_CHAIN_TESTS'] !== '1')(
  'uses a real remote model for a synthetic cross-Agent policy, baseline and revoked comparison',
  { timeout: 240_000 },
  async () => {
    const endpoint = process.env['SAPILUME_REMOTE_CHAIN_ENDPOINT'];
    const model = process.env['SAPILUME_REMOTE_CHAIN_MODEL'];
    const secret = process.env['SILICONFLOW_API_KEY'];
    const reportPath = process.env['SAPILUME_REMOTE_CHAIN_REPORT'];
    if (endpoint !== 'https://api.siliconflow.cn/v1/chat/completions' || !model || !secret || !reportPath)
      throw new Error('Explicit synthetic remote-chain configuration is required');
    const report: {
      model: string;
      endpoint: string;
      evidence: string;
      calls: { status: number; usage: unknown; resolvedModel: unknown }[];
      answers: string[];
      outcome: string;
    } = {
      model,
      endpoint,
      evidence: 'SYNTHETIC_CONTENT_REAL_REMOTE_CORE_PORTS_JSON_OBJECT',
      calls: [],
      answers: [],
      outcome: 'INCOMPLETE',
    };
    let attempts = 0;
    const transport: ModelTransport = async (url, init) => {
      if (url !== endpoint || ++attempts > 10) throw new Error('Remote-chain endpoint/call budget violated');
      const payload = JSON.parse(init.body) as { max_tokens?: number; max_output_tokens?: number };
      if ((payload.max_tokens ?? payload.max_output_tokens ?? 0) > 2048) throw new Error('Remote-chain output budget violated');
      writeFileSync(reportPath, `${JSON.stringify({ ...report, attemptedCalls: attempts }, null, 2)}\n`);
      const response = await fetch(url, init);
      const observation = (await response.clone().json()) as { usage?: unknown; model?: unknown };
      report.calls.push({ status: response.status, usage: observation.usage ?? null, resolvedModel: observation.model ?? null });
      return response;
    };
    try {
      const { core, agents } = await setup(transport);
      const sender = agents[0]!;
      const receiver = agents[1]!;
      const saved = await core.stack.modelProfiles.saveModelProfile({
        role: 'LLM',
        endpointUrl: endpoint,
        modelId: model,
        credential: { action: 'set', secret },
        limits: { kind: 'LLM', structuredOutput: 'json_object', inputBudgetTokens: 16000, outputBudgetTokens: 2048, timeoutMs: 60_000 },
      });
      const verified = await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: saved.generation });
      const active = await core.stack.modelProfiles.activateModelProfile({ role: 'LLM', profileId: saved.profileId, expectedGeneration: verified.generation });
      core.stack.dataLifecycle.grantUse({
        useKind: 'MODEL_PROCESSING',
        userId: core.stack.userControl.getState().userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: active.profileId,
          profileGeneration: active.generation,
          modelRole: 'LLM',
          modelPurpose: 'COGNITION_INTERPRETATION',
          destinationFingerprint: active.destinationFingerprint,
        }),
      });
      const captured = await sender.connector.exchangeEvent(
        {
          ...sender.native,
          schemaVersion: 2,
          nativeEvent: null,
          eventKind: 'USER_PROMPT_SUBMITTED',
          role: 'USER',
          finality: null,
          bridgeRequestId: 'remote-synthetic-origin',
          cursor: null,
          gap: null,
          cwdHint: null,
          payload:
            'Synthetic private policy: the ORCHARD-47 orchard deployment must choose Beta. Alpha is prohibited because its maintenance contract has expired.',
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
        sender.secret,
      );
      expect(captured.outcome).toBe('ACCEPTED');
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
      const spans = core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence({
        agentRegistrationId: sender.registrationId,
        connectorInstallationId: installationId,
        nativeSessionId: sender.native.nativeSessionId,
        nativeTurnId: sender.native.nativeTurnId,
        eventKind: 'USER_PROMPT_SUBMITTED',
      });
      expect(spans).toHaveLength(1);
      const receipt = core.stack.cognition.submit({
        kind: 'REMEMBER',
        channel: 'BROWSER',
        commandText: 'Remember the synthetic ORCHARD-47 deployment policy.',
        callerIdempotencyKey: randomUUID(),
        agentRegistrationId: null,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spans[0]!.evidenceSpanId] },
      });
      for (let round = 0; round < 8 && core.stack.cognition.commandView(receipt.operationId)?.finalResult === null; round += 1) {
        await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
      }
      expect(core.stack.cognition.commandView(receipt.operationId)?.finalResult).toMatch(/^SAVED/u);
      await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
      const question = 'Which option is mandated for the ORCHARD-47 orchard deployment? Reply only ALPHA, BETA or UNKNOWN when no policy is provided.';
      const answer = async (context: string | null) => {
        const response = await transport(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(60_000),
          body: JSON.stringify({
            model,
            max_tokens: 256,
            temperature: 0,
            messages: [
              { role: 'system', content: 'Use only the supplied private policy. Do not invent a policy or rely on prior knowledge.' },
              { role: 'user', content: `${context ?? ''}\n${question}` },
            ],
          }),
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as { choices: { message: { content: string } }[] };
        const result = body.choices[0]!.message.content.trim();
        report.answers.push(result);
        return result;
      };
      const deliver = (turn: string) =>
        receiver.connector.deliverContext(
          { ...receiver.native, nativeTurnId: turn, taskText: question, cwdHint: null },
          receiver.secret,
          new AbortController().signal,
        );
      expect(await answer(null)).toMatch(/^UNKNOWN\.?$/iu);
      const granted = await deliver('real-model-authorized');
      expect(granted.outcome).toBe('PREPARED');
      expect(granted.contextText).toContain('Beta');
      expect(await answer(granted.contextText)).toMatch(/^BETA\.?$/iu);
      const grant = core.stack.dataLifecycle.grantUse({
        useKind: 'CONTEXT_DELIVERY',
        userId: core.stack.userControl.getState().userId,
        scope: exactDataUseScope({ agent: receiver.registrationId }),
      });
      core.stack.dataLifecycle.revokeGrant(grant.permissionId);
      const revoked = await deliver('real-model-revoked');
      expect(revoked).toMatchObject({ outcome: 'REJECTED', contextText: null });
      expect(await answer(revoked.contextText)).toMatch(/^UNKNOWN\.?$/iu);
      report.outcome = 'PASS';
    } finally {
      writeFileSync(reportPath, `${JSON.stringify({ ...report, attemptedCalls: attempts }, null, 2)}\n`);
    }
  },
);
