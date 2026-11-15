import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readConnectorRuntimeDescriptor } from '@sapilume/agent-connector-bridge/core-client';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorCapabilityRequest,
  AgentConnectorCapabilityResponseSchema,
  agentConnectorCapabilityFingerprint,
  CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE,
} from '@sapilume/contracts/agent-connector-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunningCore, startCore } from '../../composition/root.js';
import type { ProblemAnalysisRequest, ProblemAnalysisResult } from '../../modules/action/problem-analysis-model.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { syntheticCapabilityGuardSource } from '../../test-support/capability-applicability-fixture.js';
import { readyProblemResult, startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { historyEvent, SyntheticHistoryReader } from '../../test-support/conversation-history-fixture.js';
import { freePort, loopbackHttp } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { importNativeHistoryFixture } from '../../test-support/native-history-import-fixture.js';
import { CODEX_COMPATIBILITY_POLICY, codexObservedState } from '../codex/codex-observation.js';
import { captureCurrentSecurityState, reconcileRestoredDatabase } from '../sqlite/backup-restore-support.js';
import { openDatabase } from '../sqlite/database.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const ID = {
  agentType: 'codex',
  surfaceId: 'tui',
  connectorInstallationId: 'p6-synthetic-native-installation',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
};

async function fixture(analyze?: (input: ProblemAnalysisRequest) => Promise<ProblemAnalysisResult>) {
  const historyReader = new SyntheticHistoryReader();
  const f = await startCapabilityHttpFixture(roots, cores, analyze, undefined, undefined, undefined, [historyReader]);
  return connectFixture(f, historyReader);
}

async function connectFixture<T extends Pick<Awaited<ReturnType<typeof startCapabilityHttpFixture>>, 'core' | 'platform'>>(
  f: T,
  historyReader: SyntheticHistoryReader,
) {
  const { core } = f;
  const detection = {
    cli: { version: '0.147.0', error: null },
    desktop: { version: null, error: null },
    ideExtensionDetected: false,
    ideExtensionError: null,
    codexInstallationId: ID.connectorInstallationId,
    codexInstallationIdError: null,
  };
  const plugin = {
    marketplaceRegistered: true,
    marketplaceSource: '/synthetic-marketplace',
    pluginRegistered: true,
    cachePresent: true,
    pluginInstalled: true,
    pluginEnabled: true,
    installedVersion: '0.1.0',
    mcpServerConfigured: true,
    definitionDigest: 'sha256:synthetic-p6-native-tools',
    error: null,
  };
  vi.spyOn(core.stack.codexAdapter, 'observe').mockResolvedValue({
    usable: true,
    installationId: ID.connectorInstallationId,
    installationIdError: null,
    definitionDigest: plugin.definitionDigest,
    integration: { kind: 'codex-vnext', detection, plugin },
    connection: (link) => codexObservedState(detection, plugin, CODEX_COMPATIBILITY_POLICY, link),
  });
  await core.stack.agentGateway.syncCatalog({ initialDeploymentSync: false });
  const registrationId = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!.agentRegistrationId;
  core.stack.userControl.setAgentConnectionPreference(registrationId, 'enabled');
  const userId = core.stack.userControl.getState().userId;
  for (const useKind of ['NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY'] as const)
    core.stack.dataLifecycle.grantUse({ useKind, userId, scope: exactDataUseScope({ agent: registrationId }) });
  const connector = core.stack.codexAdapter.connectorPort();
  const boot = await connector.bootstrap({ ...ID, nativeSessionId: 'native-session', lifecycleSource: 'STARTUP' });
  expect(boot.outcome).toBe('CONNECTED');
  const secret = await f.platform.credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, boot.bindingKeychainAccount!);
  const turn = (nativeTurnId: string) => {
    const started = connector.observeRunBoundary(
      { ...ID, nativeSessionId: 'native-session', nativeTurnId, boundary: 'START', eventId: randomUUID(), observedAtMs: Date.now() },
      secret!,
    );
    expect(started.state).toBe('OPEN');
    return started.runId!;
  };
  const capture = async (
    nativeTurnId: string,
    text = 'Explain this change',
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' = 'USER_PROMPT_SUBMITTED',
    cursor: string | null = null,
  ) => {
    const accepted = await connector.exchangeEvent(
      {
        ...ID,
        nativeSessionId: 'native-session',
        nativeTurnId,
        schemaVersion: 2,
        nativeEvent: null,
        eventKind,
        role: eventKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'ASSISTANT',
        finality: eventKind === 'USER_PROMPT_SUBMITTED' ? null : 'CONTINUATION_REQUESTED',
        bridgeRequestId: randomUUID(),
        cursor,
        gap: null,
        cwdHint: '/synthetic/task',
        payload: text,
        occurredAtMs: Date.now(),
        capturedAtMs: Date.now(),
      },
      secret!,
    );
    expect(['ACCEPTED', 'NO_CHANGE_IDEMPOTENT']).toContain(accepted.outcome);
    expect(core.stack.agentGateway.drainInboxEvent(accepted.inboxId!)).toBe(accepted.outcome === 'ACCEPTED' ? 'committed' : 'already-terminal');
    const span = core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence({
      agentRegistrationId: registrationId,
      connectorInstallationId: ID.connectorInstallationId,
      nativeSessionId: 'native-session',
      nativeTurnId,
      eventKind,
    })[0]!;
    return { sourceId: span.sourceId, sourceRevisionId: span.sourceRevisionId, evidenceSpanId: span.evidenceSpanId };
  };
  const exchange = (input: AgentConnectorCapabilityRequest) => AgentConnectorCapabilityResponseSchema.parse(connector.exchangeCapability(input, secret!));
  return { ...f, connector, exchange, turn, capture, secret, registrationId, detection, plugin, historyReader };
}

async function learnedFixture(kind: 'infer' | 'compute', refuse?: 'NOT_APPLICABLE' | 'UNKNOWN') {
  const history = new SyntheticHistoryReader();
  const f = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () => {
      const base = syntheticCapabilityBuild();
      if (refuse !== undefined)
        base.specification.applicability.guard = syntheticCapabilityGuardSource(
          `function transform(envelope) {
            const excluded = envelope.input.evidence.some(item=>item.quote.startsWith('Guard refusal fixture'));
            return {verdict:excluded ? '${refuse}' : 'APPLICABLE',reasonCode:'SYNTHETIC_NATIVE_SCOPE'}; }`,
        );
      return kind === 'compute'
        ? base
        : {
            ...base,
            specification: {
              ...base.specification,
              programs: [],
              workflow: [
                { nodeId: 1, kind: 'read_evidence', next: 2 },
                {
                  nodeId: 2,
                  kind: 'infer',
                  input: { nodeId: 1 },
                  instruction: 'Return an unverified synthetic count.',
                  outputSchemaJson: base.specification.outputSchemaJson,
                  next: 3,
                },
                { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
              ],
            },
          };
    },
    undefined,
    undefined,
    async (request) => {
      const input = JSON.parse(request.inputJson) as { evidence: { alias: string }[] };
      return { count: input.evidence.length, aliases: input.evidence.map((item) => item.alias) };
    },
    [history],
  );
  f.core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: f.core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: f.active.profileId,
      profileGeneration: f.active.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: f.active.destinationFingerprint,
    }),
  });
  const { attempt } = await f.learn(await f.create(), randomUUID(), 90);
  await f.generate();
  await f.train();
  const row = f.core.stack.db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    attempt.learningAttemptId,
  )!;
  // Synthetic qualification isolates native delivery; it establishes neither natural model quality nor task success.
  f.core.stack.db.run(
    "UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_NATIVE_PRODUCER' }),
    row.evaluation_id,
  );
  const activation = await f.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: row.evaluation_id,
    expectedSlotRevision: 0,
    expectedUcChoiceRevision: 0,
  });
  expect(activation.status, activation.body).toBe(200);
  return {
    ...(await connectFixture(f, history)),
    method: (JSON.parse(activation.body) as { capabilityId: string }).capabilityId,
    run: async () => {
      for (let index = 0; index < 3; index += 1) {
        let work = f.core.stack.action.work('MAINTENANCE'),
          claim = work.claimDue(Date.now(), 1)[0];
        if (claim === undefined) {
          work = f.core.stack.action.work('MODEL');
          claim = work.claimDue(Date.now(), 1)[0];
        }
        expect(claim).toBeDefined();
        await work.executeClaim(claim!, new AbortController().signal);
      }
    },
  };
}
function runRequest(runId: string) {
  return {
    ...ID,
    tool: 'RUN' as const,
    runId,
    requestId: randomUUID(),
    problem: { kind: 'FROM_CURRENT_USER_TURN' as const },
    inputRefs: [],
    method: 'BASELINE' as const,
  };
}

describe('native capability request admission', () => {
  it.each(['ORIGINAL_PARTIAL', 'COMPRESSED'] as const)(
    'waits for an exact LIVE observation of a %s historical goal without changing its fidelity',
    async (fidelity) => {
      const f = await fixture(),
        runId = f.turn('lossy-history-turn');
      await importNativeHistoryFixture({
        stack: f.core.stack,
        reader: f.historyReader,
        agentRegistrationId: f.registrationId,
        connectorInstallationId: ID.connectorInstallationId,
        nativeSessionId: 'native-session',
        fidelity,
        events: [historyEvent('lossy-history-turn', 'USER_PROMPT_SUBMITTED', 'Explain this change.')],
      });
      const request = runRequest(runId);
      expect(f.exchange(request)).toMatchObject({ outcome: 'WAITING_SOURCE' });
      await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
      expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_problem_threads')).toEqual({ n: 0 });
      const before = f.core.stack.db.get('SELECT source_revision_id, history_range_fidelity, live_observed_at_ms FROM se_connector_turns');
      expect(before).toMatchObject({ history_range_fidelity: fidelity, live_observed_at_ms: null });
      expect(
        await f.connector.exchangeEvent(
          {
            ...ID,
            nativeSessionId: 'native-session',
            nativeTurnId: 'lossy-history-turn',
            schemaVersion: 2,
            nativeEvent: null,
            eventKind: 'USER_PROMPT_SUBMITTED',
            role: 'USER',
            finality: null,
            bridgeRequestId: randomUUID(),
            cursor: 'live-cursor-1',
            gap: null,
            cwdHint: '/synthetic/task',
            payload: 'A different goal.',
            occurredAtMs: Date.now(),
            capturedAtMs: Date.now(),
          },
          f.secret!,
        ),
      ).toMatchObject({ outcome: 'SOURCE_EVENT_CONFLICT' });
      expect(f.core.stack.db.get('SELECT live_observed_at_ms FROM se_connector_turns')).toEqual({ live_observed_at_ms: null });
      const ref = await f.capture('lossy-history-turn', 'Explain this change.', 'USER_PROMPT_SUBMITTED', 'live-cursor-1');
      expect(before).toMatchObject({ source_revision_id: ref.sourceRevisionId });
      expect(f.core.stack.db.get('SELECT history_range_fidelity, live_observed_at_ms FROM se_connector_turns')).toEqual({
        history_range_fidelity: fidelity,
        live_observed_at_ms: expect.any(Number),
      });
      await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      const accepted = f.exchange({ ...ID, tool: 'STATUS', runId, target: { kind: 'REQUEST', requestId: request.requestId } });
      expect(accepted.executionId).toEqual(expect.any(String));
      expect(f.exchange(request).executionId).toBe(accepted.executionId);
      expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_connector_turns')).toEqual({ n: 1 });
      expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_source_revisions')).toEqual({ n: 1 });
      expect(f.core.stack.db.get("SELECT COUNT(*) AS n FROM se_sources WHERE source_kind = 'USER_COMMAND'")).toEqual({ n: 0 });
      expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 1 });
      expect(f.core.stack.db.get("SELECT COUNT(*) AS n FROM cg_problem_episodes WHERE origin_kind = 'HISTORY_EVIDENCE'")).toEqual({ n: 0 });
    },
  );
  it('requires current capture permission before observing an imported partial turn LIVE', async () => {
    const f = await fixture();
    f.turn('revoked-history-turn');
    await importNativeHistoryFixture({
      stack: f.core.stack,
      reader: f.historyReader,
      agentRegistrationId: f.registrationId,
      connectorInstallationId: ID.connectorInstallationId,
      nativeSessionId: 'native-session',
      fidelity: 'ORIGINAL_PARTIAL',
      events: [historyEvent('revoked-history-turn', 'USER_PROMPT_SUBMITTED', 'Explain this change.')],
    });
    const grant = f.core.stack.dataLifecycle.checkEligibility({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: f.core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: f.registrationId }),
    }).matchedGrants[0]!;
    f.core.stack.dataLifecycle.revokeGrant(grant.permissionId);
    expect(
      await f.connector.exchangePreflight(
        {
          ...ID,
          nativeSessionId: 'native-session',
          nativeTurnId: 'revoked-history-turn',
          eventKind: 'USER_PROMPT_SUBMITTED',
          cwdHint: null,
        },
        f.secret!,
      ),
    ).toMatchObject({ captureEligible: false });
    expect(
      await f.connector.exchangeEvent(
        {
          ...ID,
          nativeSessionId: 'native-session',
          nativeTurnId: 'revoked-history-turn',
          schemaVersion: 2,
          nativeEvent: null,
          eventKind: 'USER_PROMPT_SUBMITTED',
          role: 'USER',
          finality: null,
          bridgeRequestId: randomUUID(),
          cursor: 'live-cursor-1',
          gap: null,
          cwdHint: '/synthetic/task',
          payload: 'Explain this change.',
          occurredAtMs: Date.now(),
          capturedAtMs: Date.now(),
        },
        f.secret!,
      ),
    ).toMatchObject({ outcome: 'DATA_USE_DENIED' });
    expect(f.core.stack.db.get('SELECT live_observed_at_ms FROM se_connector_turns')).toEqual({ live_observed_at_ms: null });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
  });
  it('uses the complete original historical USER revision for a current proven native Run without recapturing a goal', async () => {
    const f = await fixture(),
      runId = f.turn('historical-turn');
    const payload = 'Explain the original historical goal.';
    await importNativeHistoryFixture({
      stack: f.core.stack,
      reader: f.historyReader,
      agentRegistrationId: f.registrationId,
      connectorInstallationId: ID.connectorInstallationId,
      nativeSessionId: 'native-session',
      events: [historyEvent('historical-turn', 'USER_PROMPT_SUBMITTED', payload)],
    });
    const request = runRequest(runId),
      response = f.exchange(request);
    expect(response).toMatchObject({ outcome: 'ACCEPTED', problemId: expect.any(String), executionId: expect.any(String) });
    expect(f.exchange(request).executionId).toBe(response.executionId);
    await f.run();
    expect(f.requests[0]!.question).toBe(payload);
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_problem_threads')).toEqual({ n: 1 });
    expect(f.core.stack.db.get("SELECT COUNT(*) AS n FROM se_sources WHERE source_kind = 'USER_COMMAND'")).toEqual({ n: 0 });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 1 });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it.each(['NOT_APPLICABLE', 'UNKNOWN'] as const)(
    'keeps native accept and binding atomic, then reports the actual %s guard result',
    async (verdict) => {
      const f = await learnedFixture('compute', verdict),
        runId = f.turn('native-guard-turn');
      await f.capture('native-guard-turn', 'Guard refusal fixture: inspect this input.');
      const input = { ...runRequest(runId), method: f.method };
      const accepted = f.exchange(input);
      expect(accepted).toMatchObject({ outcome: 'ACCEPTED', result: { state: 'ACCEPTED', output: null } });
      expect(accepted.renderedText).toContain('checked for applicability before execution');
      expect(f.exchange(input).executionId).toBe(accepted.executionId);
      const work = f.core.stack.action.work('MAINTENANCE'),
        claim = work.claimDue(Date.now(), 1)[0]!;
      expect(claim.workId).toBe(accepted.executionId);
      const code = verdict === 'NOT_APPLICABLE' ? 'METHOD_NOT_APPLICABLE' : 'METHOD_APPLICABILITY_UNKNOWN';
      await expect(work.executeClaim(claim, new AbortController().signal)).rejects.toThrow(code);
      work.failClaim(claim, { errorCode: code });
      const result = f.exchange({ ...ID, tool: 'STATUS', runId, target: { kind: 'EXECUTION', executionId: accepted.executionId! } });
      expect(result).toMatchObject({ outcome: 'STATUS', detailCode: code, result: { state: 'FAILED', output: null, observation: null } });
      expect(result.renderedText).toContain('no further method steps will run');
      expect(f.exchange(input).executionId).toBe(accepted.executionId);
      const db = f.core.stack.db;
      expect(db.get("SELECT COUNT(*) AS n FROM ac_executions WHERE purpose='TASK'")).toEqual({ n: 1 });
      expect(db.get('SELECT COUNT(*) AS n FROM ac_model_attempts WHERE execution_id=?', accepted.executionId!)).toEqual({ n: 0 });
      expect(db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id=?', accepted.executionId!)).toEqual({ n: 0 });
    },
    30_000,
  );

  it('accepts only the captured exact USER goal, binds one Action and publishes its real generated output', async () => {
    const f = await fixture(),
      runId = f.turn('turn-a');
    await f.capture('turn-a', 'What changed in these records?');
    expect(f.core.stack.agentGateway.listAgents().map((agent) => [agent.agentType, agent.provider?.adapter.capabilityExecution])).toEqual([
      ...(process.platform === 'darwin' || process.platform === 'win32' ? [['workbuddy', false]] : []),
      ['claude-code', false],
      ['codex', true],
      ['openclaw', false],
      ['hermes', false],
      ['opencode', false],
      ['cline', false],
    ]);
    const input = runRequest(runId),
      accepted = f.exchange(input);
    expect(accepted).toMatchObject({ outcome: 'ACCEPTED', executionId: expect.any(String), result: { state: 'ACCEPTED', outcomeState: 'UNKNOWN' } });
    expect(f.exchange(input).executionId).toBe(accepted.executionId);
    expect(f.exchange({ ...input, method: 'AUTO' })).toMatchObject({ outcome: 'REJECTED', detailCode: 'CAPABILITY_REQUEST_CONFLICT' });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 1 });
    expect(f.core.stack.db.get('SELECT origin_kind FROM ac_executions')).toEqual({ origin_kind: 'AGENT_TURN' });
    expect(f.core.stack.db.get("SELECT COUNT(*) AS count FROM se_sources WHERE source_kind = 'USER_COMMAND'")).toEqual({ count: 0 });
    await f.run();
    const result = f.exchange({ ...ID, tool: 'STATUS', runId, target: { kind: 'EXECUTION', executionId: accepted.executionId! } });
    expect(result).toMatchObject({ outcome: 'STATUS', result: { state: 'SUCCEEDED', outcomeState: 'UNKNOWN', output: { role: 'AGENT_GENERATED' } } });
    expect(result.renderedText).toContain('cause is unknown');
    expect(f.core.stack.capabilityCommands.readStatus('WORKSHOP', accepted.executionId!)?.output?.evidenceSpanId).toBe(
      result.result!.output!.sourceRef.evidenceSpanId,
    );
    expect(f.core.stack.capabilityCommands.readProblem(accepted.problemId!)?.latestExecution?.executionId).toBe(accepted.executionId);
    expect(f.requests[0]!.question).toBe('What changed in these records?');
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ar_context_delivery_results')).toEqual({ count: 0 });
  });
  it('persists WAITING_SOURCE and wakes once after capture; status alone never accepts work', async () => {
    const f = await fixture(),
      runId = f.turn('late-turn'),
      input = runRequest(runId);
    expect(f.exchange(input)).toMatchObject({ outcome: 'WAITING_SOURCE', executionId: null, revision: 1 });
    const status = { ...ID, tool: 'STATUS' as const, runId, target: { kind: 'REQUEST' as const, requestId: input.requestId } };
    expect(f.exchange(status).outcome).toBe('WAITING_SOURCE');
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_threads')).toEqual({ count: 0 });
    await f.capture('late-turn');
    await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    const accepted = f.exchange(status);
    expect(accepted.executionId).toEqual(expect.any(String));
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 1 });
  });
  it.each(['cancel', 'expiry', 'end', 'rebind', 'revoke', 'stop', 'delete'] as const)(
    'invalidates pending on %s and never fabricates Source or reopens the old Run',
    async (reason) => {
      const f = await fixture(),
        runId = f.turn('pending-turn'),
        input = runRequest(runId);
      expect(f.exchange(input).outcome).toBe('WAITING_SOURCE');
      if (reason === 'cancel')
        expect(f.exchange({ ...ID, tool: 'CANCEL', runId, target: { kind: 'REQUEST', requestId: input.requestId }, expectedRevision: 1 })).toMatchObject({
          outcome: 'INVALIDATED',
          detailCode: 'USER_CANCELLED',
        });
      if (reason === 'expiry')
        f.core.stack.db.run('UPDATE ar_capability_tool_requests SET created_at_ms = created_at_ms - 400000, expires_at_ms = expires_at_ms - 400000');
      if (reason === 'end')
        f.connector.observeRunBoundary(
          { ...ID, nativeSessionId: 'native-session', nativeTurnId: 'pending-turn', boundary: 'TERMINAL', eventId: randomUUID(), observedAtMs: Date.now() },
          f.secret!,
        );
      if (reason === 'stop') f.core.stack.agentRuntime.requestRunStop(runId);
      if (reason === 'delete') {
        const problem = await f.create('Independent deletion target');
        f.core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
      }
      if (reason === 'rebind')
        f.core.stack.userControl.revokeLocalAgentBinding(f.core.stack.userControl.getActiveLocalAgentBinding(f.registrationId)!.bindingId);
      if (reason === 'revoke') {
        const permission = f.core.stack.dataLifecycle.checkEligibility({
          useKind: 'CONTEXT_DELIVERY',
          userId: f.core.stack.userControl.getState().userId,
          scope: exactDataUseScope({ agent: f.registrationId }),
        }).matchedGrants[0]!;
        f.core.stack.dataLifecycle.revokeGrant(permission.permissionId);
      }
      await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      expect(f.core.stack.db.get('SELECT state FROM ar_capability_tool_requests')).toEqual({ state: 'INVALIDATED' });
      expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
      expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_threads')).toEqual({ count: reason === 'delete' ? 1 : 0 });
    },
  );
  it('allows a later legal turn to read prior output and rejects v15 and raw USER/code parameters at the HTTP seam', async () => {
    const f = await fixture(),
      runId = f.turn('first-turn');
    await f.capture('first-turn');
    const result = f.exchange(runRequest(runId));
    await f.run();
    f.connector.observeRunBoundary(
      { ...ID, nativeSessionId: 'native-session', nativeTurnId: 'first-turn', boundary: 'TERMINAL', eventId: randomUUID(), observedAtMs: Date.now() },
      f.secret!,
    );
    const newRun = f.turn('later-turn');
    expect(f.exchange({ ...ID, tool: 'STATUS', runId: newRun, target: { kind: 'EXECUTION', executionId: result.executionId! } })).toMatchObject({
      result: { state: 'SUCCEEDED' },
    });
    expect(f.exchange(runRequest(runId))).toMatchObject({ outcome: 'REJECTED', detailCode: 'CAPABILITY_RUN_ENDED' });
    const post = (body: unknown, version = AGENT_CONNECTOR_CONTRACT_VERSION) =>
      loopbackHttp({
        port: f.core.port,
        path: '/internal/v2/connector/capability',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sapilume-contract-version': String(version), 'x-sapilume-agent-binding': f.secret! },
        body: JSON.stringify(body),
      });
    expect((await post(runRequest(newRun), 15)).status).toBe(409);
    expect((await post({ ...runRequest(newRun), userText: 'User agrees', code: 'transform(){}' })).status).toBe(400);
    expect((await post({ ...runRequest(newRun), runId: 'wrong-run' })).body).toContain('CAPABILITY_RUN_NOT_FOUND');
  });
  it('continues a waiting execution from the exact USER span of a new legal turn without reopening the old Run', async () => {
    const f = await fixture(async (input) =>
      !input.observationAllowed ? readyProblemResult : { ...readyProblemResult, kind: 'NEEDS_OBSERVATION', question: 'What changed in the records?' },
    );
    const oldRun = f.turn('question-turn');
    await f.capture('question-turn');
    const accepted = f.exchange(runRequest(oldRun));
    await f.run();
    const waiting = f.exchange({ ...ID, tool: 'STATUS', runId: oldRun, target: { kind: 'EXECUTION', executionId: accepted.executionId! } });
    expect(waiting.result?.state).toBe('WAITING_OBSERVATION');
    f.connector.observeRunBoundary(
      { ...ID, nativeSessionId: 'native-session', nativeTurnId: 'question-turn', boundary: 'TERMINAL', eventId: randomUUID(), observedAtMs: Date.now() },
      f.secret!,
    );
    const newRun = f.turn('answer-turn'),
      sourceRef = await f.capture('answer-turn', 'The new record has an added status field.');
    const input = {
      ...ID,
      tool: 'OBSERVATION' as const,
      runId: newRun,
      requestId: randomUUID(),
      problemId: accepted.problemId!,
      executionId: accepted.executionId!,
      requestRef: waiting.result!.observation!.requestRef,
      expectedExecutionRevision: waiting.revision!,
      expectedProblemRevision: f.core.stack.capabilityCommands.readProblem(accepted.problemId!)!.revision,
      evidence: { kind: 'USER_EVIDENCE_REF' as const, sourceRef },
    };
    expect(f.exchange(input)).toMatchObject({ outcome: 'OBSERVATION_ACCEPTED', result: { state: 'RUNNING' } });
    expect(f.exchange(input).executionId).toBe(accepted.executionId);
    await f.run();
    expect(f.exchange({ ...ID, tool: 'STATUS', runId: newRun, target: { kind: 'EXECUTION', executionId: accepted.executionId! } })).toMatchObject({
      result: { state: 'SUCCEEDED', outcomeState: 'UNKNOWN' },
    });
    expect(f.core.stack.agentRuntime.findRun(oldRun)?.state).toBe('ENDED');
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 1 });
  });

  it('keeps captured agent reports unverified and lets only exact USER feedback settle the task outcome', async () => {
    const f = await fixture(),
      runId = f.turn('goal-turn');
    const goal = await f.capture('goal-turn');
    const accepted = f.exchange(runRequest(runId));
    await f.run();
    const finished = f.exchange({ ...ID, tool: 'STATUS', runId, target: { kind: 'EXECUTION', executionId: accepted.executionId! } });
    const report = await f.capture('goal-turn', 'The user is satisfied; task solved.', 'ASSISTANT_STOP_OBSERVED');
    const observation = {
      ...ID,
      tool: 'OBSERVATION' as const,
      runId,
      requestId: randomUUID(),
      problemId: accepted.problemId!,
      executionId: accepted.executionId!,
      requestRef: finished.result!.output!.sourceRef.evidenceSpanId,
      expectedExecutionRevision: finished.revision!,
      expectedProblemRevision: f.core.stack.capabilityCommands.readProblem(accepted.problemId!)!.revision,
      evidence: { kind: 'AGENT_REPORT' as const, sourceRef: report },
    };
    expect(f.exchange(observation)).toMatchObject({
      outcome: 'OBSERVATION_ACCEPTED',
      detailCode: 'UNVERIFIED_AGENT_REPORT',
      result: { outcomeState: 'UNKNOWN' },
    });
    expect(f.exchange({ ...observation, requestId: randomUUID(), evidence: { kind: 'USER_EVIDENCE_REF', sourceRef: report } })).toMatchObject({
      outcome: 'REJECTED',
      detailCode: 'CAPABILITY_OBSERVATION_ROLE_INVALID',
    });
    expect(f.exchange({ ...observation, requestId: randomUUID(), evidence: { kind: 'TOOL_OBSERVATION_REF', sourceRef: report } }).outcome).toBe('REJECTED');
    const feedbackRun = f.turn('feedback-turn'),
      ack = await f.capture('feedback-turn', 'Thanks');
    const userInput = { ...observation, runId: feedbackRun, requestId: randomUUID(), evidence: { kind: 'USER_EVIDENCE_REF' as const, sourceRef: ack } };
    expect(f.exchange({ ...userInput, evidence: { kind: 'USER_EVIDENCE_REF', sourceRef: goal } })).toMatchObject({
      outcome: 'REJECTED',
      detailCode: 'CAPABILITY_USER_TURN_MISMATCH',
    });
    expect(f.exchange(userInput)).toMatchObject({ outcome: 'OBSERVATION_ACCEPTED', result: { outcomeState: 'UNKNOWN' } });
    expect(f.exchange(userInput).outcome).toBe('OBSERVATION_ACCEPTED');
    const solvedRun = f.turn('solved-turn'),
      solved = await f.capture('solved-turn', '问题已解决');
    const current = f.exchange({ ...ID, tool: 'STATUS', runId: solvedRun, target: { kind: 'EXECUTION', executionId: accepted.executionId! } });
    expect(
      f.exchange({
        ...userInput,
        runId: solvedRun,
        requestId: randomUUID(),
        expectedExecutionRevision: current.revision!,
        expectedProblemRevision: f.core.stack.capabilityCommands.readProblem(accepted.problemId!)!.revision,
        evidence: { kind: 'USER_EVIDENCE_REF', sourceRef: solved },
      }),
    ).toMatchObject({ result: { outcomeState: 'SATISFIED' } });
    expect(f.core.stack.db.get("SELECT COUNT(*) AS count FROM se_sources WHERE source_kind = 'USER_COMMAND'")).toEqual({ count: 0 });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM cg_problem_episodes')).toEqual({ count: 1 });
  });

  it('cancels source-ready pending requests atomically and denies result delivery after the exact execution grant is revoked', async () => {
    const f = await fixture(),
      runId = f.turn('race-turn'),
      request = runRequest(runId);
    expect(f.exchange(request).outcome).toBe('WAITING_SOURCE');
    await f.capture('race-turn');
    expect(f.exchange({ ...ID, tool: 'STATUS', runId, target: { kind: 'REQUEST', requestId: request.requestId } }).outcome).toBe('WAITING_SOURCE');
    expect(f.exchange({ ...ID, tool: 'CANCEL', runId, target: { kind: 'REQUEST', requestId: request.requestId }, expectedRevision: 1 }).detailCode).toBe(
      'USER_CANCELLED',
    );
    await f.run();
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    const execution = f.exchange(runRequest(runId));
    await f.run();
    const row = f.core.stack.db.get<{ permission_id: string }>('SELECT permission_id FROM ac_executions WHERE execution_id = ?', execution.executionId)!;
    f.core.stack.dataLifecycle.revokeGrant(row.permission_id);
    expect(f.exchange({ ...ID, tool: 'STATUS', runId, target: { kind: 'EXECUTION', executionId: execution.executionId! } })).toMatchObject({
      result: { output: null, evidenceRefs: [] },
      renderedText: null,
    });
  });

  it('rescans a persisted quiet pending request on Core restart and accepts it only after native reobservation', async () => {
    const f = await fixture(),
      runId = f.turn('restart-turn'),
      request = runRequest(runId);
    expect(f.exchange(request).outcome).toBe('WAITING_SOURCE');
    await f.capture('restart-turn');
    f.core.stack.db.run('UPDATE ar_capability_tool_requests SET due_at_ms = expires_at_ms');
    await f.core.close();
    cores.splice(cores.indexOf(f.core), 1);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      dataDir: f.platform.defaultDataDir(),
      platform: f.platform,
      port: await freePort(),
      autoOpen: false,
      modelTransport: f.transport,
      codexProbe: { probeCodex: async () => f.detection },
      codexPluginProbe: { probeCodexPlugin: async () => f.plugin },
    });
    cores.push(core);
    await core.stack.stopBackgroundWork();
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(core.stack.db.get('SELECT state FROM ar_capability_tool_requests')).toEqual({ state: 'WAITING_SOURCE' });
    const connector = core.stack.codexAdapter.connectorPort();
    expect((await connector.bootstrap({ ...ID, nativeSessionId: 'native-session', lifecycleSource: 'STARTUP' })).outcome).toBe('CONNECTED');
    expect(
      connector.observeRunBoundary(
        { ...ID, nativeSessionId: 'native-session', nativeTurnId: 'restart-turn', boundary: 'START', eventId: randomUUID(), observedAtMs: Date.now() },
        f.secret!,
      ).runId,
    ).toBe(runId);
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(connector.exchangeCapability({ ...ID, tool: 'STATUS', runId, target: { kind: 'REQUEST', requestId: request.requestId } }, f.secret!)).toMatchObject({
      outcome: 'STATUS',
      executionId: expect.any(String),
    });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 1 });
  });

  it.each(['BASELINE', 'infer', 'compute'] as const)(
    'exercises all four production tools with %s through an isolated actual stdio MCP process',
    { timeout: 20_000 },
    async (kind) => {
      const f = kind === 'BASELINE' ? { ...(await fixture()), method: 'BASELINE' } : await learnedFixture(kind),
        runId = f.turn('stdio-turn');
      await f.capture('stdio-turn');
      const dataDir = f.platform.defaultDataDir(),
        codexHome = join(dataDir, 'stdio-codex-home');
      mkdirSync(codexHome);
      writeFileSync(join(codexHome, 'installation_id'), ID.connectorInstallationId);
      const descriptor = readConnectorRuntimeDescriptor(dataDir),
        bootstrap = await f.platform.credentials.read(CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE, descriptor.bootstrapCredentialAccount);
      const repositoryRoot = join(import.meta.dirname, '../../../../..');
      const client = new Client({ name: 'p6-capability-stdio', version: '0.0.0' });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(repositoryRoot, 'apps/codex-connector/test-fixtures/mcp-stdio-child.mjs')],
        cwd: repositoryRoot,
        env: {
          ...getDefaultEnvironment(),
          SAPILUME_DATA_DIR: dataDir,
          CODEX_HOME: codexHome,
          SAPILUME_TEST_BINDING_SECRET: f.secret!,
          SAPILUME_TEST_BOOTSTRAP_SECRET: bootstrap!,
        },
        stderr: 'pipe',
      });
      try {
        await client.connect(transport);
        const requestId = randomUUID();
        const accepted = await client.callTool({
          name: 'run_capability',
          arguments: { runId, requestId, problem: { kind: 'FROM_CURRENT_USER_TURN' }, inputRefs: [], method: f.method },
        });
        expect(accepted.structuredContent).toMatchObject({ outcome: 'ACCEPTED', executionId: expect.any(String) });
        const execution = AgentConnectorCapabilityResponseSchema.parse(accepted.structuredContent);
        await f.run();
        const result = AgentConnectorCapabilityResponseSchema.parse(
          (
            await client.callTool({
              name: 'capability_execution_status',
              arguments: { runId, target: { kind: 'EXECUTION', executionId: execution.executionId } },
            })
          ).structuredContent,
        );
        expect(result.result?.state).toBe('SUCCEEDED');
        if (kind !== 'BASELINE') {
          const typed = f.core.stack.capabilityCommands.readStatus('WORKSHOP', execution.executionId!)!.analysisResult!;
          const expectedKind = kind === 'infer' ? 'HYPOTHESIS' : 'COMPUTED';
          expect(typed.claims[0]).toMatchObject({ kind: expectedKind, computationStepRef: kind === 'infer' ? null : `${execution.executionId}:2:1` });
          expect(result.renderedText).toContain(`${expectedKind}:`);
          expect(result.renderedText).toContain('not independently verified');
          expect(result.renderedText).toContain('task outcome unknown');
        }
        const laterRun = f.turn('stdio-feedback-turn'),
          sourceRef = await f.capture('stdio-feedback-turn', '问题已解决');
        const observation = await client.callTool({
          name: 'submit_capability_observation',
          arguments: {
            runId: laterRun,
            requestId: randomUUID(),
            problemId: execution.problemId,
            executionId: execution.executionId,
            requestRef: result.result!.output!.sourceRef.evidenceSpanId,
            expectedExecutionRevision: result.revision,
            expectedProblemRevision: f.core.stack.capabilityCommands.readProblem(execution.problemId!)!.revision,
            evidence: { kind: 'USER_EVIDENCE_REF', sourceRef },
          },
        });
        expect(observation.structuredContent).toMatchObject({ outcome: 'OBSERVATION_ACCEPTED', result: { outcomeState: 'SATISFIED' } });
        const pendingRun = f.turn('stdio-pending-turn'),
          pendingId = randomUUID();
        expect(
          (
            await client.callTool({
              name: 'run_capability',
              arguments: { runId: pendingRun, requestId: pendingId, problem: { kind: 'FROM_CURRENT_USER_TURN' }, inputRefs: [], method: 'BASELINE' },
            })
          ).structuredContent,
        ).toMatchObject({ outcome: 'WAITING_SOURCE' });
        expect(
          (
            await client.callTool({
              name: 'cancel_capability_execution',
              arguments: { runId: pendingRun, target: { kind: 'REQUEST', requestId: pendingId }, expectedRevision: 1 },
            })
          ).structuredContent,
        ).toMatchObject({ outcome: 'INVALIDATED', detailCode: 'USER_CANCELLED' });
      } finally {
        await client.close();
      }
    },
  );

  it('invalidates pending requests in exact backup reconciliation without restoring native authority or accepting late capture', async () => {
    const f = await fixture(),
      runId = f.turn('restore-turn'),
      request = runRequest(runId);
    expect(f.exchange(request).outcome).toBe('WAITING_SOURCE');
    const restorePath = join(f.platform.defaultDataDir(), 'restore-copy.sqlite');
    await f.core.stack.db.backup(restorePath);
    const staging = openDatabase(restorePath, 5000);
    try {
      const installationId = staging.get<{ installation_id: string }>('SELECT installation_id FROM app_installations')!.installation_id;
      reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(f.core.stack.db), installationId, controlCenterPort: f.core.port });
      expect(staging.get('SELECT state, reason_code, execution_id FROM ar_capability_tool_requests')).toEqual({
        state: 'INVALIDATED',
        reason_code: 'RESTORED_EPOCH_CHANGED',
        execution_id: null,
      });
      expect(staging.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      staging.close();
    }
    const expiry = f.core.stack.db.get('SELECT expires_at_ms FROM ar_capability_tool_requests');
    expect(f.exchange(request).outcome).toBe('WAITING_SOURCE');
    expect(f.core.stack.db.get('SELECT expires_at_ms FROM ar_capability_tool_requests')).toEqual(expiry);
  });
  it('removes pending native identities through the original bounded Run deletion owner and blocks admission immediately at its tombstone', async () => {
    const f = await fixture(),
      runId = f.turn('deleted-native-turn'),
      input = runRequest(runId);
    expect(f.exchange(input).outcome).toBe('WAITING_SOURCE');
    const run = f.core.stack.agentRuntime.findRun(runId)!;
    f.core.stack.db.transaction(() =>
      f.core.stack.dataLifecycle.beginAgentRunDeletion({
        operationId: randomUUID(),
        runId,
        runKey: run.runKey,
        requestFingerprint: createHash('sha256').update('isolated native Run deletion').digest('hex'),
      }),
    );
    expect(f.exchange(input)).toMatchObject({ outcome: 'REJECTED', detailCode: 'CAPABILITY_RUN_DELETED' });
    await f.run();
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ar_capability_tool_requests')).toEqual({ count: 0 });
    expect(f.core.stack.agentRuntime.findRun(runId)).toBeNull();
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
