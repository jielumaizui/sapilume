import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { exactDataUseScope } from '../../core/src/modules/data-lifecycle/data-lifecycle-contract.js';
import { OPENCLAW_AGENT_TYPE } from '../../core/src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../../core/src/platform/platform-adapter.js';
import { freePort, NOT_DETECTED_PROBE, PLUGIN_NOT_INSTALLED_PROBE } from '../../core/src/test-support/core-start-fixture.js';
import { startCore, type RunningCore } from '../../core/src/composition/root.js';
import { createSapilumeOpenClawPlugin } from './plugin.js';

const INSTALLATION_ID = 'b7ca4da0-b887-48d8-94d2-76f9516aec64';
const roots: string[] = [];
const running: RunningCore[] = [];
afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
const ABSENT = { cli: { version: null, error: null }, installationId: null, installationIdError: null };
const OPENCLAW_DETECTED = {
  probeOpenClaw: () =>
    Promise.resolve({
      cli: { version: '2026.7.1-2', error: null },
      installationId: INSTALLATION_ID,
      installationIdError: null,
    }),
};
const OPENCLAW_CONFIGURED = {
  probeOpenClawPlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:openclaw-plugin-definition', error: null }),
};
function host() {
  const handlers: Record<string, ((event: never, context: never) => Promise<unknown>) | undefined> = {};
  return {
    handlers,
    on(name: string, handler: (event: never, context: never) => Promise<unknown>) {
      handlers[name] = handler;
    },
  };
}

describe('OpenClaw plugin with the real isolated Core', () => {
  it('preserves a runId across capture and rejects a late terminal reply after canonical deletion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-core-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const pluginRoot = join(root, 'plugin');
    mkdirSync(pluginRoot, { recursive: true });
    const installationIdPath = join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME);
    writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);
    const credentials = new InMemorySecureCredentialStore();
    const core = await startCore({
      dataDir,
      port: await freePort(),
      autoOpen: false,
      platform: new FakePlatformAdapter(dataDir, credentials),
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      claudeCodeProbe: { probeClaudeCode: () => Promise.resolve(ABSENT) },
      claudeCodeHookProbe: {
        probeClaudeCodeHooks: () => Promise.resolve({ configured: false, definitionDigest: null, error: null }),
      },
      openCodeProbe: { probeOpenCode: () => Promise.resolve(ABSENT) },
      openCodePluginProbe: {
        probeOpenCodePlugin: () => Promise.resolve({ configured: false, definitionDigest: null, error: null }),
      },
      hermesProbe: { probeHermes: () => Promise.resolve(ABSENT) },
      hermesPluginProbe: {
        probeHermesPlugin: () => Promise.resolve({ configured: false, definitionDigest: null, damaged: false, error: null }),
      },
      clineProbe: { probeCline: () => Promise.resolve(ABSENT) },
      clinePluginProbe: {
        probeClinePlugin: () => Promise.resolve({ configured: false, definitionDigest: null, error: null }),
      },
      openClawProbe: OPENCLAW_DETECTED,
      openClawPluginProbe: OPENCLAW_CONFIGURED,
    });
    running.push(core);
    const connection = core.stack.userControl.getPrimaryAgentConnection(OPENCLAW_AGENT_TYPE);
    if (connection === null) throw new Error('OpenClaw was not registered');
    await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
    core.stack.dataLifecycle.grantUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const plugin = createSapilumeOpenClawPlugin({
      bridgeEnvironment: {
        dataDir,
        installationIdPath,
        credentialReader: (service, account) => credentials.read(service, account),
        bridgeRequestId: () => 'openclaw-core-bridge-request',
      },
    });
    const api = host();
    plugin.register(api as never);
    const context = { sessionKey: 'agent:main:channel', runId: 'run-1' } as never;
    await api.handlers['agent_turn_prepare']?.({ prompt: 'isolated OpenClaw user prompt', sessionKey: 'agent:main:channel', runId: 'run-1' } as never, context);
    await api.handlers['agent_end']?.(
      {
        sessionKey: 'agent:main:channel',
        runId: 'run-1',
        success: true,
        messages: [{ role: 'assistant', content: 'isolated OpenClaw assistant response' }],
      } as never,
      context,
    );
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    await vi.waitFor(() =>
      expect(
        core.stack.sourceEvidence.connectorCapture.findEvent({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: INSTALLATION_ID,
          nativeSessionId: 'agent:main:channel',
          nativeTurnId: 'run-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
        })?.sourceRevisionId,
      ).toEqual(expect.any(String)),
    );
    const later = { sessionKey: 'agent:main:channel', runId: 'run-2' } as never;
    await api.handlers['agent_turn_prepare']?.({ prompt: 'pending deletion', sessionKey: 'agent:main:channel', runId: 'run-2' } as never, later);
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    const sourceId = core.stack.sourceEvidence.connectorCapture.findConversationSourceId({
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: INSTALLATION_ID,
      nativeSessionId: 'agent:main:channel',
    });
    if (sourceId === null) throw new Error('OpenClaw capture source was not committed');
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
    if (target === null) throw new Error('OpenClaw deletion target was not found');
    core.stack.db.transaction(() => {
      const pending = core.stack.sourceEvidence.markSourceDeletePending(sourceId, target.sourceGeneration);
      core.stack.dataLifecycle.beginSourceDeletion(sourceId, pending.sourceGeneration);
    });
    await api.handlers['agent_end']?.(
      {
        sessionKey: 'agent:main:channel',
        runId: 'run-2',
        success: true,
        messages: [{ role: 'assistant', content: 'late assistant must not revive deleted content' }],
      } as never,
      later,
    );
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    expect(
      core.stack.sourceEvidence.connectorCapture.findEvent({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: INSTALLATION_ID,
        nativeSessionId: 'agent:main:channel',
        nativeTurnId: 'run-2',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
      }),
    ).toBeNull();
  });
});
