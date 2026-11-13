import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunningCore, startCore } from '../../core/src/composition/root.js';
import { exactDataUseScope } from '../../core/src/modules/data-lifecycle/data-lifecycle-contract.js';
import { HERMES_AGENT_TYPE } from '../../core/src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../../core/src/platform/platform-adapter.js';
import { freePort } from '../../core/src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../core/src/test-support/isolated-agent-probes.mjs';
import { executeHermesBridgeRequest, type HermesBridgeEnvironment } from './bridge.js';

async function bridgeResponse(raw: unknown, environment?: HermesBridgeEnvironment): Promise<Record<string, unknown>> {
  return (await executeHermesBridgeRequest(raw, environment)).response;
}

const INSTALLATION_ID = '814e3817-206f-4d58-a971-9c87a5ddc37d';
const roots: string[] = [];
const running: RunningCore[] = [];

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
    if (failures.length > 0) throw new AggregateError(failures, 'Hermes Core fixture cleanup failed');
    return;
  }
  while (running.length > 0) await running.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const HERMES_DETECTED = {
  probeHermes: () =>
    Promise.resolve({
      cli: { version: '0.22.0', error: null },
      installationId: INSTALLATION_ID,
      installationIdError: null,
    }),
};
const HERMES_PLUGIN_CONFIGURED = {
  probeHermesPlugin: () =>
    Promise.resolve({
      configured: true,
      definitionDigest: 'sha256:hermes-plugin-definition',
      damaged: false,
      error: null,
    }),
};

describe('Hermes bridge with the real isolated Core', () => {
  it('uses one public turn identity for lifecycle, raw capture, Context revocation, and the deletion barrier', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-hermes-core-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const pluginDir = join(root, 'hermes', 'plugins', 'sapilume');
    mkdirSync(pluginDir, { recursive: true });
    const installationIdPath = join(pluginDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);
    const credentials = new InMemorySecureCredentialStore();
    const core = await startCore({
      dataDir,
      port: await freePort(),
      autoOpen: false,
      platform: new FakePlatformAdapter(dataDir, credentials),
      ...ISOLATED_AGENT_PROBES,
      hermesProbe: HERMES_DETECTED,
      hermesPluginProbe: HERMES_PLUGIN_CONFIGURED,
    });
    running.push(core);
    const connection = core.stack.userControl.getPrimaryAgentConnection(HERMES_AGENT_TYPE);
    if (connection === null) throw new Error('Hermes was not registered');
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
    const environment = {
      credentialReader: (service: string, account: string) => credentials.read(service, account),
      bridgeRequestId: () => 'hermes-core-bridge-request',
    };
    const base = { data_dir: dataDir, installation_id_path: installationIdPath, native_session_id: 'native-session-1' };

    writeFileSync(installationIdPath, 'not-a-hermes-installation\n');
    await expect(bridgeResponse({ ...base, action: 'session-start' }, environment)).resolves.toEqual({
      ok: false,
      error_code: 'HERMES_INSTALLATION_IDENTITY_INVALID',
    });
    writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);

    await expect(bridgeResponse({ ...base, action: 'session-start' }, environment)).resolves.toEqual({
      ok: true,
    });
    await expect(bridgeResponse({ ...base, action: 'user-turn', native_turn_id: 'turn-1', payload: 'isolated user prompt' }, environment)).resolves.toEqual({
      ok: true,
      context_text: null,
    });
    await expect(
      bridgeResponse({ ...base, action: 'assistant-turn', native_turn_id: 'turn-1', payload: 'isolated assistant reply' }, environment),
    ).resolves.toEqual({ ok: true });
    await expect(bridgeResponse({ ...base, action: 'session-end', reason: 'hermes_session_completed' }, environment)).resolves.toEqual({ ok: true });

    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    await vi.waitFor(() =>
      expect(
        core.stack.sourceEvidence.connectorCapture.findEvent({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: INSTALLATION_ID,
          nativeSessionId: 'native-session-1',
          nativeTurnId: 'turn-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
        })?.sourceRevisionId,
      ).toEqual(expect.any(String)),
    );

    const sourceId = core.stack.sourceEvidence.connectorCapture.conversationScope({
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: INSTALLATION_ID,
      nativeSessionId: 'native-session-1',
      nativeTurnId: 'turn-1',
    }).sourceId;
    expect(sourceId).toEqual(expect.any(String));
    core.stack.dataLifecycle.revokeGrant(contextGrant.permissionId);
    await expect(bridgeResponse({ ...base, action: 'user-turn', native_turn_id: 'turn-2', payload: 'after Context revoke' }, environment)).resolves.toEqual({
      ok: true,
      context_text: null,
    });
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId!);
    if (target === null) throw new Error('Hermes capture source was not committed');
    core.stack.db.transaction(() => {
      const pending = core.stack.sourceEvidence.markSourceDeletePending(sourceId!, target.sourceGeneration);
      core.stack.dataLifecycle.beginSourceDeletion(sourceId!, pending.sourceGeneration);
    });
    await expect(
      bridgeResponse(
        {
          ...base,
          action: 'assistant-turn',
          native_turn_id: 'turn-2',
          payload: 'late assistant must not revive deletion',
        },
        environment,
      ),
    ).resolves.toEqual({ ok: true });
    expect(core.stack.dataLifecycle.dataUseGrant(captureGrant.permissionId)?.state).toBe('granted');
    expect(
      core.stack.sourceEvidence.connectorCapture.findEvent({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: INSTALLATION_ID,
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-2',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
      }),
    ).toBeNull();

    const directoryInsteadOfIdentity = join(root, 'directory-instead-of-installation-id');
    mkdirSync(directoryInsteadOfIdentity);
    await expect(
      bridgeResponse(
        {
          ...base,
          action: 'session-end',
          installation_id_path: directoryInsteadOfIdentity,
          reason: 'hermes_session_completed',
        },
        environment,
      ),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_OPERATION_FAILED' });
  });
});
