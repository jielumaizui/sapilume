import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentConnectorCoreClient } from '@sapilume/agent-connector-bridge/core-client';
import { parseWorkBuddyHook } from '@sapilume/agent-connector-bridge/workbuddy-native';
import { readWorkBuddyTranscript } from '@sapilume/agent-connector-bridge/workbuddy-transcript-files';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { expect, it, vi } from 'vitest';
import { requestWorkBuddyContext } from '../../../../workbuddy-connector/dist/mcp.js';
import { handleWorkBuddyHook } from '../../../../workbuddy-connector/dist/hook.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, requireAgentProvider } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

it.runIf(process.platform === 'darwin')(
  'captures post-publication originals through real Core HTTP, deduplicates and respects revoke/delete',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapi-workbuddy-core-'));
    const profileRoot = join(root, 'profile');
    const project = join(profileRoot, 'projects', 'synthetic');
    mkdirSync(project, { recursive: true });
    const path = join(project, 's.jsonl');
    const dataDir = join(root, 'core');
    const installationId = 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d';
    const platform = new FakePlatformAdapter(dataDir);
    let core: RunningCore | undefined;
    try {
      core = await startCore({
        ...ISOLATED_AGENT_PROBES,
        dataDir,
        platform,
        port: await freePort(),
        autoOpen: false,
        workBuddyProfileRoot: profileRoot,
        workBuddyProbe: { probeWorkBuddy: async () => ({ desktop: { version: '99.0.0', error: null }, installationId, installationIdError: null }) },
        workBuddyHookProbe: { probeWorkBuddyHooks: async () => ({ configured: true, definitionDigest: 'sha256:synthetic-hook', error: null }) },
        modelTransport: async () => {
          throw new Error('REMOTE_FORBIDDEN');
        },
        publicWebTransport: {
          request: async () => {
            throw new Error('REMOTE_FORBIDDEN');
          },
        },
      });
      const connection = requireAgentProvider(core.stack.agentGateway.listAgents(), 'workbuddy');
      expect(connection.preference).toBe('disabled');
      core.stack.userControl.setAgentConnectionPreference(connection.agentRegistrationId, 'enabled');
      await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
      const client = await AgentConnectorCoreClient.connect({ dataDir, credentialReader: (service, account) => platform.credentials.read(service, account) });
      const userId = core.stack.userControl.getState().userId;
      const grant = () =>
        core!.stack.dataLifecycle.grantUse({
          useKind: 'NEW_CONVERSATION_CAPTURE',
          userId,
          scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
        });
      const capture = grant();
      const contextGrant = core.stack.dataLifecycle.grantUse({
        useKind: 'CONTEXT_DELIVERY',
        userId,
        scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
      });
      const delivery = vi.spyOn(client, 'deliverContext');
      const eventCalls = vi.spyOn(client, 'event');
      const gap = vi.fn();
      const readTranscript = vi.fn(readWorkBuddyTranscript);
      const run = (event: string, turnId = 't', extra = {}) =>
        handleWorkBuddyHook(
          parseWorkBuddyHook(
            Buffer.from(
              JSON.stringify({
                hook_event_name: event,
                session_id: 's',
                generation_id: turnId,
                cwd: project,
                transcript_path: path,
                prompt: 'flattenedtask',
                is_internal_continuation: false,
                final_stop_reason: 'completed',
                ...extra,
              }),
            ),
          ),
          {
            client,
            installationId,
            profileRoot,
            gap,
            readTranscript,
            writeResponse: async () => {},
            bindingSecret: async (account) => {
              const value = await platform.credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account);
              if (value === null) throw new Error('missing test credential');
              return value;
            },
          },
        );
      await run('UserPromptSubmit');
      expect(readTranscript).not.toHaveBeenCalled();
      expect(core.stack.db.all('SELECT status FROM se_connector_inbox')).toEqual([]);
      expect(delivery).toHaveBeenCalledOnce();
      await expect(delivery.mock.results[0]!.value).resolves.toMatchObject({ runId: expect.any(String), exposureId: expect.any(String) });
      const initial = await delivery.mock.results[0]!.value;
      const mcpPort = {
        client,
        installationId,
        bindingSecret: async (account: string) => (await platform.credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account))!,
      };
      const refresh = {
        runId: initial.runId!,
        baseExposureId: initial.exposureId!,
        requestId: '9a85e60d-5941-49c3-9c18-cb227e282361',
        queryText: 'synthetic refresh',
      };
      await expect(
        requestWorkBuddyContext(refresh, { 'workbuddy.ai/conversationId': 'foreign', 'workbuddy.ai/requestId': 't' }, mcpPort),
      ).resolves.toMatchObject({ outcome: 'REJECTED', detailCode: 'NATIVE_CONTEXT_BINDING_MISMATCH' });
      const refreshed = await requestWorkBuddyContext(refresh, { 'workbuddy.ai/conversationId': 's', 'workbuddy.ai/requestId': 't' }, mcpPort);
      await expect(
        client.requestRunContext(
          {
            ...refresh,
            agentType: 'workbuddy',
            surfaceId: 'desktop',
            connectorInstallationId: installationId,
            capabilityFingerprint: (await import('@sapilume/contracts/agent-connector-contract')).agentConnectorCapabilityFingerprint({
              agentType: 'workbuddy',
              surfaceId: 'desktop',
            }),
          },
          await mcpPort.bindingSecret(
            (
              await client.bootstrap({
                agentType: 'workbuddy',
                surfaceId: 'desktop',
                connectorInstallationId: installationId,
                capabilityFingerprint: (
                  await import('@sapilume/contracts/agent-connector-contract')
                ).agentConnectorCapabilityFingerprint({ agentType: 'workbuddy', surfaceId: 'desktop' }),
                nativeSessionId: 's',
                lifecycleSource: null,
              })
            ).bindingKeychainAccount!,
          ),
        ),
      ).resolves.toMatchObject({ outcome: 'REJECTED', detailCode: 'NATIVE_CONTEXT_BINDING_MISMATCH' });
      expect(refreshed).toMatchObject({ outcome: 'UNAVAILABLE', runId: initial.runId, exposureId: expect.any(String) });
      const original = '保留原文\n  second\r\nlast\n';
      writeFileSync(
        path,
        [
          {
            id: 'u',
            type: 'message',
            role: 'user',
            sessionId: 's',
            providerData: { startsNewUserRequest: true, conversationRequestId: 't' },
            content: `<user_query>${original}</user_query>`,
          },
          {
            id: 'a',
            parentId: 'u',
            type: 'message',
            role: 'assistant',
            sessionId: 's',
            status: 'completed',
            providerData: { conversationRequestId: 't' },
            content: 'original answer',
          },
          {
            id: 'a2',
            parentId: 'a',
            type: 'message',
            role: 'assistant',
            sessionId: 's',
            status: 'completed',
            providerData: { conversationRequestId: 't' },
            content: 'second exact answer\n  preserved',
          },
        ]
          .map((row) => JSON.stringify(row))
          .join('\n') + '\n',
      );
      const childRoot = join(project, 's', 'subagents');
      mkdirSync(childRoot, { recursive: true });
      const childPath = join(childRoot, 'agent-synthetic.jsonl');
      writeFileSync(
        childPath,
        [
          {
            id: 'cu',
            type: 'message',
            role: 'user',
            sessionId: 'child-session',
            providerData: { conversationRequestId: 'child-turn', rootRequestId: 't', agent: 'general-purpose' },
            content: [{ type: 'input_text', text: 'delegated input\n  not USER' }],
          },
          {
            id: 'ca',
            parentId: 'cu',
            type: 'message',
            role: 'assistant',
            sessionId: 'child-session',
            status: 'completed',
            providerData: { conversationRequestId: 'child-turn', isSubAgent: true },
            content: 'child exact answer',
          },
        ]
          .map((row) => JSON.stringify(row))
          .join('\n') + '\n',
      );
      const childMeta = { 'workbuddy.ai/conversationId': 'child-session', 'workbuddy.ai/requestId': 'child-turn' };
      const childRequest = {
        ...refresh,
        requestId: 'aa85e60d-5941-49c3-9c18-cb227e282361',
        baseExposureId: refreshed.exposureId!,
        queryText: 'child independent query',
      };
      const childContext = await requestWorkBuddyContext(childRequest, childMeta, mcpPort);
      expect(childContext).toMatchObject({ outcome: 'UNAVAILABLE', runId: initial.runId, exposureId: expect.any(String) });
      expect(childContext.exposureId).not.toBe(refreshed.exposureId);
      expect(await requestWorkBuddyContext(childRequest, childMeta, mcpPort)).toEqual(childContext);
      expect(await requestWorkBuddyContext(childRequest, { 'workbuddy.ai/conversationId': 's', 'workbuddy.ai/requestId': 't' }, mcpPort)).toMatchObject({
        outcome: 'REJECTED',
        detailCode: 'AGENT_RUNTIME_CONTEXT_REQUEST_CONFLICT',
      });
      core.stack.dataLifecycle.revokeGrant(contextGrant.permissionId);
      await expect(
        requestWorkBuddyContext(
          { ...childRequest, requestId: 'bb85e60d-5941-49c3-9c18-cb227e282361', baseExposureId: childContext.exposureId! },
          childMeta,
          mcpPort,
        ),
      ).resolves.toMatchObject({ outcome: 'REJECTED', detailCode: 'CONTEXT_DELIVERY_DENIED' });
      await run('SubagentStop', 'child-turn', { agent_id: 'agent-synthetic', transcript_path: childPath });
      await run('Stop');
      await run('FinalStop');
      await run('FinalStop');
      expect(gap).not.toHaveBeenCalled();
      const acceptedOutput = eventCalls.mock.calls.at(-1)!;
      await expect(client.event({ ...acceptedOutput[0], payload: 'mutated synthetic output' }, acceptedOutput[1])).resolves.toMatchObject({
        outcome: 'SOURCE_EVENT_CONFLICT',
      });
      for (let pass = 0; pass < 8; pass++) await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
      const rows = core.stack.db.all('SELECT status FROM se_connector_inbox');
      expect(rows).toEqual(Array.from({ length: 5 }, () => ({ status: 'committed' })));
      const events = core.stack.db.all<{ kind: string; native: string | null }>(
        'SELECT event_kind AS kind, native_event_json AS native FROM se_connector_turns',
      );
      expect(events.filter((row) => row.kind === 'USER_PROMPT_SUBMITTED')).toHaveLength(1);
      expect(events.filter((row) => row.native && JSON.parse(row.native).role === 'DELEGATED_INPUT')).toHaveLength(1);
      expect(core.stack.db.all('SELECT run_id FROM ar_run_coordination_records')).toHaveLength(1);
      const scope = core.stack.sourceEvidence.connectorCapture.conversationScope({
        userId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: installationId,
        nativeSessionId: 's',
        nativeTurnId: 't',
      });
      expect(scope.sourceId).not.toBeNull();
      const chunks = core.stack.db.all('SELECT payload FROM se_content_objects WHERE payload IS NOT NULL') as { payload: Buffer }[];
      expect(chunks.map((row) => Buffer.from(row.payload).toString('utf8'))).toEqual(
        expect.arrayContaining([original, 'original answer', 'second exact answer\n  preserved', 'delegated input\n  not USER', 'child exact answer']),
      );
      expect(core.stack.db.all('SELECT role, COUNT(*) AS count FROM se_evidence GROUP BY role ORDER BY role')).toEqual([
        { role: 'AGENT_GENERATED', count: 4 },
        { role: 'USER', count: 1 },
      ]);
      // Real native history reader -> Source import owner -> canonical live identity.
      // A complete backfill must not duplicate any of the five live messages.
      core.stack.dataLifecycle.grantUse({ useKind: 'CONVERSATION_HISTORY_READ', userId, scope: exactDataUseScope({ agent: connection.agentRegistrationId }) });
      const history = core.stack.sourceEvidence.conversationHistory;
      const stream = history.registerHistoryStream({
        userId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: installationId,
        nativeSessionId: 's',
        surfaceId: 'desktop',
        readerId: 'workbuddy-native-transcript',
        readerVersion: 2,
      });
      await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: true });
      const range = history.listHistoryRanges(stream.historyStreamId).find((value) => value.nativeRangeKey === 'request:t')!;
      expect(range).toMatchObject({ fidelity: 'ORIGINAL_COMPLETE', plannedEventCount: 5 });
      const operation = history.requestHistoryImport({ userId, historyStreamId: stream.historyStreamId, historyRangeIds: [range.historyRangeId] });
      const claim = history.claimDue(Date.now() + 100, 20).find((value) => value.workId === operation.operationId)!;
      expect(claim).toBeDefined();
      await history.executeClaim(claim, new AbortController().signal);
      expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({ importState: 'IMPORTED', importedEventCount: 5 });
      expect(core.stack.db.all('SELECT connector_turn_id FROM se_connector_turns')).toHaveLength(5);
      expect(core.stack.db.all('SELECT run_id FROM ar_run_coordination_records')).toHaveLength(1);
      core.stack.dataLifecycle.revokeGrant(capture.permissionId);
      readTranscript.mockClear();
      // Accepted turn replay remains drainable; a new turn cannot read content after revocation.
      await run('FinalStop', 'new-unaccepted-turn');
      expect(readTranscript).not.toHaveBeenCalled();
      grant();
      const target = core.stack.sourceEvidence.findSourceDeletionTarget(scope.sourceId!);
      expect(target).not.toBeNull();
      core.stack.sourceDeletionCommands.request({ sourceId: scope.sourceId!, expectedSourceGeneration: target!.sourceGeneration });
      readTranscript.mockClear();
      await run('FinalStop');
      expect(readTranscript).not.toHaveBeenCalled();
    } finally {
      if (core !== undefined) await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
