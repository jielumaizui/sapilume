import type { AgentConnectorNativeEvent } from '@sapilume/contracts/agent-connector-contract';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunningCore } from './root.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { conversationCaptureLogicalIssue } from '../adapters/sqlite/source-conversation-capture-integrity.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { startJudgmentHttpFixture } from '../test-support/judgment-http-fixture.js';
import { historyEvent, SyntheticHistoryReader } from '../test-support/conversation-history-fixture.js';
import { importNativeHistoryFixture } from '../test-support/native-history-import-fixture.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function fixture() {
  const transport = vi.fn(async () => {
    throw new Error('UNEXPECTED_SYNTHETIC_MODEL_SEND');
  });
  const historyReader = new SyntheticHistoryReader();
  const { core, platform } = await startJudgmentHttpFixture(roots, cores, undefined, transport, undefined, [historyReader]);
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  const userId = core.stack.userControl.getState().userId;
  const agentRegistrationId = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!.agentRegistrationId;
  const connectorInstallationId = 'cg03-isolated-installation';
  const grant = core.stack.dataLifecycle.grantUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId, scope: exactDataUseScope({ agent: agentRegistrationId }) });
  const capture = (
    nativeSessionId: string,
    nativeTurnId: string,
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED',
    payload: string,
    expected: 'ACCEPTED' | 'NO_CHANGE_IDEMPOTENT' = 'ACCEPTED',
    options: { drain?: boolean; gap?: boolean; installation?: string; nativeEvent?: AgentConnectorNativeEvent } = {},
  ) => {
    const identity = {
      agentRegistrationId,
      connectorInstallationId: options.installation ?? connectorInstallationId,
      nativeSessionId,
      nativeTurnId,
      eventKind,
      ...(options.nativeEvent === undefined ? {} : { nativeEvent: options.nativeEvent }),
    };
    core.stack.agentRuntime.ensureNativeRun({ turnId: randomUUID(), ...identity, agentSessionGeneration: 1 });
    const accepted = core.stack.sourceEvidence.connectorCapture.accept(
      {
        ...identity,
        userId,
        origin: 'LIVE',
        bridgeRequestId: randomUUID(),
        agentSessionGeneration: 1,
        permissionGeneration: grant.generation,
        deletionGenerationObserved: 0,
        stopCycle: eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
        stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? true : null,
        payloadSha256: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
        payload,
        cwdHint: null,
        occurredAtMs: Date.now(),
        capturedAtMs: Date.now(),
        continuityGap: options.gap ? { code: 'SYNTHETIC_CAPTURE_GAP', afterCursor: null } : null,
      },
      { maxPendingEvents: 20, maxPendingPayloadBytes: 10000 },
    );
    expect(accepted.outcome).toBe(expected);
    expect(accepted.inboxId).not.toBeNull();
    if (options.drain !== false)
      expect(core.stack.agentGateway.drainInboxEvent(accepted.inboxId!)).toBe(expected === 'ACCEPTED' ? 'committed' : 'already-terminal');
    return { accepted, identity };
  };
  return { core, platform, capture, transport, agentRegistrationId, connectorInstallationId, historyReader };
}

function cutOf(f: Awaited<ReturnType<typeof fixture>>, event: ReturnType<Awaited<ReturnType<typeof fixture>>['capture']>) {
  const cut = f.core.stack.sourceEvidence.connectorCapture.acceptedHookConversationCut({ ...event.identity, connectorTurnId: event.accepted.connectorTurnId });
  expect(cut).not.toBeNull();
  return cut!;
}

async function hookOperation(f: Awaited<ReturnType<typeof fixture>>, turnId: string, state: 'blocked_model_setup' | 'needs_target') {
  const row = f.core.stack.db.get<{ operation_id: string }>(
    'SELECT operation_id FROM cg_explicit_commands WHERE caller_idempotency_key=?',
    `hook-intent ${turnId}`,
  )!;
  expect(row).toBeDefined();
  const repository = new SqliteCognitionRepository(f.core.stack.db, new ReadModelStore(f.core.stack.db));
  await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  await vi.waitUntil(() => repository.getOperation(row.operation_id)?.state === state, { timeout: 2000 });
  expect(f.transport).not.toHaveBeenCalled();
  return repository.getOperation(row.operation_id)!;
}

it('CG03: actual accepted LIVE Hook from A fixes exact A despite newer session B, retaining explicit refs and zero model sends', async () => {
  const { core, capture, transport, agentRegistrationId } = await fixture();
  capture('session-A', 'turn-A', 'USER_PROMPT_SUBMITTED', 'Explain synthetic orchard A.');
  const a = capture('session-A', 'turn-A', 'ASSISTANT_STOP_OBSERVED', 'The synthetic orchard A has four trees.');
  const [spanA] = core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence(a.identity);
  expect(spanA).toMatchObject({ role: 'AGENT_GENERATED', quote: 'The synthetic orchard A has four trees.' });
  capture('session-B', 'turn-B', 'USER_PROMPT_SUBMITTED', 'Explain synthetic warehouse B.');
  const b = capture('session-B', 'turn-B', 'ASSISTANT_STOP_OBSERVED', 'The unrelated synthetic warehouse B has seven bins.');
  const [spanB] = core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence(b.identity);
  expect(spanB).toMatchObject({ role: 'AGENT_GENERATED', quote: 'The unrelated synthetic warehouse B has seven bins.' });
  expect(spanB!.sourceId).not.toBe(spanA!.sourceId);
  const hook = capture('session-A', 'turn-A-next', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  const repository = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db));
  const operation = core.stack.db.get<{ operation_id: string }>(
    'SELECT operation_id FROM cg_explicit_commands WHERE caller_idempotency_key = ?',
    `hook-intent ${hook.accepted.connectorTurnId}`,
  )!;
  expect(operation).toBeDefined();
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  await vi.waitUntil(() => repository.getOperation(operation.operation_id)?.state === 'blocked_model_setup', { timeout: 2000 });
  const control = core.stack.cognition.submit({
    kind: 'REMEMBER',
    channel: 'HOOK',
    commandText: 'Please remember this.',
    callerIdempotencyKey: randomUUID(),
    agentRegistrationId,
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spanA!.evidenceSpanId] },
  });
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  await vi.waitUntil(() => repository.getOperation(control.operationId)?.state === 'blocked_model_setup', { timeout: 2000 });
  const refsA = [{ sourceId: spanA!.sourceId, sourceRevisionId: spanA!.sourceRevisionId, evidenceSpanId: spanA!.evidenceSpanId }];
  expect(repository.getOperation(control.operationId)?.targetSpanRefs).toEqual(refsA);
  expect(transport).not.toHaveBeenCalled();
  expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  process.stdout.write(
    `${JSON.stringify({
      schema: 'CG03_ORIGINAL_COUNTEREXAMPLE',
      actualTarget: repository.getOperation(operation.operation_id)?.targetSpanRefs,
      expectedA: refsA,
      otherB: [{ sourceId: spanB!.sourceId, sourceRevisionId: spanB!.sourceRevisionId, evidenceSpanId: spanB!.evidenceSpanId }],
      explicitControl: repository.getOperation(control.operationId)?.targetSpanRefs,
      modelSends: transport.mock.calls.length,
    })}\n`,
  );
  // Before the owner repair this assertion must fail with exact B, preserving the original real-chain counterexample.
  expect(repository.getOperation(operation.operation_id)?.targetSpanRefs).toEqual(refsA);
}, 20000);

it('retains a real imported original assistant observed LIVE as a legal implicit target without duplicating acceptance or revision', async () => {
  const { core, capture, transport, agentRegistrationId, connectorInstallationId, historyReader } = await fixture();
  const nativeSessionId = 'history-live-session';
  capture(nativeSessionId, 'original-pair', 'USER_PROMPT_SUBMITTED', 'Explain the previous synthetic answer.');
  capture(nativeSessionId, 'original-pair', 'ASSISTANT_STOP_OBSERVED', 'The previous synthetic answer has four units.');
  await importNativeHistoryFixture({
    stack: core.stack,
    reader: historyReader,
    agentRegistrationId,
    connectorInstallationId,
    nativeSessionId,
    events: [
      historyEvent('imported-pair', 'USER_PROMPT_SUBMITTED', 'Explain the imported synthetic answer.'),
      historyEvent('imported-pair', 'ASSISTANT_STOP_OBSERVED', 'The imported synthetic answer has seven units.'),
    ],
  });
  const before = core.stack.db.all(
    'SELECT acceptance_seq,source_revision_id,capture_source_id FROM se_connector_turns WHERE native_turn_id=? ORDER BY acceptance_seq',
    'imported-pair',
  );
  expect(before).toHaveLength(2);
  capture(nativeSessionId, 'imported-pair', 'USER_PROMPT_SUBMITTED', 'Explain the imported synthetic answer.', 'NO_CHANGE_IDEMPOTENT');
  const observed = capture(
    nativeSessionId,
    'imported-pair',
    'ASSISTANT_STOP_OBSERVED',
    'The imported synthetic answer has seven units.',
    'NO_CHANGE_IDEMPOTENT',
  );
  expect(
    core.stack.db.all(
      'SELECT acceptance_seq,source_revision_id,capture_source_id FROM se_connector_turns WHERE native_turn_id=? ORDER BY acceptance_seq',
      'imported-pair',
    ),
  ).toEqual(before);
  expect(core.stack.db.all('SELECT origin,live_observed_at_ms FROM se_connector_turns WHERE native_turn_id=?', 'imported-pair')).toEqual([
    { origin: 'HISTORY_BACKFILL', live_observed_at_ms: expect.any(Number) },
    { origin: 'HISTORY_BACKFILL', live_observed_at_ms: expect.any(Number) },
  ]);
  const [span] = core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence(observed.identity);
  expect(span).toMatchObject({ role: 'AGENT_GENERATED', quote: 'The imported synthetic answer has seven units.' });
  const command = capture(nativeSessionId, 'current-command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  const operation = core.stack.db.get<{ operation_id: string }>(
    'SELECT operation_id FROM cg_explicit_commands WHERE caller_idempotency_key=?',
    `hook-intent ${command.accepted.connectorTurnId}`,
  )!;
  const repository = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db));
  await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  await vi.waitUntil(() => repository.getOperation(operation.operation_id)?.state === 'blocked_model_setup', { timeout: 2000 });
  expect(repository.getOperation(operation.operation_id)?.targetSpanRefs).toEqual([
    { sourceId: span!.sourceId, sourceRevisionId: span!.sourceRevisionId, evidenceSpanId: span!.evidenceSpanId },
  ]);
  expect(core.stack.db.get('SELECT COUNT(*) AS n FROM se_connector_turns')).toEqual({ n: 5 });
  expect(core.stack.db.get('SELECT COUNT(*) AS n FROM se_source_revisions')).toEqual({ n: 5 });
  expect(transport).not.toHaveBeenCalled();
  expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 20000);

it('freezes the adjacent second pair before later acceptance and keeps the negative cut stable on replay', async () => {
  const f = await fixture();
  for (const turn of ['one', 'two']) {
    f.capture('multi', turn, 'USER_PROMPT_SUBMITTED', `Synthetic question ${turn}.`);
    f.capture('multi', turn, 'ASSISTANT_STOP_OBSERVED', `Synthetic answer ${turn}.`);
  }
  const command = f.capture('multi', 'command', 'USER_PROMPT_SUBMITTED', 'Please remember this.', 'ACCEPTED', { drain: false });
  const cut = cutOf(f, command);
  expect(cut.target?.nativeTurnId).toBe('two');
  const laterUser = f.capture('multi', 'three', 'USER_PROMPT_SUBMITTED', 'Later synthetic question.', 'ACCEPTED', { drain: false });
  const later = f.capture('multi', 'three', 'ASSISTANT_STOP_OBSERVED', 'Later synthetic answer.', 'ACCEPTED', { drain: false });
  expect(f.core.stack.agentGateway.drainInboxEvent(later.accepted.inboxId!)).toBe('deferred-order');
  expect(f.core.stack.agentGateway.drainInboxEvent(command.accepted.inboxId!)).toBe('committed');
  expect(f.core.stack.agentGateway.drainInboxEvent(laterUser.accepted.inboxId!)).toBe('committed');
  expect(f.core.stack.agentGateway.drainInboxEvent(later.accepted.inboxId!)).toBe('committed');
  expect(cutOf(f, command)).toEqual(cut);
  expect(conversationCaptureLogicalIssue(f.core.stack.db)).toBeNull();
  const operation = await hookOperation(f, command.accepted.connectorTurnId, 'blocked_model_setup');
  const target = f.core.stack.sourceEvidence.resolveHookConversationCut(cut);
  expect(target.state).toBe('READY');
  if (target.state !== 'READY') throw new Error('fixed target did not resolve');
  expect(operation.targetSpanRefs[0]?.evidenceSpanId).toBe(target.spans[0]?.evidenceSpanId);
  expect(target.spans[0]?.quote).toBe('Synthetic answer two.');

  const empty = f.capture('empty', 'negative', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  const negative = cutOf(f, empty);
  expect(negative.target).toBeNull();
  f.capture('empty', 'negative', 'ASSISTANT_STOP_OBSERVED', 'A later answer cannot change the accepted target.');
  f.capture('empty', 'negative', 'USER_PROMPT_SUBMITTED', 'Please remember this.', 'NO_CHANGE_IDEMPOTENT');
  expect(cutOf(f, empty)).toEqual(negative);
  expect((await hookOperation(f, empty.accepted.connectorTurnId, 'needs_target')).targetSpanRefs).toEqual([]);
}, 20000);

it('uses first LIVE observation order when history predates another live pair, and never refreshes it on replay', async () => {
  const f = await fixture();
  await importNativeHistoryFixture({
    stack: f.core.stack,
    reader: f.historyReader,
    agentRegistrationId: f.agentRegistrationId,
    connectorInstallationId: f.connectorInstallationId,
    nativeSessionId: 'history-first',
    events: [
      historyEvent('historical', 'USER_PROMPT_SUBMITTED', 'Historical question.'),
      historyEvent('historical', 'ASSISTANT_STOP_OBSERVED', 'Historical answer.'),
    ],
  });
  f.capture('history-first', 'live', 'USER_PROMPT_SUBMITTED', 'Intervening question.');
  f.capture('history-first', 'live', 'ASSISTANT_STOP_OBSERVED', 'Intervening answer.');
  f.capture('history-first', 'historical', 'USER_PROMPT_SUBMITTED', 'Historical question.', 'NO_CHANGE_IDEMPOTENT');
  f.capture('history-first', 'historical', 'ASSISTANT_STOP_OBSERVED', 'Historical answer.', 'NO_CHANGE_IDEMPOTENT');
  const facts = () =>
    f.core.stack.db.all(`SELECT acceptance_seq,source_revision_id,first_live_observation_seq,
    first_live_observation_has_gap,live_observed_at_ms FROM se_connector_turns WHERE native_turn_id='historical' ORDER BY acceptance_seq`);
  const first = facts();
  expect(first).toMatchObject([
    { acceptance_seq: 1, first_live_observation_seq: 5 },
    { acceptance_seq: 2, first_live_observation_seq: 6 },
  ]);
  f.capture('history-first', 'historical', 'USER_PROMPT_SUBMITTED', 'Historical question.', 'NO_CHANGE_IDEMPOTENT');
  f.capture('history-first', 'historical', 'ASSISTANT_STOP_OBSERVED', 'Historical answer.', 'NO_CHANGE_IDEMPOTENT');
  expect(facts()).toEqual(first);
  expect(f.core.stack.db.get("SELECT CAST(seq AS TEXT) AS seq, typeof(seq) AS type FROM sqlite_sequence WHERE name='se_connector_turns'")).toEqual({
    seq: '6',
    type: 'integer',
  });
  const command = f.capture('history-first', 'new-command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  expect(cutOf(f, command).target).toMatchObject({ nativeTurnId: 'historical', liveObservationSeq: 6 });
  expect((await hookOperation(f, command.accepted.connectorTurnId, 'blocked_model_setup')).targetSpanRefs).toHaveLength(1);
}, 20000);

it.each(['history-user', 'history-assistant'])(
  'retains a valid mixed %s and LIVE pair without a history Hook',
  async (historyPart) => {
    const f = await fixture(),
      session = `mixed-${historyPart}`;
    await importNativeHistoryFixture({
      stack: f.core.stack,
      reader: f.historyReader,
      agentRegistrationId: f.agentRegistrationId,
      connectorInstallationId: f.connectorInstallationId,
      nativeSessionId: session,
      events: [
        historyEvent(
          'mixed',
          historyPart === 'history-user' ? 'USER_PROMPT_SUBMITTED' : 'ASSISTANT_STOP_OBSERVED',
          historyPart === 'history-user' ? 'Mixed question.' : 'Mixed answer.',
        ),
      ],
    });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_explicit_commands')).toEqual({ n: 0 });
    f.capture(session, 'mixed', 'USER_PROMPT_SUBMITTED', 'Mixed question.', historyPart === 'history-user' ? 'NO_CHANGE_IDEMPOTENT' : 'ACCEPTED');
    f.capture(session, 'mixed', 'ASSISTANT_STOP_OBSERVED', 'Mixed answer.', historyPart === 'history-assistant' ? 'NO_CHANGE_IDEMPOTENT' : 'ACCEPTED');
    const command = f.capture(session, 'command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
    expect(cutOf(f, command).target?.nativeTurnId).toBe('mixed');
    await hookOperation(f, command.accepted.connectorTurnId, 'blocked_model_setup');
  },
  20000,
);

it.each(['live-gap', 'history-gap', 'crossing', 'command-gap'])(
  'blocks %s without falling back, and a later clean pair recovers',
  async (scenario) => {
    const f = await fixture(),
      session = `gap-${scenario}`;
    f.capture(session, 'old', 'USER_PROMPT_SUBMITTED', 'Old question.');
    f.capture(session, 'old', 'ASSISTANT_STOP_OBSERVED', 'Old answer.');
    if (scenario === 'history-gap') {
      await importNativeHistoryFixture({
        stack: f.core.stack,
        reader: f.historyReader,
        agentRegistrationId: f.agentRegistrationId,
        connectorInstallationId: f.connectorInstallationId,
        nativeSessionId: session,
        events: [historyEvent('gap', 'USER_PROMPT_SUBMITTED', 'Gap question.'), historyEvent('gap', 'ASSISTANT_STOP_OBSERVED', 'Gap answer.')],
      });
    }
    f.capture(session, 'gap', 'USER_PROMPT_SUBMITTED', 'Gap question.', scenario === 'history-gap' ? 'NO_CHANGE_IDEMPOTENT' : 'ACCEPTED');
    if (scenario === 'crossing') f.capture(session, 'interleaved', 'USER_PROMPT_SUBMITTED', 'Another question.');
    f.capture(session, 'gap', 'ASSISTANT_STOP_OBSERVED', 'Gap answer.', scenario === 'history-gap' ? 'NO_CHANGE_IDEMPOTENT' : 'ACCEPTED', {
      gap: scenario === 'live-gap' || scenario === 'history-gap',
    });
    const command = f.capture(session, 'bad-command', 'USER_PROMPT_SUBMITTED', 'Please remember this.', 'ACCEPTED', { gap: scenario === 'command-gap' });
    expect(cutOf(f, command).target).toBeNull();
    await hookOperation(f, command.accepted.connectorTurnId, 'needs_target');
    f.capture(session, 'clean', 'USER_PROMPT_SUBMITTED', 'Clean question.');
    f.capture(session, 'clean', 'ASSISTANT_STOP_OBSERVED', 'Clean answer.');
    const clean = f.capture(session, 'good-command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
    expect(cutOf(f, clean).target?.nativeTurnId).toBe('clean');
    await hookOperation(f, clean.accepted.connectorTurnId, 'blocked_model_setup');
  },
  20000,
);

it('keeps installations separate and rejects internal cuts on browser/MCP or conflicting idempotent submissions', async () => {
  const f = await fixture();
  f.capture('same-session', 'same-turn', 'USER_PROMPT_SUBMITTED', 'Original installation question.');
  f.capture('same-session', 'same-turn', 'ASSISTANT_STOP_OBSERVED', 'Original installation answer.');
  f.capture('same-session', 'same-turn', 'USER_PROMPT_SUBMITTED', 'Other installation question.', 'ACCEPTED', { installation: 'other-installation' });
  f.capture('same-session', 'same-turn', 'ASSISTANT_STOP_OBSERVED', 'Other installation answer.', 'ACCEPTED', { installation: 'other-installation' });
  const command = f.capture('same-session', 'command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  const cut = cutOf(f, command),
    targetHint = { kind: 'HOOK_CONVERSATION_CUT' as const, cut };
  expect(cut.connectorInstallationId).toBe(f.connectorInstallationId);
  const resolved = f.core.stack.sourceEvidence.resolveHookConversationCut(cut);
  expect(resolved.state === 'READY' && resolved.spans[0]?.quote).toBe('Original installation answer.');
  const input = {
    kind: 'REMEMBER' as const,
    channel: 'HOOK' as const,
    commandText: 'Please remember this.',
    callerIdempotencyKey: `hook-intent ${command.accepted.connectorTurnId}`,
    agentRegistrationId: f.agentRegistrationId,
    targetHint,
  };
  expect(f.core.stack.cognition.submit(input).replayed).toBe(true);
  expect(() => f.core.stack.cognition.submit({ ...input, targetHint: { ...targetHint, cut: { ...cut, target: null } } })).toThrow();
  for (const channel of ['MCP', 'BROWSER'] as const)
    expect(() =>
      f.core.stack.cognition.submit({
        ...input,
        channel,
        callerIdempotencyKey: randomUUID(),
        agentRegistrationId: channel === 'BROWSER' ? null : f.agentRegistrationId,
      }),
    ).toThrow();
  expect(() => f.core.stack.cognition.submit({ ...input, callerIdempotencyKey: randomUUID(), agentRegistrationId: 'different-agent' })).toThrow();
  await hookOperation(f, command.accepted.connectorTurnId, 'blocked_model_setup');
  const legacy = f.core.stack.cognition.submit({ ...input, callerIdempotencyKey: randomUUID(), targetHint: null });
  await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  const repository = new SqliteCognitionRepository(f.core.stack.db, new ReadModelStore(f.core.stack.db));
  expect(repository.getOperation(legacy.operationId)).toMatchObject({ state: 'needs_target', targetSpanRefs: [] });
}, 20000);

it('waits only for the fixed pending assistant, preserves queue order, and resolves after terminal inbox purge', async () => {
  const f = await fixture();
  f.capture('pending', 'pair', 'USER_PROMPT_SUBMITTED', 'Pending question.');
  const assistant = f.capture('pending', 'pair', 'ASSISTANT_STOP_OBSERVED', 'Pending answer.', 'ACCEPTED', { drain: false });
  const command = f.capture('pending', 'command', 'USER_PROMPT_SUBMITTED', 'Please remember this.', 'ACCEPTED', { drain: false });
  const cut = cutOf(f, command);
  expect(f.core.stack.sourceEvidence.resolveHookConversationCut(cut)).toEqual({ state: 'PENDING' });
  expect(f.core.stack.agentGateway.drainInboxEvent(command.accepted.inboxId!)).toBe('deferred-order');
  expect(f.core.stack.agentGateway.drainInboxEvent(assistant.accepted.inboxId!)).toBe('committed');
  expect(f.core.stack.agentGateway.drainInboxEvent(command.accepted.inboxId!)).toBe('committed');
  const before = f.core.stack.sourceEvidence.resolveHookConversationCut(cut);
  expect(before.state).toBe('READY');
  expect(f.core.stack.sourceEvidence.connectorCapture.purgeTerminal(Date.now() + 1, 20)).toBe(3);
  expect(f.core.stack.sourceEvidence.resolveHookConversationCut(cut)).toEqual(before);
  await hookOperation(f, command.accepted.connectorTurnId, 'blocked_model_setup');
}, 20000);

it('preserves the original thirty-second wait across a real isolated Core restart', async () => {
  const f = await fixture();
  f.capture('restart', 'pair', 'USER_PROMPT_SUBMITTED', 'Pending question.');
  const assistant = f.capture('restart', 'pair', 'ASSISTANT_STOP_OBSERVED', 'Pending answer.', 'ACCEPTED', { drain: false });
  const assistantClaim = f.core.stack.sourceEvidence.connectorCapture.claim(assistant.accepted.inboxId!, 30000)!;
  f.core.stack.sourceEvidence.connectorCapture.retry(assistant.accepted.inboxId!, assistantClaim.claimToken, Date.now() + 60000, 'SYNTHETIC_RETRY');
  const command = f.capture('restart', 'command', 'USER_PROMPT_SUBMITTED', 'Please remember this.', 'ACCEPTED', { drain: false });
  const cut = cutOf(f, command);
  // Exercise the CG owner wait independently of the normal drainer ordering above.
  const receipt = f.core.stack.cognition.submit({
    kind: 'REMEMBER',
    channel: 'HOOK',
    commandText: 'Please remember this.',
    callerIdempotencyKey: 'cg03-owner-pending-restart',
    agentRegistrationId: f.agentRegistrationId,
    targetHint: { kind: 'HOOK_CONVERSATION_CUT', cut },
  });
  await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  const repository = new SqliteCognitionRepository(f.core.stack.db, new ReadModelStore(f.core.stack.db));
  const waiting = repository.getOperation(receipt.operationId)!;
  expect(waiting.state).toBe('waiting_for_evidence');
  expect(waiting.waitingDeadlineMs).toBe(waiting.createdAtMs + 30000);
  await f.core.close();
  cores.splice(cores.indexOf(f.core), 1);
  const start = (await import('../../dist/composition/root.js')).startCore as unknown as typeof import('./root.js').startCore;
  const dataDir = f.platform.defaultDataDir();
  const restarted = await start({
    dataDir,
    uiDir: join(dirname(dataDir), 'ui'),
    platform: f.platform,
    port: await freePort(),
    autoOpen: false,
    modelTransport: f.transport,
    conversationHistoryReaders: [f.historyReader],
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(restarted);
  const restored = new SqliteCognitionRepository(restarted.stack.db, new ReadModelStore(restarted.stack.db));
  expect(restored.getOperation(receipt.operationId)).toMatchObject({ createdAtMs: waiting.createdAtMs, waitingDeadlineMs: waiting.waitingDeadlineMs });
  expect(restarted.stack.sourceEvidence.resolveHookConversationCut(cut)).toEqual({ state: 'PENDING' });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(waiting.createdAtMs + 30001);
  try {
    await restarted.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    expect(restored.getOperation(receipt.operationId)).toMatchObject({ state: 'needs_target', targetSpanRefs: [] });
  } finally {
    clock.mockRestore();
  }
  expect(f.transport).not.toHaveBeenCalled();
}, 20000);

it('does not wait for a failed or purged uncommitted target and never retargets after Source deletion', async () => {
  const f = await fixture();
  f.capture('failed', 'pair', 'USER_PROMPT_SUBMITTED', 'Failed question.');
  const failed = f.capture('failed', 'pair', 'ASSISTANT_STOP_OBSERVED', 'Failed answer.', 'ACCEPTED', { drain: false });
  const command = f.capture('failed', 'command', 'USER_PROMPT_SUBMITTED', 'Please remember this.', 'ACCEPTED', { drain: false });
  const cut = cutOf(f, command);
  const claim = f.core.stack.sourceEvidence.connectorCapture.claim(failed.accepted.inboxId!, 30000)!;
  f.core.stack.sourceEvidence.connectorCapture.fail(failed.accepted.inboxId!, claim.claimToken, 'SYNTHETIC_TERMINAL');
  expect(f.core.stack.sourceEvidence.resolveHookConversationCut(cut)).toEqual({ state: 'UNAVAILABLE' });
  f.core.stack.sourceEvidence.connectorCapture.purgeTerminal(Date.now() + 1, 20);
  expect(f.core.stack.sourceEvidence.resolveHookConversationCut(cut)).toEqual({ state: 'UNAVAILABLE' });
  expect(f.core.stack.agentGateway.drainInboxEvent(command.accepted.inboxId!)).toBe('committed');
  await hookOperation(f, command.accepted.connectorTurnId, 'needs_target');
  f.capture('deleted', 'old', 'USER_PROMPT_SUBMITTED', 'Old question.');
  f.capture('deleted', 'old', 'ASSISTANT_STOP_OBSERVED', 'Old answer.');
  const old = f.capture('deleted', 'old-command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  const oldCut = cutOf(f, old);
  const deletion = f.core.stack.db.transaction(() => {
    const source = f.core.stack.sourceEvidence.findSourceDeletionTarget(oldCut.captureSourceId)!;
    const pending = f.core.stack.sourceEvidence.markSourceDeletePending(source.sourceId, source.sourceGeneration);
    return f.core.stack.dataLifecycle.beginSourceDeletion(source.sourceId, pending.sourceGeneration);
  });
  f.core.stack.dataLifecycle.driveSourceDeletion(deletion.operationId);
  expect(f.core.stack.sourceEvidence.resolveHookConversationCut(oldCut)).toEqual({ state: 'UNAVAILABLE' });
  f.capture('deleted', 'fresh', 'USER_PROMPT_SUBMITTED', 'Fresh question.');
  f.capture('deleted', 'fresh', 'ASSISTANT_STOP_OBSERVED', 'Fresh answer.');
  const fresh = f.capture('deleted', 'fresh-command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  expect(cutOf(f, fresh).captureSourceId).not.toBe(oldCut.captureSourceId);
  expect(f.core.stack.sourceEvidence.resolveHookConversationCut(oldCut)).toEqual({ state: 'UNAVAILABLE' });
  await hookOperation(f, fresh.accepted.connectorTurnId, 'blocked_model_setup');
  expect(conversationCaptureLogicalIssue(f.core.stack.db)).toBeNull();
}, 20000);

it('reads the durable cut only for an actual Hook intent and binds the getter to its original event', async () => {
  const f = await fixture();
  const reader = vi.spyOn(f.core.stack.sourceEvidence.connectorCapture, 'acceptedHookConversationCut');
  f.capture('narrow', 'pair', 'USER_PROMPT_SUBMITTED', 'Ordinary synthetic question.');
  f.capture('narrow', 'pair', 'ASSISTANT_STOP_OBSERVED', 'Ordinary synthetic answer.');
  expect(reader).not.toHaveBeenCalled();
  const command = f.capture('narrow', 'command', 'USER_PROMPT_SUBMITTED', 'Please remember this.');
  expect(reader).toHaveBeenCalledTimes(1);
  expect(reader).toHaveBeenCalledWith(expect.objectContaining({ ...command.identity, connectorTurnId: command.accepted.connectorTurnId }));
  const identity = { ...command.identity, connectorTurnId: command.accepted.connectorTurnId };
  const cut = f.core.stack.sourceEvidence.connectorCapture.acceptedHookConversationCut(identity)!;
  for (const mismatch of [
    { nativeSessionId: 'other-session' },
    { connectorInstallationId: 'other-installation' },
    { agentRegistrationId: 'other-agent' },
    { nativeTurnId: 'other-turn' },
    { connectorTurnId: 'absent-turn' },
  ])
    expect(() => f.core.stack.sourceEvidence.connectorCapture.acceptedHookConversationCut({ ...identity, ...mismatch })).toThrow();
  for (const value of [{ ...cut, commandAcceptanceSeq: cut.commandAcceptanceSeq + 1 }, { ...cut, captureSourceId: 'other-source' }, {}]) {
    f.core.stack.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(value), identity.connectorTurnId);
    expect(() => f.core.stack.sourceEvidence.connectorCapture.acceptedHookConversationCut(identity)).toThrow();
  }
  f.core.stack.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(cut), identity.connectorTurnId);
  await hookOperation(f, command.accepted.connectorTurnId, 'blocked_model_setup');
  f.core.stack.db.run('UPDATE se_connector_turns SET hook_target_cut_json=NULL WHERE connector_turn_id=?', identity.connectorTurnId);
  expect(f.core.stack.sourceEvidence.connectorCapture.acceptedHookConversationCut(identity)).toBeNull();
}, 20000);

it('pins the last parent assistant among multiple messages and does not select a later delegated input or child reply', async () => {
  const f = await fixture();
  f.capture('native-multi', 'turn', 'USER_PROMPT_SUBMITTED', 'Synthetic user question.');
  const native = (messageId: string, child = false, delegated = false): AgentConnectorNativeEvent => ({
    messageId,
    sessionId: child ? 'child-session' : 'native-multi',
    turnId: child ? 'child-turn' : 'turn',
    parentSessionId: child ? 'native-multi' : null,
    parentTurnId: child ? 'turn' : null,
    role: delegated ? 'DELEGATED_INPUT' : 'ASSISTANT',
  });
  for (const [message, text] of [
    ['progress', 'Synthetic progress.'],
    ['final', 'Synthetic final parent answer.'],
  ])
    f.capture('native-multi', 'turn', 'ASSISTANT_STOP_OBSERVED', text!, 'ACCEPTED', { nativeEvent: native(message!) });
  f.capture('native-multi', 'turn', 'ASSISTANT_STOP_OBSERVED', 'Synthetic delegated input.', 'ACCEPTED', { nativeEvent: native('delegation', true, true) });
  f.capture('native-multi', 'turn', 'ASSISTANT_STOP_OBSERVED', 'Synthetic child answer.', 'ACCEPTED', { nativeEvent: native('child-answer', true) });
  const command = f.capture('native-multi', 'command', 'USER_PROMPT_SUBMITTED', 'Please remember the answer.');
  const cut = cutOf(f, command);
  expect(cut.target).not.toBeNull();
  const resolved = f.core.stack.sourceEvidence.resolveHookConversationCut(cut);
  expect(resolved.state).toBe('READY');
  if (resolved.state !== 'READY') throw new Error('multi-message cut unavailable');
  expect(resolved.spans.map((span) => span.quote)).toEqual(['Synthetic final parent answer.']);
  expect(conversationCaptureLogicalIssue(f.core.stack.db)).toBeNull();
});
