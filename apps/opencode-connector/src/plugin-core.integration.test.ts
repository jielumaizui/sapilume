import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { exactDataUseScope } from '../../core/src/modules/data-lifecycle/data-lifecycle-contract.js';
import { OPENCODE_AGENT_TYPE } from '../../core/src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../../core/src/platform/platform-adapter.js';
import { freePort } from '../../core/src/test-support/core-start-fixture.js';
import { startCore, type RunningCore } from '../../core/src/composition/root.js';
import { createSapilumeOpenCodePlugin } from './plugin.js';

const INSTALLATION_ID = '814e3817-206f-4d58-a971-9c87a5ddc37d';
const roots: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const CODEX_NOT_DETECTED = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};
const CODEX_PLUGIN_ABSENT = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
};
const CLAUDE_CODE_NOT_DETECTED = {
  probeClaudeCode: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: null,
    }),
};
const CLAUDE_CODE_HOOK_ABSENT = {
  probeClaudeCodeHooks: () => Promise.resolve({ configured: false, definitionDigest: null, error: null }),
};
const OPENCODE_DETECTED = {
  probeOpenCode: () =>
    Promise.resolve({
      cli: { version: '1.18.18', error: null },
      installationId: INSTALLATION_ID,
      installationIdError: null,
    }),
};
const OPENCODE_PLUGIN_CONFIGURED = {
  probeOpenCodePlugin: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:opencode-plugin-definition',
      error: null,
    }),
};
const HERMES_NOT_DETECTED = {
  probeHermes: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: null,
    }),
};
const HERMES_PLUGIN_ABSENT = {
  probeHermesPlugin: () =>
    Promise.resolve({
      configured: false,
      definitionDigest: null,
      damaged: false,
      error: null,
    }),
};

describe('OpenCode plugin with the real isolated Core', () => {
  it('uses one public user-turn identity through capture, Context revocation, and the deletion barrier', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-opencode-core-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const pluginDir = join(root, 'opencode', 'plugins');
    mkdirSync(pluginDir, { recursive: true });
    const installationIdPath = join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME);
    writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);
    const credentials = new InMemorySecureCredentialStore();
    const core = await startCore({
      dataDir,
      port: await freePort(),
      autoOpen: false,
      platform: new FakePlatformAdapter(dataDir, credentials),
      codexProbe: CODEX_NOT_DETECTED,
      codexPluginProbe: CODEX_PLUGIN_ABSENT,
      claudeCodeProbe: CLAUDE_CODE_NOT_DETECTED,
      claudeCodeHookProbe: CLAUDE_CODE_HOOK_ABSENT,
      openCodeProbe: OPENCODE_DETECTED,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED,
      hermesProbe: HERMES_NOT_DETECTED,
      hermesPluginProbe: HERMES_PLUGIN_ABSENT,
    });
    running.push(core);

    const connection = core.stack.userControl.getPrimaryAgentConnection(OPENCODE_AGENT_TYPE);
    if (connection === null) throw new Error('OpenCode was not registered');
    await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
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
    const toasts: unknown[] = [];
    let assistantMessageReads = 0;
    const plugin = await createSapilumeOpenCodePlugin({
      bridgeEnvironment: {
        dataDir,
        installationIdPath,
        coreServiceDefinitionPath: join(root, 'absent.plist'),
        credentialReader: (service, account) => credentials.read(service, account),
        bridgeRequestId: () => 'opencode-core-bridge-request',
      },
    })({
      directory: '/isolated-workspace',
      client: {
        session: {
          message: async () => {
            assistantMessageReads += 1;
            return {
              data: {
                info: {
                  id: assistantMessageReads === 1 ? 'assistant-message-1' : 'assistant-message-2',
                  sessionID: assistantMessageReads === 1 ? 'native-session-1' : 'native-session-2',
                  parentID: assistantMessageReads === 1 ? 'user-message-1' : 'user-message-2',
                  role: 'assistant' as const,
                  time: { created: 2_000, completed: 3_000 },
                },
                parts: [{ type: 'text', text: 'isolated assistant response' }],
              },
            };
          },
        },
        tui: {
          showToast: async (toast) => {
            toasts.push(toast);
          },
        },
      },
    });

    await plugin['chat.message'](
      { sessionID: 'native-session-1', messageID: 'user-message-1' },
      {
        message: {
          id: 'user-message-1',
          sessionID: 'native-session-1',
          role: 'user',
          time: { created: 1_000 },
        },
        parts: [{ type: 'text', text: 'isolated user prompt' }],
      },
    );
    const system: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'native-session-1' }, { system });
    // This real isolated Core has no evidence to package. The bridge must not
    // manufacture a system prompt or success notice when the owner returns no pack.
    expect(system).toEqual([]);
    expect(toasts).toEqual([]);

    await plugin.event({
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'assistant-message-1',
            sessionID: 'native-session-1',
            parentID: 'user-message-1',
            role: 'assistant',
            time: { created: 2_000, completed: 3_000 },
          },
        },
      },
    });
    expect(assistantMessageReads).toBe(1);

    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    await vi.waitFor(() =>
      expect(
        core.stack.sourceEvidence.connectorCapture.findEvent({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: INSTALLATION_ID,
          nativeSessionId: 'native-session-1',
          nativeTurnId: 'user-message-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
        })?.sourceRevisionId,
      ).toEqual(expect.any(String)),
    );

    await plugin['chat.message'](
      { sessionID: 'native-session-2', messageID: 'user-message-2' },
      {
        message: {
          id: 'user-message-2',
          sessionID: 'native-session-2',
          role: 'user',
          time: { created: 4_000 },
        },
        parts: [{ type: 'text', text: 'isolated user prompt for deletion' }],
      },
    );
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    const sourceId = core.stack.sourceEvidence.connectorCapture.findConversationSourceId({
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: INSTALLATION_ID,
      nativeSessionId: 'native-session-2',
    });
    expect(sourceId).toEqual(expect.any(String));

    const binding = core.stack.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    if (binding === null) throw new Error('OpenCode binding was not established');
    const bindingSecret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, binding.keychainAccount);
    if (bindingSecret === null) throw new Error('OpenCode binding credential was not established');
    const connector = core.stack.agentGateway.connectorFor('opencode');
    if (connector === null) throw new Error('OpenCode connector was not registered');
    const identity = {
      agentType: 'opencode' as const,
      surfaceId: 'tui',
      connectorInstallationId: INSTALLATION_ID,
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
      nativeSessionId: 'native-session-1',
    };

    core.stack.dataLifecycle.revokeGrant(contextGrant.permissionId);
    await expect(connector.replayContext(identity, bindingSecret)).resolves.toMatchObject({
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
    });

    const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId!);
    if (target === null) throw new Error('OpenCode capture source was not committed');
    core.stack.db.transaction(() => {
      const pending = core.stack.sourceEvidence.markSourceDeletePending(sourceId!, target.sourceGeneration);
      core.stack.dataLifecycle.beginSourceDeletion(sourceId!, pending.sourceGeneration);
    });
    await expect(
      connector.exchangePreflight(
        {
          ...identity,
          nativeSessionId: 'native-session-2',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          nativeTurnId: 'user-message-2',
          cwdHint: '/isolated-workspace',
        },
        bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'STALE_AGENT_SESSION' });
    await plugin.event({
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'assistant-message-2',
            sessionID: 'native-session-2',
            parentID: 'user-message-2',
            role: 'assistant',
            time: { created: 2_000, completed: 3_000 },
          },
        },
      },
    });
    expect(assistantMessageReads).toBe(1);
    expect(core.stack.dataLifecycle.dataUseGrant(captureGrant.permissionId)?.state).toBe('granted');
  });
});
