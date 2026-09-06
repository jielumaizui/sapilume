import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { freePort, requireAgentProvider } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { type RunningCore, startCore } from './root.js';

const dataDirs: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const dataDir of dataDirs.splice(0).reverse()) {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'root Agent adapter fixture cleanup failed');
});

const CLAUDE_CODE_DETECTED_PROBE = {
  probeClaudeCode: () =>
    Promise.resolve({
      cli: { version: '2.1.231', error: null },
      installationId: 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d',
      installationIdError: null,
    }),
};
const CLAUDE_CODE_HOOK_CONFIGURED_PROBE = {
  probeClaudeCodeHooks: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:claude-hook-definition',
      error: null,
    }),
};
const OPENCODE_DETECTED_PROBE = {
  probeOpenCode: () =>
    Promise.resolve({
      cli: { version: '1.18.18', error: null },
      installationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
      installationIdError: null,
    }),
};
const OPENCODE_PLUGIN_CONFIGURED_PROBE = {
  probeOpenCodePlugin: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:opencode-plugin-definition',
      error: null,
    }),
};
const HERMES_DETECTED_PROBE = {
  probeHermes: () =>
    Promise.resolve({
      cli: { version: '0.20.0', error: null },
      installationId: '562c2dc7-d707-44f2-9d5c-2609508cd2f4',
      installationIdError: null,
    }),
};
const HERMES_PLUGIN_CONFIGURED_PROBE = {
  probeHermesPlugin: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:hermes-plugin-definition',
      damaged: false,
      error: null,
    }),
};
const CLINE_DETECTED_PROBE = {
  probeCline: () =>
    Promise.resolve({
      cli: { version: '3.0.55', error: null },
      installationId: 'ec8a5711-873e-4fd5-9bd1-41a21c31e123',
      installationIdError: null,
    }),
};
const CLINE_PLUGIN_CONFIGURED_PROBE = {
  probeClinePlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:cline-plugin-definition', error: null }),
};
const OPENCLAW_DETECTED_PROBE = {
  probeOpenClaw: () =>
    Promise.resolve({
      cli: { version: '2026.7.1-2', error: null },
      installationId: '9226117c-caa4-4ad5-997e-9d8ba8e5e1c8',
      installationIdError: null,
    }),
};
const OPENCLAW_PLUGIN_CONFIGURED_PROBE = {
  probeOpenClawPlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:openclaw-plugin-definition', error: null }),
};

const CROSS_AGENT_IDENTITIES = [
  {
    agentType: 'claude-code',
    surfaceId: 'tui',
    connectorInstallationId: 'claude-cross-agent-installation',
    nativeSessionId: 'claude-cross-agent-session',
  },
  {
    agentType: 'opencode',
    surfaceId: 'tui',
    connectorInstallationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
    nativeSessionId: 'opencode-cross-agent-session',
  },
] as const;

async function bindScopedAgent(core: RunningCore, credentials: InMemorySecureCredentialStore, identity: (typeof CROSS_AGENT_IDENTITIES)[number]) {
  const connection = requireAgentProvider(core.stack.agentGateway.listAgents(), identity.agentType);
  await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
  const connector = core.stack.agentGateway.connectorFor(identity.agentType);
  if (connector === null) throw new Error(`${identity.agentType} connector was not registered`);
  const bootstrap = await connector.bootstrap({
    ...identity,
    capabilityFingerprint: agentConnectorCapabilityFingerprint(identity),
    lifecycleSource: 'STARTUP',
  });
  if (bootstrap.bindingKeychainAccount === null) {
    throw new Error(`${identity.agentType} binding credential was not created`);
  }
  const bindingSecret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, bootstrap.bindingKeychainAccount);
  if (bindingSecret === null) throw new Error(`${identity.agentType} binding credential is unavailable`);
  const captureGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'NEW_CONVERSATION_CAPTURE',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  const contextGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  return { bindingSecret, captureGrant, connection, connector, contextGrant, identity };
}

describe('root Agent adapter composition', () => {
  it('composes exactly the six providers with evidenced adapter contracts', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-current-agent-catalog-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
      openCodeProbe: OPENCODE_DETECTED_PROBE,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
      hermesProbe: HERMES_DETECTED_PROBE,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
      clineProbe: CLINE_DETECTED_PROBE,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
      openClawProbe: OPENCLAW_DETECTED_PROBE,
      openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    expect(core.stack.agentGateway.listAgents().map(({ agentType, provider }) => [agentType, provider !== null])).toEqual([
      ['claude-code', true],
      ['codex', true],
      ['openclaw', true],
      ['hermes', true],
      ['opencode', true],
      ['cline', true],
    ]);
  });

  it('keeps two provider ports scoped through Context revocation and Source deletion', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-cross-agent-root-'));
    dataDirs.push(dataDir);
    const credentials = new InMemorySecureCredentialStore();
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
      openCodeProbe: OPENCODE_DETECTED_PROBE,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
      hermesProbe: HERMES_DETECTED_PROBE,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
      clineProbe: CLINE_DETECTED_PROBE,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
      openClawProbe: OPENCLAW_DETECTED_PROBE,
      openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir, credentials),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const [claude, openCode] = await Promise.all(CROSS_AGENT_IDENTITIES.map((identity) => bindScopedAgent(core, credentials, identity)));
    if (claude === undefined || openCode === undefined) {
      throw new Error('cross-Agent fixtures did not bind both providers');
    }
    const preflight = (
      agent: Awaited<ReturnType<typeof bindScopedAgent>>,
      nativeTurnId: string,
      eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' = 'USER_PROMPT_SUBMITTED',
    ) => ({
      agentType: agent.identity.agentType,
      surfaceId: agent.identity.surfaceId,
      connectorInstallationId: agent.identity.connectorInstallationId,
      capabilityFingerprint: agentConnectorCapabilityFingerprint(agent.identity),
      nativeSessionId: agent.identity.nativeSessionId,
      eventKind,
      nativeTurnId,
      cwdHint: '/isolated-workspace',
    });

    core.stack.dataLifecycle.revokeGrant(claude.contextGrant.permissionId);
    await expect(claude.connector.exchangePreflight(preflight(claude, 'claude-after-revoke'), claude.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: false,
    });
    await expect(openCode.connector.exchangePreflight(preflight(openCode, 'opencode-after-claude-revoke'), openCode.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      contextEligible: true,
    });

    core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: claude.connection.agentRegistrationId }),
    });
    core.stack.dataLifecycle.revokeGrant(openCode.contextGrant.permissionId);
    await expect(claude.connector.exchangePreflight(preflight(claude, 'claude-after-opencode-revoke'), claude.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      contextEligible: true,
    });
    await expect(openCode.connector.exchangePreflight(preflight(openCode, 'opencode-after-revoke'), openCode.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: false,
    });

    const capturedTurn = 'claude-delete-isolation-turn';
    await expect(
      claude.connector.exchangeEvent(
        {
          schemaVersion: 2,
          ...preflight(claude, capturedTurn),
          role: 'USER',
          finality: null,
          bridgeRequestId: 'claude-delete-isolation-request',
          cursor: null,
          gap: null,
          payload: 'canonical Source owned by Claude Code',
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
        claude.bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'ACCEPTED' });
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    const sourceId = core.stack.sourceEvidence.connectorCapture.findConversationSourceId({
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: claude.connection.agentRegistrationId,
      connectorInstallationId: claude.identity.connectorInstallationId,
      nativeSessionId: claude.identity.nativeSessionId,
    });
    if (sourceId === null) throw new Error('Claude Code capture source was not committed');
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
    if (target === null) throw new Error('Claude Code deletion target was not found');
    core.stack.db.transaction(() => {
      const pending = core.stack.sourceEvidence.markSourceDeletePending(sourceId, target.sourceGeneration);
      core.stack.dataLifecycle.beginSourceDeletion(sourceId, pending.sourceGeneration);
    });

    await expect(claude.connector.exchangePreflight(preflight(claude, capturedTurn, 'ASSISTANT_STOP_OBSERVED'), claude.bindingSecret)).resolves.toMatchObject({
      outcome: 'STALE_AGENT_SESSION',
    });
    await expect(openCode.connector.exchangePreflight(preflight(openCode, 'opencode-after-claude-delete'), openCode.bindingSecret)).resolves.toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: false,
    });
  });

  it('registers Claude Code with the shared binding and session port', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-claude-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      claudeCodeProbe: CLAUDE_CODE_DETECTED_PROBE,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'claude-code');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'CLAUDE_CODE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('claude-code');
    if (connector === null) throw new Error('Claude Code connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'claude-code',
        surfaceId: 'tui',
        connectorInstallationId: 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'claude-code', surfaceId: 'tui' }),
        nativeSessionId: 'claude-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'claude-code')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers OpenCode's public plugin surface with the same binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-opencode-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      openCodeProbe: OPENCODE_DETECTED_PROBE,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'OPENCODE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('opencode');
    if (connector === null) throw new Error('OpenCode connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'opencode',
        surfaceId: 'tui',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
        nativeSessionId: 'opencode-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'opencode',
        surfaceId: 'tui',
        connectorInstallationId: '773aaac8-f51e-4c35-ae65-70bc7dfae95a',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
        nativeSessionId: 'opencode-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'opencode')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers Hermes' public native plugin surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-hermes-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      hermesProbe: HERMES_DETECTED_PROBE,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'HERMES_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('hermes');
    if (connector === null) throw new Error('Hermes connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'hermes',
        surfaceId: 'tui',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'hermes', surfaceId: 'tui' }),
        nativeSessionId: 'hermes-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'hermes',
        surfaceId: 'tui',
        connectorInstallationId: '562c2dc7-d707-44f2-9d5c-2609508cd2f4',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'hermes', surfaceId: 'tui' }),
        nativeSessionId: 'hermes-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'hermes')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers Cline's public plugin/session surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-cline-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      clineProbe: CLINE_DETECTED_PROBE,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'CLINE_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('cline');
    if (connector === null) throw new Error('Cline connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'cline',
        surfaceId: 'tui',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'tui' }),
        nativeSessionId: 'cline-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'cline',
        surfaceId: 'tui',
        connectorInstallationId: 'ec8a5711-873e-4fd5-9bd1-41a21c31e123',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'tui' }),
        nativeSessionId: 'cline-native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'cline')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });

  it("registers OpenClaw's public IM/Gateway plugin surface with the shared binding and session owner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-root-'));
    dataDirs.push(dataDir);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      openClawProbe: OPENCLAW_DETECTED_PROBE,
      openClawPluginProbe: OPENCLAW_PLUGIN_CONFIGURED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const initial = requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw');
    expect(initial).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'OPENCLAW_REBIND_REQUIRED' } },
    });
    await core.stack.agentGateway.rebindAgent(initial.agentRegistrationId);
    const connector = core.stack.agentGateway.connectorFor('openclaw');
    if (connector === null) throw new Error('OpenClaw connector was not registered');
    await expect(
      connector.bootstrap({
        agentType: 'openclaw',
        surfaceId: 'im-gateway',
        connectorInstallationId: '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'openclaw', surfaceId: 'im-gateway' }),
        nativeSessionId: 'openclaw-native-session-drift',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT', bindingKeychainAccount: null, sessionGeneration: null });
    expect(core.stack.userControl.getActiveLocalAgentBinding(initial.agentRegistrationId)).toBeNull();
    await expect(
      connector.bootstrap({
        agentType: 'openclaw',
        surfaceId: 'im-gateway',
        connectorInstallationId: '9226117c-caa4-4ad5-997e-9d8ba8e5e1c8',
        capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'openclaw', surfaceId: 'im-gateway' }),
        nativeSessionId: 'agent:main:channel',
        lifecycleSource: 'STARTUP',
      }),
    ).resolves.toMatchObject({ outcome: 'CONNECTED' });
    expect(requireAgentProvider(core.stack.agentGateway.listAgents(), 'openclaw')).toMatchObject({
      observed: { state: 'CONNECTED', reason: null },
    });
  });
});
