import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentConnectorCoreClient } from '@sapilume/agent-connector-bridge/core-client';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION } from '@sapilume/contracts/codex-connector-extension-contract';
import { it } from 'vitest';
import { CodexExtensionClient } from '../../../../codex-connector/dist/codex-extension-client.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { seedCognitionFixture } from '../../test-support/cognition-fixture.mjs';
import { freePort, loopbackHttp } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { SqliteCognitionRepository } from '../sqlite/cognition-repository.js';

it('preserves actual Codex binding, omitted-head command replay, missing target and typed conflict through the shared client', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-cognition-'));
  const platform = new FakePlatformAdapter(root);
  const installation = 'synthetic-codex';
  let core: RunningCore | undefined;
  try {
    core = await startCore({
      dataDir: root,
      publicWebTransport: {
        async request() {
          throw new Error('EXTERNAL_NETWORK_FORBIDDEN');
        },
      },
      modelTransport: async () => {
        throw new Error('REMOTE_MODEL_FORBIDDEN');
      },
      port: await freePort(),
      autoOpen: false,
      platform,
      ...ISOLATED_AGENT_PROBES,
      codexProbe: {
        probeCodex: async () => ({
          cli: { version: '0.147.0', error: null },
          desktop: { version: null, error: null },
          ideExtensionDetected: false,
          ideExtensionError: null,
          codexInstallationId: installation,
          codexInstallationIdError: null,
        }),
      },
      codexPluginProbe: {
        probeCodexPlugin: async () => ({
          marketplaceRegistered: true,
          marketplaceSource: '/synthetic-marketplace',
          pluginRegistered: true,
          cachePresent: true,
          pluginInstalled: true,
          pluginEnabled: true,
          installedVersion: '0.1.0',
          mcpServerConfigured: true,
          definitionDigest: 'sha256:synthetic-surr1',
          error: null,
        }),
      },
    });
    const registration = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    assert.ok(registration);
    await core.stack.agentGateway.rebindAgent(registration.agentRegistrationId);
    const credentials = (service: string, account: string) => platform.credentials.read(service, account);
    const client = await AgentConnectorCoreClient.connect({ dataDir: root, credentialReader: credentials });
    const identity = {
      agentType: 'codex',
      surfaceId: 'tui',
      connectorInstallationId: installation,
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
    };
    const boot = await client.bootstrap({ ...identity, nativeSessionId: 'synthetic-session', lifecycleSource: 'STARTUP' });
    if (boot.outcome !== 'CONNECTED') throw new Error('synthetic bootstrap failed');
    assert.ok(boot.bindingKeychainAccount);
    const secret = await credentials(AGENT_BINDING_CREDENTIAL_SERVICE, boot.bindingKeychainAccount);
    assert.ok(secret);
    const extension = await CodexExtensionClient.connect({ dataDir: root, credentialReader: credentials });
    // Inactive synthetic session exercises the real watch route without probing any user's process.
    assert.equal(
      (
        await extension.watchSessionEnd({
          connectorInstallationId: installation,
          nativeSessionId: 'absent-synthetic-session',
          hostProcess: { pid: 2147483646, startedAt: 'synthetic' },
        })
      ).outcome,
      'NO_ACTIVE_SESSION',
    );
    for (const useKind of ['NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY'] as const)
      core.stack.dataLifecycle.grantUse({
        useKind,
        userId: core.stack.userControl.getState().userId,
        scope: exactDataUseScope({ agent: registration.agentRegistrationId }),
      });
    const run = await client.observeRunBoundary(
      {
        ...identity,
        nativeSessionId: 'synthetic-session',
        nativeTurnId: 'synthetic-turn',
        boundary: 'START',
        eventId: 'synthetic-boundary',
        observedAtMs: Date.now(),
      },
      secret,
    );
    assert.equal(run.state, 'OPEN');
    assert.ok(run.runId);
    const basis = core.stack.runFeedback.record({
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      commandId: 'synthetic-feedback',
      exposureId: null,
      text: 'Synthetic statement needs correction.',
    });
    seedCognitionFixture({
      database: core.stack.db,
      repository: new SqliteCognitionRepository(core.stack.db, core.stack.readModelStore),
      cognitionId: 'synthetic-cognition',
      statement: 'Original synthetic statement',
      basisSpanRefs: [{ evidenceSpanId: basis.evidenceSpanId, sourceRevisionId: basis.sourceRevisionId, sourceId: basis.sourceId }],
    });
    const command = {
      connectorInstallationId: installation,
      operation: 'CORRECT',
      commandText: 'Synthetic correction',
      evidenceRefs: null,
      exactQuote: null,
      cognitionId: 'synthetic-cognition',
      cwdHint: null,
      idempotencyKey: 'synthetic-command-key',
      bridgeRequestId: 'synthetic-command',
    } as const;
    const expectConflictKeepsConnection = async (payload: unknown, code: string) => {
      const response = await loopbackHttp({
        port: core!.port,
        path: '/internal/v2/agents/codex/cognition/command',
        method: 'POST',
        headers: {
          host: new URL(core!.url).host,
          connection: 'keep-alive',
          'content-type': 'application/json',
          'x-sapilume-agent-binding': secret,
          'x-sapilume-codex-extension-version': String(CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION),
        },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 409);
      assert.equal(JSON.parse(response.body).error.code, code);
      assert.equal(response.headers['connection'], 'keep-alive');
    };
    const first = await extension.cognitionCommand(command, secret);
    assert.equal(first.outcome, 'FINAL');
    assert.equal(first.finalResult, 'SAVED');
    assert.ok(first.operationId);
    assert.deepEqual(await extension.cognitionCommand(command, secret), first);
    assert.deepEqual(await extension.cognitionCommandStatus({ connectorInstallationId: installation, operationId: first.operationId }, secret), first);
    await assert.rejects(extension.cognitionCommand(command, 'synthetic-forged'), { code: 'AGENT_BINDING_INVALID' });
    await assert.rejects(
      client.extensionPost(
        '/internal/v2/agents/codex/cognition/command',
        command,
        { kind: 'binding', bindingSecret: secret },
        { name: 'x-sapilume-codex-extension-version', version: 999 },
      ),
      { code: 'CODEX_CONNECTOR_EXTENSION_VERSION_MISMATCH' },
    );
    await assert.rejects(extension.cognitionCommand({ ...command, commandText: 'Changed command under original key' }, secret), {
      code: 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT',
    });
    await expectConflictKeepsConnection({ ...command, commandText: 'Changed command under original key' }, 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT');
    const unavailable = { ...command, cognitionId: 'missing-synthetic-cognition', idempotencyKey: 'missing-key' };
    const missing = await extension.cognitionCommand(unavailable, secret);
    assert.equal(missing.finalResult, 'NEEDS_TARGET');
    assert.deepEqual(await extension.cognitionCommand(unavailable, secret), missing);
    assert.deepEqual(await extension.cognitionCommandStatus({ connectorInstallationId: installation, operationId: missing.operationId! }, secret), missing);
    seedCognitionFixture({
      database: core.stack.db,
      repository: new SqliteCognitionRepository(core.stack.db, core.stack.readModelStore),
      cognitionId: 'busy-cognition',
      statement: 'Synthetic busy target',
      basisSpanRefs: [{ evidenceSpanId: basis.evidenceSpanId, sourceRevisionId: basis.sourceRevisionId, sourceId: basis.sourceId }],
    });
    await core.stack.durableWorkRunner.withClaimsSuspended(async () => {
      core!.stack.cognition.submit({
        kind: 'CORRECT',
        channel: 'BROWSER',
        agentRegistrationId: null,
        commandText: 'Accepted pending correction',
        callerIdempotencyKey: 'busy-original',
        targetHint: { kind: 'COGNITION_ID', cognitionId: 'busy-cognition' },
      });
      await assert.rejects(extension.cognitionCommand({ ...command, cognitionId: 'busy-cognition', idempotencyKey: 'busy-rejected' }, secret), {
        code: 'COGNITION_TARGET_BUSY',
      });
      await expectConflictKeepsConnection({ ...command, cognitionId: 'busy-cognition', idempotencyKey: 'busy-rejected' }, 'COGNITION_TARGET_BUSY');
      assert.equal(core!.stack.db.get<{ n: number }>("SELECT count(*) AS n FROM cg_explicit_commands WHERE target_cognition_id = 'busy-cognition'")!.n, 1);
    });
    core.stack.userControl.setAgentConnectionPreference(registration.agentRegistrationId, 'disabled');
    assert.equal((await extension.cognitionCommand({ ...command, idempotencyKey: 'new-disabled-key' }, secret)).outcome, 'AGENT_DISABLED');
    assert.equal(
      (await extension.cognitionCommandStatus({ connectorInstallationId: installation, operationId: first.operationId }, secret)).outcome,
      'AGENT_DISABLED',
    );
    assert.equal(
      core.stack.db.get<{ n: number }>("SELECT count(*) AS n FROM cg_explicit_commands WHERE caller_idempotency_key = 'synthetic-command-key'")!.n,
      1,
    );
    assert.equal(core.stack.db.get<{ n: number }>("SELECT count(*) AS n FROM cg_revisions WHERE cognition_id = 'synthetic-cognition'")!.n, 2);
  } finally {
    if (core) await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});
