import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteCognitionRepository } from '../../core/dist/adapters/sqlite/cognition-repository.js';
import { openControlCenter } from '../../core/dist/composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../core/dist/composition/root.js';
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
      const sourceId = core.stack.sourceEvidence.connectorCapture.conversationScope({
        userId: core.stack.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: INSTALLATION_ID,
        nativeSessionId: 'native-session-2',
        nativeTurnId: 'user-message-2',
      }).sourceId;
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

async function terminalFixture(options: {
  capture: boolean;
  context: boolean;
  body?: 'text' | 'empty' | 'throw';
  beforeBody?: (core: RunningCore) => void | Promise<void>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-opencode-terminal-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const pluginDir = join(root, 'opencode', 'plugins');
  mkdirSync(pluginDir, { recursive: true });
  const installationIdPath = join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME);
  writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);
  const credentials = new InMemorySecureCredentialStore();
  const platform = new FakePlatformAdapter(dataDir, credentials);
  const launch = async () =>
    startCore({
      dataDir,
      port: await freePort(),
      autoOpen: false,
      platform,
      ...ISOLATED_AGENT_PROBES,
      openCodeProbe: OPENCODE_DETECTED,
      openCodePluginProbe: OPENCODE_PLUGIN_CONFIGURED,
    });
  let core = await launch();
  running.push(core);
  const connection = core.stack.userControl.getPrimaryAgentConnection(OPENCODE_AGENT_TYPE);
  if (connection === null) throw new Error('Isolated OpenCode registration missing');
  await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
  const grant = (useKind: 'NEW_CONVERSATION_CAPTURE' | 'CONTEXT_DELIVERY') =>
    core.stack.dataLifecycle.grantUse({
      useKind,
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
  const captureGrant = options.capture ? grant('NEW_CONVERSATION_CAPTURE') : null;
  const contextGrant = options.context ? grant('CONTEXT_DELIVERY') : null;
  let reads = 0;
  const runs = () => core.stack.agentRuntime.listRuns({ agentRegistrationId: connection.agentRegistrationId, state: null, after: null, limit: 10 }).runs;
  const info = (turn = 1, sessionID = 'terminal-session') => ({
    id: `assistant-${turn}`,
    sessionID,
    parentID: `user-${turn}`,
    role: 'assistant' as const,
    time: { created: 1_000, completed: 2_000 },
  });
  const plugin = await createSapilumeOpenCodePlugin({
    bridgeEnvironment: {
      dataDir,
      installationIdPath,
      coreServiceDefinitionPath: join(root, 'absent.plist'),
      credentialReader: (service, account) => credentials.read(service, account),
      bridgeRequestId: () => 'terminal-bridge-request',
    },
  })({
    directory: '/isolated-terminal-workspace',
    client: {
      session: {
        message: async ({ path }) => {
          reads += 1;
          const turn = Number(path.messageID.slice('assistant-'.length));
          expect(runs().find((run) => run.nativeTurnId === `user-${turn}`)?.state).toBe('ENDED');
          await options.beforeBody?.(core);
          if (options.body === 'throw') throw new Error('synthetic SDK body failure');
          return { data: { info: info(turn, path.id), parts: options.body === 'empty' ? [] : [{ type: 'text', text: `isolated assistant ${turn}` }] } };
        },
      },
      tui: { showToast: async () => undefined },
    },
  });
  const accepted = (eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED', turn = 1) =>
    core.stack.sourceEvidence.connectorCapture.findEvent({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: INSTALLATION_ID,
      nativeSessionId: 'terminal-session',
      nativeTurnId: `user-${turn}`,
      eventKind,
    });
  return {
    get core() {
      return core;
    },
    get reads() {
      return reads;
    },
    plugin,
    connection,
    captureGrant,
    contextGrant,
    runs,
    accepted,
    user: async (turn = 1) => {
      await plugin['chat.message'](
        { sessionID: 'terminal-session', messageID: `user-${turn}` },
        {
          message: { id: `user-${turn}`, sessionID: 'terminal-session', role: 'user', time: { created: 1_000 } },
          parts: [{ type: 'text', text: `isolated user ${turn}` }],
        },
      );
      await plugin['experimental.chat.system.transform']({ sessionID: 'terminal-session' }, { system: [] });
    },
    complete: async (turn = 1, sessionID = 'terminal-session') =>
      plugin.event({ event: { type: 'message.updated', properties: { info: info(turn, sessionID) } } }),
    drain: async () =>
      vi.waitFor(async () => {
        await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
        expect(core.stack.db.get("SELECT count(*) AS count FROM se_connector_inbox WHERE status IN ('accepted', 'running', 'retry_wait')")).toEqual({
          count: 0,
        });
      }),
    deleteSource: (sourceId: string) => {
      const target = core.stack.sourceEvidence.findSourceDeletionTarget(sourceId);
      if (target === null) throw new Error('Captured source missing');
      core.stack.db.transaction(() => {
        const pending = core.stack.sourceEvidence.markSourceDeletePending(sourceId, target.sourceGeneration);
        core.stack.dataLifecycle.beginSourceDeletion(sourceId, pending.sourceGeneration);
      });
    },
    restart: async () => {
      await core.close();
      running.splice(running.indexOf(core), 1);
      core = await launch();
      running.push(core);
    },
  };
}

describe('OpenCode terminal metadata with the real isolated Core', () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('closes only an existing Run without borrowing capture permission (capture %s, Context %s)', async (capture, context) => {
    const f = await terminalFixture({ capture, context });
    await f.user();
    expect(f.runs()).toHaveLength(capture || context ? 1 : 0);
    if (capture || context) expect(f.runs()[0]?.state).toBe('OPEN');
    await f.complete();
    expect(f.reads).toBe(capture ? 1 : 0);
    await f.drain();
    expect(f.runs()).toHaveLength(capture || context ? 1 : 0);
    if (capture || context) expect(f.runs()[0]).toMatchObject({ state: 'ENDED', closeReason: 'NATIVE_TURN_END' });
    const user = f.accepted('USER_PROMPT_SUBMITTED');
    const assistant = f.accepted('ASSISTANT_STOP_OBSERVED');
    if (capture) {
      expect(assistant).toMatchObject({ captureSourceId: user?.captureSourceId, sourceRevisionId: expect.any(String) });
      expect(f.core.stack.agentRuntime.inspectRun(f.runs()[0]!.runId)?.facts).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'SOURCE_RESULT', sourceId: user?.captureSourceId })]),
      );
    } else {
      expect(user).toBeNull();
      expect(assistant).toBeNull();
      expect(f.core.stack.db.get('SELECT count(*) AS count FROM se_connector_turns')).toEqual({ count: 0 });
    }
    const ended = f.runs()[0]?.closedAtMs;
    await f.complete();
    expect(f.runs()[0]?.closedAtMs).toBe(ended);
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toEqual(assistant);
    await f.restart();
    expect(f.runs()).toHaveLength(capture || context ? 1 : 0);
    if (capture || context) expect(f.runs()[0]).toMatchObject({ state: 'ENDED', closedAtMs: ended });
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toEqual(assistant);
  });

  it.each(['empty', 'throw'] as const)('preserves a completed Run when its body is %s', async (body) => {
    const f = await terminalFixture({ capture: true, context: true, body });
    await f.user();
    await f.complete();
    expect(f.runs()[0]).toMatchObject({ state: 'ENDED', closeReason: 'NATIVE_TURN_END' });
    expect(f.reads).toBe(1);
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toBeNull();
    await f.drain();
    await f.restart();
    expect(f.runs()[0]?.state).toBe('ENDED');
  });

  it('rejects wrong session or parent metadata without ending or creating a Run or reading a body', async () => {
    const f = await terminalFixture({ capture: true, context: true });
    await f.user();
    await f.complete(1, 'other-session');
    await f.complete(404);
    expect(f.runs()).toHaveLength(1);
    expect(f.runs()[0]?.state).toBe('OPEN');
    expect(f.reads).toBe(0);
    await f.complete();
    expect(f.runs()[0]?.state).toBe('ENDED');
  });

  it('drains an already accepted parent after terminal, revocation and an unsupported RunStop', async () => {
    const f = await terminalFixture({
      capture: true,
      context: true,
      beforeBody: (core) => {
        core.stack.dataLifecycle.revokeGrant(f.captureGrant!.permissionId);
        core.stack.dataLifecycle.revokeGrant(f.contextGrant!.permissionId);
      },
    });
    await f.user();
    const user = f.accepted('USER_PROMPT_SUBMITTED');
    expect(f.core.stack.agentRuntime.requestRunStop(f.runs()[0]!.runId).outcome).toBe('UNSUPPORTED_BY_CONNECTOR');
    expect(f.runs()[0]?.state).toBe('OPEN');
    await f.complete();
    await f.drain();
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toMatchObject({
      captureSourceId: user?.captureSourceId,
      permissionGeneration: user?.permissionGeneration,
      sourceRevisionId: expect.any(String),
    });
    expect(f.runs()[0]?.state).toBe('ENDED');
  });

  it('keeps a deleted old family separate from a new generation in the same native session', async () => {
    const f = await terminalFixture({ capture: true, context: true });
    await f.user();
    await f.drain();
    const old = f.accepted('USER_PROMPT_SUBMITTED')!;
    f.deleteSource(old.captureSourceId);
    await f.complete();
    expect(f.reads).toBe(0);
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toBeNull();
    await f.user(2);
    const current = f.accepted('USER_PROMPT_SUBMITTED', 2)!;
    expect(current.captureSourceId).not.toBe(old.captureSourceId);
    await f.complete();
    expect(f.reads).toBe(0);
    await f.complete(2);
    await f.drain();
    expect(f.reads).toBe(1);
    expect(f.accepted('ASSISTANT_STOP_OBSERVED', 2)).toMatchObject({ captureSourceId: current.captureSourceId, sourceRevisionId: expect.any(String) });
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toBeNull();
  });

  it('discards accepted old content deleted before drain instead of binding it to the new head', async () => {
    const f = await terminalFixture({ capture: true, context: false });
    await f.user();
    await f.drain();
    const old = f.accepted('USER_PROMPT_SUBMITTED')!;
    await f.core.stack.durableWorkRunner.withClaimsSuspended(async () => {
      await f.complete();
      expect(f.accepted('ASSISTANT_STOP_OBSERVED')?.sourceRevisionId).toBeNull();
      f.deleteSource(old.captureSourceId);
      await f.user(2);
    });
    await f.drain();
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toMatchObject({ captureSourceId: old.captureSourceId, sourceRevisionId: null });
    expect(f.accepted('USER_PROMPT_SUBMITTED', 2)?.captureSourceId).not.toBe(old.captureSourceId);
  });

  it('does not submit the prepared assistant body through a binding replaced after terminal', async () => {
    const f = await terminalFixture({
      capture: true,
      context: true,
      beforeBody: (core) => core.stack.agentGateway.rebindAgent(f.connection.agentRegistrationId).then(() => undefined),
    });
    await f.user();
    await f.complete();
    expect(f.runs()[0]?.state).toBe('ENDED');
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')).toBeNull();
  });

  it.each(['dispose', 'session.deleted'] as const)('serializes %s after a terminal whose body is still in flight', async (action) => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const f = await terminalFixture({
      capture: true,
      context: true,
      beforeBody: async () => {
        started();
        await gate;
      },
    });
    await f.user();
    const complete = f.complete();
    void complete.catch(() => undefined);
    await entered;
    expect(f.runs()[0]?.state).toBe('ENDED');
    let settled = false;
    const ending = (
      action === 'dispose' ? f.plugin.dispose() : f.plugin.event({ event: { type: 'session.deleted', properties: { info: { id: 'terminal-session' } } } })
    ).then(() => {
      settled = true;
    });
    try {
      await Promise.resolve();
      expect(settled).toBe(false);
    } finally {
      release();
      await Promise.all([complete, ending]);
    }
    await f.drain();
    expect(f.runs()).toHaveLength(1);
    expect(f.runs()[0]?.state).toBe('ENDED');
    expect(f.accepted('ASSISTANT_STOP_OBSERVED')?.sourceRevisionId).toEqual(expect.any(String));
  });
});
