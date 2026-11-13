import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteCognitionProblemHistoryStore } from '../adapters/sqlite/cognition-problem-history-store.js';
import { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import type { ConversationHistoryEvent } from '../modules/source-evidence/source-conversation-history-contract.js';
import { historyEvent, SyntheticHistoryReader } from '../test-support/conversation-history-fixture.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { importNativeHistoryFixture } from '../test-support/native-history-import-fixture.js';
import type { startCore } from './root.js';

const productionStart = (await import('../../dist/composition/root.js')).startCore as unknown as typeof startCore;

import { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import { HistoricalProblemEpisodes } from '../application/historical-problem-episodes.js';
import type { ProblemSourceRef } from '../modules/cognition/problem-thread.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { startCapabilityHttpFixture } from '../test-support/capability-http-fixture.js';
import type { RunningCore } from './root.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const reader = new SyntheticHistoryReader();
  const events: ConversationHistoryEvent[] = [];
  const f = await startCapabilityHttpFixture(
    roots,
    cores,
    undefined,
    undefined,
    undefined,
    () => ({
      interpretations: [],
      windowContentResult: { kind: 'COVERED_NO_CANDIDATE', reasonCode: 'EXACT_RANGE_PROCESSED' },
      windowBoundaryReview: { decision: 'CLOSE', reasonCode: 'EXACT_RANGE_CLOSED', openClaimSpanIds: [], revisitTrigger: null },
    }),
    [reader],
  );
  const { sourceEvidence, userControl, dataLifecycle, cognition } = f.core.stack;
  const agent = userControl.listAgentConnections()[0]!;
  const userId = userControl.getState().userId;
  dataLifecycle.grantUse({ useKind: 'CONVERSATION_HISTORY_READ', userId, scope: exactDataUseScope({ agent: agent.agentRegistrationId }) });
  dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: f.active.profileId,
      profileGeneration: f.active.generation,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      destinationFingerprint: f.active.destinationFingerprint,
    }),
  });
  let sequence = 0;
  const commit = (
    nativeTurnId: string,
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED',
    payload: string,
    origin: 'LIVE' | 'HISTORY_BACKFILL' = 'HISTORY_BACKFILL',
    nativeSessionId = 'history-session',
  ) => {
    sequence += 1;
    if (origin === 'HISTORY_BACKFILL') {
      events.push(historyEvent(nativeTurnId, eventKind, payload));
      return;
    }
    const identity = {
      agentRegistrationId: agent.agentRegistrationId,
      connectorInstallationId: 'history-installation',
      nativeSessionId,
      nativeTurnId,
      eventKind,
    };
    const payloadSha256 = `sha256:${createHash('sha256').update(payload).digest('hex')}`;
    const accepted = sourceEvidence.connectorCapture.accept(
      {
        userId: userId,
        ...identity,
        origin,
        bridgeRequestId: `history-${sequence}`,
        agentSessionGeneration: 1,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
        stopCycle: eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
        stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
        payloadSha256,
        payload,
        cwdHint: null,
        occurredAtMs: sequence,
        capturedAtMs: sequence,
      },
      { maxPendingEvents: 100, maxPendingPayloadBytes: 100000 },
    );
    const result = sourceEvidence.connectorCapture.capture({
      ...identity,
      userId,
      connectorTurnId: accepted.connectorTurnId,
      payload,
      payloadSha256,
      cwdHint: null,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: sequence,
      capturedAtMs: sequence,
      receivedAtMs: sequence,
    });
    cognition.noteStreamEventCommitted(identity);
    return result;
  };
  const ref = (revisionId: string): ProblemSourceRef => {
    const span = sourceEvidence.read({ mode: 'AROUND_REVISION', purpose: 'LOCAL_CONTEXT', sourceRevisionId: revisionId, window: 0 }).spans[0]!;
    return { sourceId: span.sourceId, sourceRevisionId: span.sourceRevisionId, evidenceSpanId: span.evidenceSpanId };
  };
  const importHistory = (fidelity: 'ORIGINAL_COMPLETE' | 'ORIGINAL_PARTIAL' | 'COMPRESSED' = 'ORIGINAL_COMPLETE') =>
    importNativeHistoryFixture({
      stack: f.core.stack,
      reader,
      events,
      agentRegistrationId: agent.agentRegistrationId,
      connectorInstallationId: 'history-installation',
      nativeSessionId: 'history-session',
      fidelity,
    });
  const goalRef = () =>
    ref(
      sourceEvidence.connectorCapture.findEvent({
        agentRegistrationId: agent.agentRegistrationId,
        connectorInstallationId: 'history-installation',
        nativeSessionId: 'history-session',
        nativeTurnId: 'goal',
        eventKind: 'USER_PROMPT_SUBMITTED',
      })!.sourceRevisionId!,
    );
  return { ...f, commit, ref, goalRef, importHistory, reader, userId, agent };
}

it.each(['SATISFIED', 'UNSATISFIED', 'UNKNOWN', 'AGENT_REPORT_ONLY', 'MISSING_PROCESSING'] as const)(
  'accepts only a fully observed historical task range, with no fabricated execution: %s',
  async (condition) => {
    const f = await fixture();
    f.commit('goal', 'USER_PROMPT_SUBMITTED', 'What changed in these records?');
    if (condition !== 'MISSING_PROCESSING')
      f.commit('goal', 'ASSISTANT_STOP_OBSERVED', condition === 'AGENT_REPORT_ONLY' ? 'Solved.' : 'The time window explains the change.');
    f.commit(
      'outcome',
      'USER_PROMPT_SUBMITTED',
      condition === 'SATISFIED' ? 'Solved.' : condition === 'UNSATISFIED' ? 'Not solved.' : 'The result is still uncertain.',
    );
    f.commit('outcome', 'ASSISTANT_STOP_OBSERVED', 'Recorded.');
    await f.importHistory();
    await f.run();
    const db = f.core.stack.db;
    const rows = db.all<{ episode_id: string; execution_id: null; outcome_state: string; history_origin_json: string }>(
      "SELECT * FROM cg_problem_episodes WHERE origin_kind = 'HISTORY_EVIDENCE'",
    );
    expect(rows).toHaveLength(['SATISFIED', 'UNSATISFIED'].includes(condition) ? 1 : 0);
    if (rows.length > 0) {
      expect(rows[0]).toMatchObject({ execution_id: null, outcome_state: condition });
      const origin = JSON.parse(rows[0]!.history_origin_json);
      expect(origin).toMatchObject({ kind: 'HISTORY_EVIDENCE', nativeSessionId: 'history-session' });
      expect(origin.exactRange).toHaveLength(4);
      expect(origin.inputRefs).toHaveLength(2);
      expect(JSON.stringify(origin)).not.toContain('The time window');
      const facts = new SqliteEvolutionRepository(
        db,
        new EvolutionConfiguration(new SqliteConfigurationRepository(db)),
        f.core.stack.sourceEvidence,
      ).capabilityEpisodeFacts(f.userId);
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({ executionId: null, executionRevision: null, outcome: condition });
      expect(facts[0]!.outcomeRef?.sourceRevisionId).not.toBe(facts[0]!.goal.sourceRevisionId);
      expect(facts[0]!.outcomeRef?.evidenceSpanId).not.toBe(facts[0]!.goal.evidenceSpanId);
      expect(origin.exactRange[0].nativeTurnId).not.toBe(origin.exactRange[2].nativeTurnId);
    }
    expect(db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
    expect(db.get('SELECT COUNT(*) AS n FROM ar_run_coordination_records')).toEqual({ n: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
);

it.each(['HISTORY_FIRST', 'LIVE_FIRST'] as const)('deduplicates the same native goal in both import orders and after restart: %s', async (order) => {
  const f = await fixture();
  f.commit('goal', 'USER_PROMPT_SUBMITTED', 'What changed in these records?');
  f.commit('goal', 'ASSISTANT_STOP_OBSERVED', 'The time window explains the change.');
  f.commit('outcome', 'USER_PROMPT_SUBMITTED', 'Solved.');
  f.commit('outcome', 'ASSISTANT_STOP_OBSERVED', 'Recorded.');
  await f.importHistory();
  const goal = f.goalRef();
  const command = { requestId: randomUUID(), question: 'What changed in these records?', sourceRefs: [] };
  const prior = order === 'LIVE_FIRST' ? f.core.stack.capabilityCommands.createProblem('AGENT:fixture', command, goal) : null;
  await f.run();
  const problem = f.core.stack.capabilityCommands.createProblem('AGENT:fixture', command, goal);
  expect(f.core.stack.capabilityCommands.createProblem('AGENT:fixture', command, goal).problemId).toBe(problem.problemId);
  if (prior !== null) expect(problem.problemId).toBe(prior.problemId);
  f.commit('goal', 'USER_PROMPT_SUBMITTED', 'What changed in these records?', 'LIVE');
  f.commit('goal', 'ASSISTANT_STOP_OBSERVED', 'The time window explains the change.', 'LIVE');
  await f.run();
  const db = f.core.stack.db;
  const consumer = new HistoricalProblemEpisodes({
    store: new SqliteCognitionProblemHistoryStore(db),
    problems: new SqliteCognitionProblemStore(db, f.core.stack.readModelStore),
    commands: f.core.stack.capabilityCommands,
    sources: f.core.stack.sourceEvidence,
    userId: () => f.userId,
    sourceAllowed: () => true,
  });
  for (const row of db.all<{ episode_id: string }>('SELECT episode_id FROM cg_conversation_episodes')) consumer.accept(row.episode_id);
  consumer.recover();
  expect(db.get('SELECT COUNT(*) AS n FROM cg_problem_threads')).toEqual({ n: 1 });
  expect(db.get('SELECT COUNT(*) AS n FROM cg_problem_episodes')).toEqual({ n: 1 });
  expect(db.get('SELECT COUNT(*) AS n FROM cg_problem_outcomes')).toEqual({ n: 1 });
  expect(db.get('SELECT COUNT(*) AS n FROM se_connector_turns')).toEqual({ n: 4 });
  expect(db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  const root = roots.at(-1)!;
  const expectedEpisodeId = f.core.stack.capabilityCommands.readProblem(problem.problemId)!.latestEpisodeId;
  expect(expectedEpisodeId).not.toBeNull();
  await f.core.close();
  cores.splice(cores.indexOf(f.core), 1);
  const restarted = await productionStart({
    dataDir: join(root, 'data'),
    uiDir: join(root, 'ui'),
    platform: f.platform,
    port: await freePort(),
    autoOpen: false,
    modelTransport: f.transport,
    conversationHistoryReaders: [f.reader],
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(restarted);
  await restarted.stack.stopBackgroundWork();
  expect(restarted.stack.capabilityCommands.readProblem(problem.problemId)?.latestEpisodeId).toBe(expectedEpisodeId);
  expect(restarted.stack.db.get('SELECT COUNT(*) AS n FROM cg_problem_episodes')).toEqual({ n: 1 });
  expect(restarted.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
});

it('clears a deleted historical range and keeps its GENERAL goal outside the supported learning domain', async () => {
  const f = await fixture();
  f.commit('goal', 'USER_PROMPT_SUBMITTED', 'What changed in these records?');
  f.commit('goal', 'ASSISTANT_STOP_OBSERVED', 'The time window explains the change.');
  f.commit('outcome', 'USER_PROMPT_SUBMITTED', 'Not solved.');
  f.commit('outcome', 'ASSISTANT_STOP_OBSERVED', 'Recorded.');
  await f.importHistory();
  await f.run();
  const db = f.core.stack.db,
    source = f.core.stack.sourceEvidence.inspectSource(f.goalRef().sourceId, { limit: 1 })!.source;
  const repository = new SqliteEvolutionRepository(db, new EvolutionConfiguration(new SqliteConfigurationRepository(db)), f.core.stack.sourceEvidence);
  expect(repository.capabilityEpisodeFacts(f.userId)).toHaveLength(1);
  expect(repository.capabilityEpisodeFacts(f.userId, 'CHANGE_EXPLANATION_V1')).toEqual([]);
  f.core.stack.sourceDeletionCommands.request({ sourceId: source.sourceId, expectedSourceGeneration: source.sourceGeneration });
  await f.run(12);
  expect(db.get('SELECT question,status FROM cg_problem_threads')).toEqual({ question: null, status: 'CLOSED' });
  expect(db.get('SELECT history_origin_json,output_source_revision_id,outcome_state FROM cg_problem_episodes')).toEqual({
    history_origin_json: null,
    output_source_revision_id: null,
    outcome_state: 'UNKNOWN',
  });
  expect(repository.capabilityEpisodeFacts(f.userId)).toEqual([]);
  expect(db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it.each(['ORIGINAL_PARTIAL', 'COMPRESSED'] as const)('does not turn %s native history into an observed problem episode', async (fidelity) => {
  const f = await fixture();
  f.commit('goal', 'USER_PROMPT_SUBMITTED', 'Explain the observed change.');
  f.commit('goal', 'ASSISTANT_STOP_OBSERVED', 'The available record shows a time-window difference.');
  f.commit('outcome', 'USER_PROMPT_SUBMITTED', 'Solved.');
  f.commit('outcome', 'ASSISTANT_STOP_OBSERVED', 'Recorded.');
  await f.importHistory(fidelity);
  await f.run();
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM cg_problem_episodes')).toEqual({ n: 0 });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ac_executions')).toEqual({ n: 0 });
  expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM se_connector_turns WHERE history_range_fidelity = ?', fidelity)).toEqual({ n: 4 });
  expect(
    f.core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence({
      agentRegistrationId: f.agent.agentRegistrationId,
      connectorInstallationId: 'history-installation',
      nativeSessionId: 'history-session',
      nativeTurnId: 'goal',
      eventKind: 'USER_PROMPT_SUBMITTED',
    }),
  ).toEqual([]);
});
