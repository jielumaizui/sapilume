import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunningCore, startCore } from '../../core/src/composition/root.js';
import { exactDataUseScope } from '../../core/src/modules/data-lifecycle/data-lifecycle-contract.js';
import { CLINE_AGENT_TYPE } from '../../core/src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../../core/src/platform/platform-adapter.js';
import { freePort } from '../../core/src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../core/src/test-support/isolated-agent-probes.mjs';
import { createSapilumeClinePlugin } from './plugin.js';

const INSTALLATION_ID = '3d788285-9e22-4c51-a87e-86a063d06e3b';
const roots: string[] = [];
const running: RunningCore[] = [];
function diagnostics(dataDir: string): Array<{ readonly eventKind: string; readonly errorCode: string }> {
  const path = join(dataDir, 'platform-diagnostics.jsonl');
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => {
          const marker = JSON.parse(line) as { eventKind: string; errorCode: string };
          return { eventKind: marker.eventKind, errorCode: marker.errorCode };
        })
    : [];
}
afterEach(async () => {
  if (process.platform === 'win32') {
    const failures: unknown[] = [];
    for (const core of running.splice(0).reverse()) {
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
    if (failures.length > 0) throw new AggregateError(failures, 'Cline Core fixture cleanup failed');
    return;
  }
  while (running.length > 0) await running.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
const CLINE_DETECTED = {
  probeCline: () =>
    Promise.resolve({
      cli: { version: '3.0.61', error: null },
      installationId: INSTALLATION_ID,
      installationIdError: null,
    }),
};
const CLINE_PLUGIN_CONFIGURED = {
  probeClinePlugin: () => Promise.resolve({ configured: true, definitionDigest: 'sha256:cline-plugin-definition', error: null }),
};
describe('Cline plugin with the real isolated Core', () => {
  it('uses native message identity for capture and does not revive a deleted Cline session with a late terminal result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-cline-core-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const pluginDir = join(root, 'cline', 'plugins');
    mkdirSync(pluginDir, { recursive: true });
    const installationIdPath = join(pluginDir, CLINE_INSTALLATION_ID_FILENAME);
    writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);
    const credentials = new InMemorySecureCredentialStore();
    const core = await startCore({
      dataDir,
      port: await freePort(),
      autoOpen: false,
      platform: new FakePlatformAdapter(dataDir, credentials),
      ...ISOLATED_AGENT_PROBES,
      clineProbe: CLINE_DETECTED,
      clinePluginProbe: CLINE_PLUGIN_CONFIGURED,
    });
    running.push(core);
    const connection = core.stack.userControl.getPrimaryAgentConnection(CLINE_AGENT_TYPE);
    if (connection === null) throw new Error('Cline was not registered');
    await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
    const captureGrant = core.stack.dataLifecycle.grantUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const extension = createSapilumeClinePlugin({
      bridgeEnvironment: {
        dataDir,
        installationIdPath,
        credentialReader: (service, account) => credentials.read(service, account),
        bridgeRequestId: () => 'cline-core-bridge-request',
      },
    });
    extension.setup(undefined, { session: { sessionId: 'native-session-1' } });
    const first = {
      id: 'user-message-1',
      role: 'user' as const,
      content: [{ type: 'text', text: 'isolated Cline user prompt' }],
      createdAt: 1_000,
    };
    await extension.hooks.beforeModel({ snapshot: { messages: [first] }, request: { messages: [first] } });
    await extension.hooks.afterModel({
      snapshot: { messages: [first] },
      assistantMessage: {
        id: 'assistant-message-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'isolated Cline assistant response' }],
        createdAt: 2_000,
      },
      finishReason: 'stop',
    });
    expect(diagnostics(dataDir)).toEqual([]);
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

    extension.setup(undefined, { session: { sessionId: 'native-session-2' } });
    const second = {
      id: 'user-message-2',
      role: 'user' as const,
      content: [{ type: 'text', text: 'Cline content pending deletion' }],
      createdAt: 3_000,
    };
    await extension.hooks.beforeModel({ snapshot: { messages: [second] }, request: { messages: [second] } });
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    const sourceId = core.stack.sourceEvidence.connectorCapture.findConversationSourceId({
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: INSTALLATION_ID,
      nativeSessionId: 'native-session-2',
    });
    if (sourceId === null) throw new Error('Cline user capture source was not committed');
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
    if (target === null) throw new Error('Cline deletion target was not found');
    core.stack.db.transaction(() => {
      const pending = core.stack.sourceEvidence.markSourceDeletePending(sourceId, target.sourceGeneration);
      core.stack.dataLifecycle.beginSourceDeletion(sourceId, pending.sourceGeneration);
    });
    await extension.hooks.afterModel({
      snapshot: { messages: [second] },
      assistantMessage: {
        id: 'assistant-message-2',
        role: 'assistant',
        content: [{ type: 'text', text: 'late assistant must not revive deleted content' }],
        createdAt: 4_000,
      },
      finishReason: 'stop',
    });
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    expect(
      core.stack.sourceEvidence.connectorCapture.findEvent({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: INSTALLATION_ID,
        nativeSessionId: 'native-session-2',
        nativeTurnId: 'user-message-2',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
      }),
    ).toBeNull();
    expect(core.stack.dataLifecycle.dataUseGrant(captureGrant.permissionId)?.state).toBe('granted');
  });
});
