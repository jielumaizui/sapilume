import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay, setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { ModelTransport } from '../src/adapters/cognition-model/cognition-json-adapter.js';
import { canonicalDataUseScopeJson, exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { historyEvent, rangeReport, SyntheticHistoryReader } from '../src/test-support/conversation-history-fixture.js';
import { observeFirstCapturePass } from './core-chain-arrival-phase.js';
import {
  chainBusinessOracle,
  measureRetrievalSegment,
  normalizeDeliveredReferences,
  observeChainCommits,
  observeContext,
  observeResources,
  segmentInput,
} from './core-chain-metrics.js';
import {
  agentTypes,
  allowPerformanceCapture,
  createPerformanceCore,
  installPerformanceLlm,
  installPerformanceReranker,
  installPerformanceVectors,
  modelTransport,
  type PerformanceCore,
  seedPerformanceCorpus,
  settlePerformanceMaintenance,
} from './core-chain-performance-fixture.js';

const input = segmentInput();
const agents = agentTypes;
type Agent = PerformanceCore['agents'][number];

async function waitUntil<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    const result = read();
    if (result !== undefined) return result;
    await delay(2);
  }
  throw new Error(`Core-chain deadline: ${label}`);
}

async function sendEvent(agent: Agent, kind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED', turn: string) {
  return agent.connector.exchangeEvent(
    {
      ...agent.native,
      nativeTurnId: turn,
      schemaVersion: 2,
      nativeEvent: null,
      eventKind: kind,
      role: kind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'ASSISTANT',
      finality: kind === 'USER_PROMPT_SUBMITTED' ? null : 'TERMINAL',
      bridgeRequestId: `${turn}-${kind}`,
      cursor: null,
      gap: null,
      cwdHint: null,
      payload: kind === 'USER_PROMPT_SUBMITTED' ? `Orchard irrigation raw-${agent.agentType}-only` : 'The complete orchard turn is recorded.',
      occurredAtMs: null,
      capturedAtMs: Date.now(),
    },
    agent.secret,
  );
}

async function chainSample(
  fixture: PerformanceCore,
  senderType: (typeof agents)[number],
  receiverType: (typeof agents)[number],
  mode: 'AUTO' | 'REMEMBER',
  phase: number,
  calls: readonly { sentMs: number; receivedMs: number; body: string }[],
) {
  const { core } = fixture;
  const sender = fixture.agents.find((a) => a.agentType === senderType)!;
  const receiver = fixture.agents.find((a) => a.agentType === receiverType)!;
  let commits: ReturnType<typeof observeChainCommits> | undefined;
  let contextObserver: ReturnType<typeof observeContext> | undefined;
  let firstCapture: ReturnType<typeof observeFirstCapturePass> | undefined;
  const chainErrors: unknown[] = [];
  try {
    commits = observeChainCommits(fixture);
    contextObserver = observeContext(fixture);
    firstCapture = observeFirstCapturePass(core.stack.durableWorkRunner);
    const tickStart = performance.now();
    core.stack.durableWorkRunner.start(250, { lanes: ['CAPTURE', 'MAINTENANCE'], initialPass: false });
    await delay(50);
    core.stack.durableWorkRunner.start(250, { lanes: ['MODEL'], initialPass: false });
    await delay(Math.max(0, tickStart + 250 + phase - performance.now()));
    const firstCaptureCompletedAt = await firstCapture.waitUntilArrival(tickStart + 250 + phase);
    firstCapture.close();
    const t0 = performance.now();
    expect((await sendEvent(sender, 'USER_PROMPT_SUBMITTED', 'chain-turn')).outcome).toBe('ACCEPTED');
    const t1 = performance.now();
    if (mode === 'AUTO') expect((await sendEvent(sender, 'ASSISTANT_STOP_OBSERVED', 'chain-turn')).outcome).toBe('ACCEPTED');
    const query = {
      agentRegistrationId: sender.registrationId,
      connectorInstallationId: sender.native.connectorInstallationId,
      nativeSessionId: sender.native.nativeSessionId,
      nativeTurnId: 'chain-turn',
      eventKind: 'USER_PROMPT_SUBMITTED' as const,
    };
    const sourceId = await waitUntil(() => core.stack.sourceEvidence.connectorCapture.findEvent(query)?.sourceRevisionId ?? undefined, 'capture');
    const t2 = commits.committed.find((write) => write.table === 'se_source_revisions' && write.id === sourceId)!.atMs;
    if (mode === 'REMEMBER') {
      const spans = core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence(query);
      expect(spans).toHaveLength(1);
      core.stack.cognition.submit({
        kind: 'REMEMBER',
        channel: 'BROWSER',
        commandText: 'Remember the orchard policy.',
        callerIdempotencyKey: 'perf-remember',
        agentRegistrationId: null,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: spans.map((s) => s.evidenceSpanId) },
      });
    }
    const created = await waitUntil(
      () =>
        core.stack.db.get<{ cognition_id: string; current_revision_id: string }>(
          "SELECT cognition_id,current_revision_id FROM cg_cognitions WHERE cognition_id NOT LIKE 'perf-%'",
        ),
      'cognition revision',
    );
    const t3c = commits.committed.find((write) => write.table === 'cg_revisions' && write.id === created.current_revision_id)!.atMs;
    await waitUntil(() => (core.stack.cognitionLexicalIndex.projectionStatus().isCurrent ? true : undefined), 'lexical current');
    const t4l = performance.now();
    await nextTurn();
    const t5 = performance.now();
    const delivered = await receiver.connector.deliverContext(
      { ...receiver.native, nativeTurnId: 'chain-receive', taskText: 'Orchard cross-agent policy', cwdHint: null },
      receiver.secret,
      new AbortController().signal,
    );
    const t6 = performance.now();
    expect(delivered.outcome, JSON.stringify(delivered)).toBe('PREPARED');
    expect(delivered.contextText).toContain(`Orchard cross-agent policy from ${senderType}.`);
    expect(delivered.contextText).not.toContain('raw-');
    expect(core.stack.agentRuntime.findRun(delivered.runId!)?.agentRegistrationId).toBe(receiver.registrationId);
    expect(core.stack.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM cg_cognitions WHERE cognition_id NOT LIKE 'perf-%'")?.n).toBe(1);
    const revision = core.stack.db.get(
      `SELECT statement,cognition_type,allowed_influence_json,temporal_validity,effective_from_ms,expires_at_ms,assertion_status FROM
      cg_revisions WHERE cognitive_revision_id=?`,
      created.current_revision_id,
    );
    const operation = core.stack.db.get<{ created_by_operation_id: string }>(
      'SELECT created_by_operation_id FROM cg_revisions WHERE cognitive_revision_id=?',
      created.current_revision_id,
    )!;
    const t3q = commits.committed.find((write) => write.table === 'cg_operations' && write.id === operation.created_by_operation_id)!.atMs;
    const t3a = commits.executions.find((entry) => entry.operationId === operation.created_by_operation_id)!.atMs;
    const call = calls.find((entry) =>
      JSON.parse(JSON.parse(entry.body).messages.find((m: { role: string }) => m.role === 'user').content).requestId.startsWith(
        operation.created_by_operation_id + ':',
      ),
    )!;
    expect(call).toBeDefined();
    expect(t3a).toBeGreaterThanOrEqual(t3q);
    expect(call.sentMs).toBeGreaterThanOrEqual(t3a);
    expect(t3c).toBeGreaterThanOrEqual(call.receivedMs);
    return {
      acceptanceMs: t1 - t0,
      captureMs: t2 - t1,
      cognitionAndQueueMs: t3c - t2,
      cognitionQueueMs: t3a - t3q,
      modelPreparationMs: call.sentMs - t3a,
      admissionCommitMs: t3c - call.receivedMs,
      lexicalMs: t4l - t3c,
      opportunityWaitMs: t5 - t4l,
      requestToCommitMs: t6 - t5,
      ...contextObserver.timing(),
      localEndToEndMs: t6 - t0,
      observedArrivalPhaseMs: t0 - tickStart - 250,
      observedFirstCapturePassCompletedMs: firstCaptureCompletedAt - tickStart,
      observerPollMs: 2,
      event: 'SYNTHETIC_EVENT',
      vectorReadiness: 'NOT_REQUESTED',
      opportunity: 'SYNTHETIC_OPPORTUNITY',
      nativeInput: 'NOT_OBSERVED',
      nativeOutput: 'NOT_OBSERVED',
      oracle: { revision, contextText: normalizeDeliveredReferences(fixture, delivered.contextText) },
    };
  } catch (error) {
    chainErrors.push(error);
    throw error;
  } finally {
    for (const observer of [firstCapture, contextObserver, commits]) {
      try {
        observer?.close();
      } catch (error) {
        chainErrors.push(error);
      }
    }
    if (chainErrors.length === 1) throw chainErrors[0];
    if (chainErrors.length > 1) throw new AggregateError(chainErrors, 'chain sample and observer cleanup failed');
  }
}

async function permissionSample(fixture: PerformanceCore, agentType: (typeof agents)[number], mode: string) {
  const agent = fixture.agents.find((a) => a.agentType === agentType)!;
  const capture = mode === 'CAPTURE_ONLY' || mode === 'BOTH',
    context = mode === 'CONTEXT_ONLY' || mode === 'BOTH';
  const db = fixture.core.stack.db;
  const before = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')!.n;
  fixture.core.stack.durableWorkRunner.start(250, { initialPass: false });
  const event = await sendEvent(agent, 'USER_PROMPT_SUBMITTED', 'permission-turn');
  expect(event.outcome).toBe(capture ? 'ACCEPTED' : 'DATA_USE_DENIED');
  if (capture)
    await waitUntil(() => (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')!.n === before + 1 ? true : undefined), 'permission capture');
  const delivery = await agent.connector.deliverContext(
    { ...agent.native, nativeTurnId: 'permission-receive', taskText: 'Orchard irrigation policy', cwdHint: null },
    agent.secret,
    new AbortController().signal,
  );
  expect(delivery.outcome).toBe(context ? 'PREPARED' : 'REJECTED');
  if (context) expect(delivery.contextText).toContain('Orchard irrigation policy');
  else expect(delivery.contextText).toBeNull();
  if (!capture) expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')!.n).toBe(before);
  return {
    oracle: {
      captureOutcome: event.outcome,
      deliveryOutcome: delivery.outcome,
      contextText: delivery.contextText,
      sourceRevisionDelta: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')!.n - before,
    },
  };
}

async function captureSample(fixture: PerformanceCore, phase: number) {
  const agent = fixture.agents[0]!;
  fixture.core.stack.durableWorkRunner.start(250, { initialPass: false });
  await delay(250 + phase);
  const t0 = performance.now();
  expect((await sendEvent(agent, 'USER_PROMPT_SUBMITTED', 'capture-turn')).outcome).toBe('ACCEPTED');
  const t1 = performance.now();
  const query = {
    agentRegistrationId: agent.registrationId,
    connectorInstallationId: agent.native.connectorInstallationId,
    nativeSessionId: agent.native.nativeSessionId,
    nativeTurnId: 'capture-turn',
    eventKind: 'USER_PROMPT_SUBMITTED' as const,
  };
  await waitUntil(() => fixture.core.stack.sourceEvidence.connectorCapture.findEvent(query)?.sourceRevisionId ?? undefined, 'capture idle');
  const t2 = performance.now();
  const spans = fixture.core.stack.sourceEvidence.connectorCapture.nativeTurnEvidence(query);
  expect(spans).toHaveLength(1);
  return { captureMs: t2 - t1, acceptanceMs: t1 - t0, observerPollMs: 2, oracle: { quotes: spans.map((span) => span.quote) } };
}

async function prepareHistory(fixture: PerformanceCore, reader: SyntheticHistoryReader) {
  const sender = fixture.agents[0]!;
  const owner = fixture.core.stack.sourceEvidence.conversationHistory;
  const stream = owner.registerHistoryStream({
    userId: 'performance-user',
    agentRegistrationId: sender.registrationId,
    connectorInstallationId: sender.native.connectorInstallationId,
    nativeSessionId: sender.native.nativeSessionId,
    surfaceId: 'synthetic-history',
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
  const events = [
    historyEvent('replay-A', 'USER_PROMPT_SUBMITTED', 'Orchard irrigation raw-claude-code-only history A.'),
    historyEvent('replay-A', 'ASSISTANT_STOP_OBSERVED', 'History A complete.'),
  ];
  reader.setEvents('perf-history-range', events);
  reader.pushPage({ ranges: [rangeReport('perf-history-range', 'ORIGINAL_COMPLETE', 2)], nextCursor: null, complete: true });
  await owner.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: true });
  const ranges = owner.listHistoryRanges(stream.historyStreamId);
  expect(ranges).toHaveLength(1);
  return {
    owner,
    range: ranges[0]!,
    request: () =>
      owner.requestHistoryImport({ userId: 'performance-user', historyStreamId: stream.historyStreamId, historyRangeIds: [ranges[0]!.historyRangeId] }),
  };
}

async function replaySample(fixture: PerformanceCore, reader: SyntheticHistoryReader, history: boolean, diagnostics: unknown[]) {
  const { core } = fixture;
  const prepared = history ? await prepareHistory(fixture, reader) : null;
  await settlePerformanceMaintenance(fixture);
  const observer = observeChainCommits(fixture);
  const t0 = performance.now();
  try {
    const at = async (ms: number) => {
      await delay(Math.max(0, t0 + ms - performance.now()));
    };
    const arrivals: { event: string; ms: number }[] = [];
    if (history) {
      core.stack.durableWorkRunner.start(250, { lanes: ['MAINTENANCE'], initialPass: false });
      await at(50);
      core.stack.durableWorkRunner.start(250, { lanes: ['CAPTURE'], initialPass: false });
    } else core.stack.durableWorkRunner.start(250, { lanes: ['CAPTURE', 'MAINTENANCE'], initialPass: false });
    await at(100);
    core.stack.durableWorkRunner.start(250, { lanes: ['MODEL'], initialPass: false });
    if (prepared) {
      await at(260);
      prepared.request();
      arrivals.push({ event: 'history-request', ms: performance.now() - t0 });
    } else {
      await at(259);
      expect((await sendEvent(fixture.agents[0]!, 'USER_PROMPT_SUBMITTED', 'replay-A')).outcome).toBe('ACCEPTED');
      arrivals.push({ event: 'A-user', ms: performance.now() - t0 });
      await at(260);
      expect((await sendEvent(fixture.agents[0]!, 'ASSISTANT_STOP_OBSERVED', 'replay-A')).outcome).toBe('ACCEPTED');
      arrivals.push({ event: 'A-stop', ms: performance.now() - t0 });
    }
    await at(399);
    expect((await sendEvent(fixture.agents[0]!, 'USER_PROMPT_SUBMITTED', 'replay-B')).outcome).toBe('ACCEPTED');
    arrivals.push({ event: 'B-user', ms: performance.now() - t0 });
    await at(400);
    expect((await sendEvent(fixture.agents[0]!, 'ASSISTANT_STOP_OBSERVED', 'replay-B')).outcome).toBe('ACCEPTED');
    arrivals.push({ event: 'B-stop', ms: performance.now() - t0 });
    await waitUntil(
      () =>
        core.stack.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM se_source_revisions WHERE source_revision_id NOT LIKE 'perf-%'")!.n === 4
          ? true
          : undefined,
      'all replay Source commits',
    );
    if (prepared)
      await waitUntil(
        () => (prepared.owner.listHistoryRanges(prepared.range.historyStreamId)[0]?.importState === 'IMPORTED' ? true : undefined),
        'history replay import',
      );
    await waitUntil(
      () =>
        core.stack.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM cg_revisions WHERE cognitive_revision_id NOT LIKE 'perf-%'")!.n === (history ? 2 : 1)
          ? true
          : undefined,
      'all replay cognition commits',
    );
    await waitUntil(
      () =>
        core.stack.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM cg_operations WHERE state NOT IN ('completed','failed','blocked_model_setup','cancelled')")!
          .n === 0
          ? true
          : undefined,
      'replay operations settled',
    );
    const evidence = core.stack.db.all<{ payload: Buffer }>(
      `SELECT content.payload FROM se_source_revisions revision JOIN se_content_objects content USING(content_id) WHERE
      revision.source_revision_id NOT LIKE 'perf-%' ORDER BY revision.committed_at_ms,revision.rowid`,
    );
    expect(evidence).toHaveLength(4);
    if (prepared) expect(prepared.owner.listHistoryRanges(prepared.range.historyStreamId)[0]).toMatchObject({ importState: 'IMPORTED', importedEventCount: 2 });
    const coverage = core.stack.db.all(
      'SELECT subject_kind,contiguous_covered_through_seq,partial_covered_through_ordinal FROM cg_distillation_states ORDER BY subject_key',
    );
    return { arrivals, oracle: { sourcePayloads: evidence.map((e) => e.payload.toString('utf8')), coverage } };
  } finally {
    diagnostics.push({ t0, commits: observer.committed });
    observer.close();
  }
}

async function mixedSample(fixture: PerformanceCore, reader: SyntheticHistoryReader) {
  const { core } = fixture;
  const directory = join(fixture.options.dataDir, 'maintenance-input');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(directory);
  writeFileSync(join(directory, 'maintenance.txt'), 'Synthetic maintenance source.');
  let release!: () => void, ready!: () => void;
  const hold = new Promise<void>((resolve) => {
      release = resolve;
    }),
    prepared = new Promise<void>((resolve) => {
      ready = resolve;
    });
  const vectorExecutions: { workId: string; startedMs: number; completedMs: number | null }[] = [];
  const execute = core.stack.cognitionVectorGeneration.executeClaim.bind(core.stack.cognitionVectorGeneration);
  const executeSpy = vi.spyOn(core.stack.cognitionVectorGeneration, 'executeClaim').mockImplementation(async (claim, signal) => {
    const observation = { workId: claim.workId, startedMs: performance.now(), completedMs: null as number | null };
    vectorExecutions.push(observation);
    try {
      await execute(claim, signal);
    } finally {
      observation.completedMs = performance.now();
    }
  });
  let requestedMs = 0,
    queuedMs = 0;
  let vectorId = '',
    scanId = '',
    historyId = '';
  const work = core.stack.durableWorkRunner.withClaimsSuspended(async () => {
    const history = await prepareHistory(fixture, reader);
    requestedMs = performance.now();
    vectorId = core.stack.cognitionVectorGeneration.requestRebuild().generationId;
    queuedMs = performance.now();
    scanId = core.stack.sourceDirectorySync.authorizeBindAndScan({ userId: 'performance-user', rootPath: directory }).scan.operationId;
    historyId = history.request().operationId;
    core.stack.durableWorkRunner.start(250, { initialPass: false });
    ready();
    await hold;
  });
  try {
    await Promise.race([
      prepared,
      work.then(() => {
        throw new Error('Mixed setup did not hold');
      }),
    ]);
    expect(core.stack.db.all('SELECT status,COUNT(*) AS n FROM app_cognition_vector_items WHERE generation_id=? GROUP BY status', vectorId)).toEqual([
      { status: 'PENDING', n: 8 },
    ]);
    expect(core.stack.sourceEvidence.directorySync.scanOperation(scanId)?.state).toBe('PENDING');
    expect(core.stack.sourceEvidence.conversationHistory.historyImportOperation(historyId)?.importedEventCount).toBe(0);
    const t0 = performance.now();
    release();
    const accepted = await Promise.all(fixture.agents.map((agent) => sendEvent(agent, 'USER_PROMPT_SUBMITTED', 'mixed-turn')));
    await work;
    expect(accepted.every((event) => event.outcome === 'ACCEPTED')).toBe(true);
    await waitUntil(
      () =>
        core.stack.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM app_cognition_vector_items WHERE generation_id=? AND status='COMPLETED'", vectorId)!.n === 8
          ? true
          : undefined,
      'mixed vector',
    );
    expect(core.stack.cognitionVectorGeneration.queryAdmission().generationId).toBe(vectorId);
    const vectorCurrentMs = performance.now();
    await waitUntil(() => (core.stack.sourceEvidence.directorySync.scanOperation(scanId)?.state === 'COMPLETED' ? true : undefined), 'mixed directory');
    await waitUntil(
      () => (core.stack.sourceEvidence.conversationHistory.historyImportOperation(historyId)?.state === 'COMPLETED' ? true : undefined),
      'mixed history',
    );
    for (const agent of fixture.agents)
      await waitUntil(
        () =>
          core.stack.sourceEvidence.connectorCapture.findEvent({
            agentRegistrationId: agent.registrationId,
            connectorInstallationId: agent.native.connectorInstallationId,
            nativeSessionId: agent.native.nativeSessionId,
            nativeTurnId: 'mixed-turn',
            eventKind: 'USER_PROMPT_SUBMITTED',
          })?.sourceRevisionId ?? undefined,
        'mixed capture',
      );
    await waitUntil(
      () =>
        core.stack.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM app_projection_work_receipts WHERE status IN ('pending','processing')")!.n === 0
          ? true
          : undefined,
      'mixed maintenance settled',
    );
    await waitUntil(
      () => (core.stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_operations WHERE claim_token IS NOT NULL')!.n === 0 ? true : undefined),
      'mixed cognition claims settled',
    );
    expect(core.stack.db.get<{ n: number }>('SELECT COALESCE(SUM(retry_count),0) AS n FROM se_connector_inbox')!.n).toBe(0);
    expect(
      core.stack.db.get<{ n: number }>('SELECT COALESCE(SUM(attempt_count),0) AS n FROM app_cognition_vector_items WHERE generation_id=?', vectorId)!.n,
    ).toBe(0);
    const totalMs = performance.now() - t0;
    return {
      totalMs,
      vector: {
        requestedFromReleaseMs: requestedMs - t0,
        queuedFromReleaseMs: queuedMs - t0,
        currentFromReleaseMs: vectorCurrentMs - t0,
        executions: vectorExecutions.map((entry) => {
          expect(JSON.parse(entry.workId)[0]).toBe(vectorId);
          expect(entry.completedMs).not.toBeNull();
          return { revisionId: JSON.parse(entry.workId)[1], queueFromReleaseMs: entry.startedMs - t0, executionMs: entry.completedMs! - entry.startedMs };
        }),
      },
      oracle: {
        captureOutcomes: accepted.map((x) => x.outcome),
        vectorCompleted: 8,
        directoryCounts: core.stack.sourceEvidence.directorySync.scanOperation(scanId)?.counts,
        historyImported: core.stack.sourceEvidence.conversationHistory.historyImportOperation(historyId)?.importedEventCount,
      },
    };
  } finally {
    release();
    try {
      await work;
    } finally {
      executeSpy.mockRestore();
    }
  }
}

const permission = agents
  .flatMap((agent) => (['CAPTURE_ONLY', 'CONTEXT_ONLY', 'BOTH', 'NEITHER'] as const).map((mode) => ({ agent, mode, cell: `C02-${agent}-${mode}` })))
  .find((x) => x.cell === input.cell);
const functional = agents
  .flatMap((sender) =>
    agents.flatMap((receiver) => (['AUTO', 'REMEMBER'] as const).map((mode) => ({ cell: `C01-${sender}-${receiver}-${mode}`, sender, receiver, mode }))),
  )
  .find((x) => x.cell === input.cell);
const number = /^L0[1-6]$/.test(input.cell) ? Number(input.cell.slice(1)) - 1 : -1;
const specification =
  functional ??
  (number >= 0
    ? { sender: agents[number]!, receiver: agents[(number + 1) % 6]!, mode: 'AUTO' as const }
    : input.cell === 'T01'
      ? { sender: 'codex' as const, receiver: 'claude-code' as const, mode: 'AUTO' as const }
      : undefined);
if (!specification && !permission && !['W01', 'W02', 'T02', 'C03-LIVE', 'C03-HISTORY_LIVE'].includes(input.cell))
  throw new Error(`Unimplemented core-chain latency cell: ${input.cell}`);

it(input.cell, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-chain-canonical-'));
  const canonical = join(root, 'canonical.db');
  const samples: unknown[] = [];
  let failure: unknown;
  let failed = false;
  const diagnostics: unknown[] = [];
  try {
    if (input.cell !== 'T02') writeFileSync(input.output + '.samples.jsonl', '', { flag: 'wx' });
    if (input.cell === 'T02') {
      let attempts = 0,
        aborts = 0;
      const transport: ModelTransport = async (_url, init) => {
        attempts++;
        try {
          await delay(2000, undefined, { signal: init.signal });
          throw new Error('Reranker did not cancel');
        } catch (error) {
          if (init.signal.aborted) aborts++;
          throw error;
        }
      };
      const fixture = await createPerformanceCore(transport);
      try {
        await seedPerformanceCorpus(fixture, 'T02');
        installPerformanceReranker(fixture);
        await measureRetrievalSegment(fixture, 1000);
        expect(attempts).toBe(input.samples + input.warmups);
        expect(aborts).toBe(attempts);
      } finally {
        await fixture.close();
      }
      return;
    }
    const seed = await createPerformanceCore();
    let seedReady = false;
    let seedErrors: unknown[] | undefined;
    try {
      await seedPerformanceCorpus(seed, input.cell === 'W02' ? 'W02' : 'L01');
      if (input.cell === 'W02') {
        installPerformanceVectors(seed, 384);
        for (const agent of agents) allowPerformanceCapture(seed, agent);
      }
      if (input.cell.startsWith('C03')) installPerformanceLlm(seed);
      if (input.cell === 'W02' || input.cell === 'C03-HISTORY_LIVE') {
        seed.core.stack.db.run(
          `INSERT INTO dl_data_use_grants (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,
          updated_at_ms) VALUES ('perf-history','CONVERSATION_HISTORY_READ','performance-user',?,'granted',1,'KEEP_UNTIL_USER_DELETES',1,1)`,
          canonicalDataUseScopeJson(exactDataUseScope({ agent: 'perf-claude-code' })),
        );
        seed.core.stack.db.run("UPDATE dl_data_use_generations SET current_generation=1 WHERE use_kind='CONVERSATION_HISTORY_READ'");
      }
      if (specification) {
        installPerformanceLlm(seed);
        allowPerformanceCapture(seed, specification.sender);
      } else if (permission) {
        if (['CAPTURE_ONLY', 'BOTH'].includes(permission.mode)) allowPerformanceCapture(seed, permission.agent);
        if (['CAPTURE_ONLY', 'NEITHER'].includes(permission.mode)) seed.core.stack.dataLifecycle.revokeGrant(`perf-context-${permission.agent}`);
      } else if (input.cell !== 'W02') allowPerformanceCapture(seed, 'claude-code');
      seedReady = true;
    } catch (error) {
      seedErrors = [error];
    } finally {
      try {
        await seed.close(seedReady ? canonical : undefined);
      } catch (error) {
        (seedErrors ??= []).push(error);
      }
      if (seedErrors?.length === 1) throw seedErrors[0];
      if (seedErrors && seedErrors.length > 1) throw new AggregateError(seedErrors, 'performance seed and cleanup failed');
    }
    for (let ordinal = -input.warmups; ordinal < input.samples; ordinal++) {
      const calls: { sentMs: number; receivedMs: number; body: string; response: unknown }[] = [];
      const transport: ModelTransport = async (url, init) => {
        const sentMs = performance.now();
        if (input.cell === 'T01' || input.cell === 'W02') await delay(input.cell === 'W02' ? 20 : 200, undefined, { signal: init.signal });
        const response = await modelTransport(url, init);
        calls.push({ sentMs, receivedMs: performance.now(), body: init.body, response: await response.clone().json() });
        return response;
      };
      const reader = new SyntheticHistoryReader();
      const fixture = await createPerformanceCore(transport, canonical, [reader]);
      let resourceObserver: ReturnType<typeof observeResources> | undefined;
      let requestErrors: unknown[] | undefined;
      try {
        await settlePerformanceMaintenance(fixture);
        resourceObserver = observeResources();
        const phase = [1, 41, 81, 121, 161, 201][Math.max(0, ordinal) % 6]!;
        const result = input.cell.startsWith('C03')
          ? await replaySample(fixture, reader, input.cell === 'C03-HISTORY_LIVE', diagnostics)
          : input.cell === 'W02'
            ? await mixedSample(fixture, reader)
            : specification
              ? await chainSample(fixture, specification.sender, specification.receiver, specification.mode, phase, calls)
              : permission
                ? await permissionSample(fixture, permission.agent, permission.mode)
                : await captureSample(fixture, phase);
        expect(calls).toHaveLength(input.cell === 'W02' ? 8 : input.cell === 'C03-HISTORY_LIVE' ? 2 : specification || input.cell.startsWith('C03') ? 1 : 0);
        await resourceObserver.close();
        if (input.cell === 'W01' || (permission && ['CAPTURE_ONLY', 'BOTH'].includes(permission.mode))) {
          // Capture timing and RSS are already closed; compare the eventual no-model outcome, not a scheduler phase.
          await waitUntil(() => {
            const operations = fixture.core.stack.db.all<{ state: string }>(
              "SELECT state FROM cg_operations WHERE operation_id!='perf-operation' ORDER BY rowid",
            );
            if (operations.length === 0) return undefined;
            expect(operations).toHaveLength(1);
            if (operations[0]!.state === 'received') return undefined;
            expect(operations[0]!.state).toBe('blocked_model_setup');
            return true;
          }, 'capture model-setup outcome');
          expect(calls).toHaveLength(0);
        }
        if (ordinal >= 0) {
          const sample = {
            ordinal,
            ...result,
            resources: resourceObserver.read(),
            oracle: { ...result.oracle, business: chainBusinessOracle(fixture, calls) },
            modelCalls: calls.length,
            modelServiceMs: calls.reduce((sum, c) => sum + c.receivedMs - c.sentMs, 0),
            ...(input.segment === 'COLD' ? { startupMs: fixture.startupMs } : {}),
          };
          samples.push(sample);
          appendFileSync(input.output + '.samples.jsonl', JSON.stringify(sample) + '\n');
        }
      } catch (error) {
        requestErrors = [error];
        const requestDiagnostic: Record<string, unknown> = {};
        try {
          requestDiagnostic.operations = fixture.core.stack.db.all('SELECT state,last_error_code,failure_code FROM cg_operations');
        } catch (diagnosticError) {
          requestErrors.push(diagnosticError);
        }
        try {
          requestDiagnostic.inbox = fixture.core.stack.db.all('SELECT bridge_request_id,status,last_error_code FROM se_connector_inbox');
        } catch (diagnosticError) {
          requestErrors.push(diagnosticError);
        }
        try {
          requestDiagnostic.history = fixture.core.stack.db.all('SELECT state,last_error_code FROM se_history_import_operations');
        } catch (diagnosticError) {
          requestErrors.push(diagnosticError);
        }
        requestDiagnostic.calls = calls;
        try {
          diagnostics.push(requestDiagnostic);
        } catch (diagnosticError) {
          requestErrors.push(diagnosticError);
        }
      } finally {
        try {
          await resourceObserver?.close(false);
        } catch (error) {
          (requestErrors ??= []).push(error);
        }
        try {
          await fixture.close();
        } catch (error) {
          (requestErrors ??= []).push(error);
        }
        // Each iteration owns a complete Core lifetime inside this single test.
        // Individual mockRestore leaves strong entries in Vitest's restore registry.
        try {
          vi.restoreAllMocks();
        } catch (error) {
          (requestErrors ??= []).push(error);
        }
        if (requestErrors?.length === 1) throw requestErrors[0];
        if (requestErrors && requestErrors.length > 1) throw new AggregateError(requestErrors, 'performance request and cleanup failed');
      }
    }
  } catch (error) {
    failure = error;
    failed = true;
    throw error;
  } finally {
    const finalErrors: unknown[] = failed ? [failure] : [];
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      finalErrors.push(error);
      if (!failed) {
        failed = true;
        failure = error;
      }
      try {
        diagnostics.push({ fixtureRemovalError: error instanceof Error ? error.message : String(error) });
      } catch (diagnosticError) {
        finalErrors.push(diagnosticError);
      }
    }
    try {
      if (input.cell !== 'T02')
        writeFileSync(
          input.output,
          JSON.stringify({
            schemaVersion: 1,
            ...input,
            platform: process.platform,
            arch: process.arch,
            node: process.version,
            requestedSamples: input.samples,
            diagnostics,
            samples,
            status: failed ? 'FAILED' : 'COMPLETE',
            failure: failure instanceof Error ? failure.message : failure,
          }) + '\n',
          { flag: 'wx' },
        );
    } catch (error) {
      finalErrors.push(error);
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
    if (finalErrors.length === 1) throw finalErrors[0];
    if (finalErrors.length > 1) throw new AggregateError(finalErrors, 'performance workload and final cleanup failed');
  }
}, 900_000);
