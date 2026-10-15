import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { SqliteCognitionRepository } from '../../core/dist/adapters/sqlite/cognition-repository.js';
import { openControlCenter } from '../../core/dist/composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../../core/dist/composition/root.js';
import { exactDataUseScope } from '../../core/dist/modules/data-lifecycle/data-lifecycle-contract.js';
import { OPENCODE_AGENT_TYPE } from '../../core/dist/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../../core/dist/platform/platform-adapter.js';
import { SqliteCognitionLexicalStore } from '../../core/dist/support/lexical-index/cognition-lexical-store.js';
import { ReadModelStore } from '../../core/dist/support/read-models/read-model-store.js';
import { seedCognitionFixture } from '../../core/src/test-support/cognition-fixture.mjs';
import { freePort, loopbackHttp as http } from '../../core/src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../core/src/test-support/isolated-agent-probes.mjs';
import { createSapilumeOpenCodePlugin } from './plugin.js';

const INSTALLATION_ID = '814e3817-206f-4d58-a971-9c87a5ddc37d';
const roots: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  if (process.platform === 'win32') {
    const failures: unknown[] = [];
    for (const core of running.splice(0)) {
      try {
        await core.close();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const root of roots.splice(0)) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'OpenCode Core fixture cleanup failed');
    return;
  }
  while (running.length > 0) await running.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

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
describe('OpenCode plugin with the real isolated Core', () => {
  it.each([
    [false, null],
    [true, null],
    [true, 'revoke'],
    [true, 'delete'],
  ] as const)(
    'uses one public user-turn identity through capture, Context revocation, and the deletion barrier (grounded Context: %s; pending invalidation: %s)',
    async (groundedContext, pendingInvalidation) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-opencode-core-'));
      roots.push(root);
      const dataDir = join(root, 'data');
      const pluginDir = join(root, 'opencode', 'plugins');
      mkdirSync(pluginDir, { recursive: true });
      const installationIdPath = join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME);
      writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);
      const credentials = new InMemorySecureCredentialStore();
      const platform = new FakePlatformAdapter(dataDir, credentials);
      const core = await startCore({
        dataDir,
        port: await freePort(),
        autoOpen: false,
        platform,
        ...ISOLATED_AGENT_PROBES,
        openCodeProbe: OPENCODE_DETECTED,
        openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED,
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
      let contextSourceId: string | null = null;
      const statement = 'isolated user prompt must preserve the original source evidence';
      if (groundedContext) {
        const cognitionId = 'opencode-context-cognition';
        const revisionId = 'revision-opencode-context-cognition';
        const createdAtMs = Date.now();
        const file = core.stack.sourceEvidence.commitPreparedFile(
          await core.stack.sourceEvidence.prepareFileIngestion({
            importRequestId: 'opencode-context-evidence',
            fileOriginId: 'opencode-context-evidence',
            userId: core.stack.userControl.getState().userId,
            mode: 'IMPORT_ONLY',
            displayName: 'context.md',
            fileName: 'context.md',
            declaredMimeType: 'text/markdown',
            permissionGeneration: 0,
            originalBytes: Buffer.from(statement, 'utf8'),
            target: null,
            receivedAtMs: createdAtMs,
          }),
        );
        contextSourceId = file.sourceId;
        seedCognitionFixture({
          database: core.stack.db,
          repository: new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db)),
          cognitionId,
          revisionId,
          statement,
          basisSpanRefs: [{ evidenceSpanId: file.evidenceSpanId, sourceRevisionId: file.sourceRevisionId, sourceId: file.sourceId }],
          createdAtMs,
        });
        new SqliteCognitionLexicalStore(core.stack.db).recordProjectionWork({
          cognitionId,
          revisionId,
          supersedesRevisionId: null,
          createdAtMs,
        });
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      }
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
      if (pendingInvalidation === 'revoke') core.stack.dataLifecycle.revokeGrant(contextGrant.permissionId);
      if (pendingInvalidation === 'delete') {
        if (contextSourceId === null) throw new Error('Context basis missing');
        const target = core.stack.sourceEvidence.findSourceDeletionTarget(contextSourceId);
        if (target === null) throw new Error('Context basis deletion target missing');
        core.stack.db.transaction(() => {
          const pending = core.stack.sourceEvidence.markSourceDeletePending(contextSourceId!, target.sourceGeneration);
          core.stack.dataLifecycle.beginSourceDeletion(contextSourceId!, pending.sourceGeneration);
        });
      }
      const system: string[] = [];
      await plugin['experimental.chat.system.transform']({ sessionID: 'native-session-1' }, { system });
      if (pendingInvalidation !== null) {
        expect(system).toEqual([]);
        expect(toasts).toEqual([]);
        return;
      }
      if (groundedContext) {
        expect(system).toHaveLength(1);
        expect(system[0]).toContain(statement);
        const repeated: string[] = [];
        await plugin['experimental.chat.system.transform']({ sessionID: 'native-session-1' }, { system: repeated });
        expect(repeated).toEqual(system);
      } else {
        expect(system).toEqual([]);
      }
      expect(toasts).toHaveLength(groundedContext ? 1 : 0);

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
      const run = core.stack.agentRuntime
        .listRuns({ agentRegistrationId: connection.agentRegistrationId, state: null, after: null, limit: 10 })
        .runs.find((candidate) => candidate.nativeSessionId === 'native-session-1' && candidate.nativeTurnId === 'user-message-1');
      if (run === undefined) throw new Error('OpenCode Run was not persisted');
      const inspection = core.stack.agentRuntime.inspectRun(run.runId);
      const settled = inspection?.exposures.at(-1);
      if (settled === undefined || settled.status !== 'SETTLED') throw new Error('OpenCode Context Exposure was not settled');
      const replayIdentity = {
        ...identity,
        nativeTurnId: run.nativeTurnId,
        runId: run.runId,
        exposureId: settled.exposureId,
      };
      if (groundedContext) {
        await expect(connector.replayContext(replayIdentity, bindingSecret)).resolves.toMatchObject({
          contextText: system[0],
          contextPackIdentity: expect.any(String),
        });
      }
      core.stack.dataLifecycle.revokeGrant(contextGrant.permissionId);
      const revokedSystem: string[] = [];
      await plugin['experimental.chat.system.transform']({ sessionID: 'native-session-1' }, { system: revokedSystem });
      expect(revokedSystem).toEqual([]);
      expect(toasts).toHaveLength(groundedContext ? 1 : 0);
      await expect(connector.replayContext(replayIdentity, bindingSecret)).resolves.toMatchObject({
        outcome: 'REJECTED',
        contextText: null,
        contextPackIdentity: null,
      });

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

      const canonical = new URL(core.url);
      const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
      const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
      if (ticket === null) throw new Error('missing isolated Control Center ticket');
      const bootstrap = await http({
        port: core.port,
        path: '/api/v1/session/bootstrap',
        method: 'POST',
        headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
      const webSession = JSON.parse(bootstrap.body) as { sessionToken: string };
      const runList = await http({
        port: core.port,
        path: `/api/v1/agent-runs?agentRegistrationId=${encodeURIComponent(connection.agentRegistrationId)}`,
        headers: { host: canonical.host, origin: canonical.origin, 'x-sapilume-web-session': webSession.sessionToken },
      });
      expect(runList.status).toBe(200);
      const runListBody = JSON.parse(runList.body) as {
        items: { runId: string; latestContext: { exposureId: string; outcome: string | null } | null }[];
      };
      expect(runListBody.items.find((item) => item.runId === run.runId)).toMatchObject({
        runId: run.runId,
        latestContext: { exposureId: settled.exposureId, outcome: settled.outcome },
      });
      const runDetail = await http({
        port: core.port,
        path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}`,
        headers: { host: canonical.host, origin: canonical.origin, 'x-sapilume-web-session': webSession.sessionToken },
      });
      expect(runDetail.status).toBe(200);
      expect(JSON.parse(runDetail.body)).toMatchObject({
        run: { runId: run.runId },
        exposures: [{ exposureId: settled.exposureId }],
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
    },
  );
});
