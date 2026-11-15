import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SqliteAgentRuntimeRepository } from '../src/adapters/sqlite/agent-runtime-repository.js';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { SqliteContextRepository } from '../src/adapters/sqlite/context-repository.js';
import { requireWindowsSqliteCheckpointPort } from '../src/adapters/sqlite/windows-sqlite-database.js';
import { decisionSupportEnvelopeApprovalText } from '../src/application/decision-support-envelope-command.js';
import { openControlCenter } from '../src/composition/control-center-launcher.js';
import { coreRuntimePlatformPolicyFor } from '../src/composition/core-runtime-platform-policy.js';
import { type RunningCore, startCore } from '../src/composition/root.js';
import { AgentRuntime, type TransientContextTimeout, type TurnDelivery } from '../src/modules/agent-runtime/agent-runtime.js';
import { CognitionContextReadFacade } from '../src/modules/cognition/cognition-context-read-facade.js';
import type { ContextPackItem, ContextPort } from '../src/modules/context/context-contract.js';
import { ContextDeadlineExceeded } from '../src/modules/context/context-errors.js';
import { ContextEvidencePackager } from '../src/modules/context/context-evidence-packager.js';
import { contextRequestIdentity } from '../src/modules/context/context-request-identity.js';
import { exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../src/modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../src/platform/platform-adapter.js';
import { SqliteCognitionLexicalStore } from '../src/support/lexical-index/cognition-lexical-store.js';
import { freePort, loopbackHttp } from '../src/test-support/core-start-fixture.js';
import { DeterministicContextPort } from '../src/test-support/deterministic-context.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';
import { requestSourceBoundContext } from '../src/test-support/source-bound-context-fixture.js';
import { createJudgmentStandardCorpus } from './p5-judgment-corpus.js';

const RUN_COUNT = 1_000;
const EXPOSURES_PER_RUN = 3;
const INCLUDED_REVISIONS_PER_EXPOSURE = 20;
const FEEDBACK_REFS_PER_RUN = 5;
const WARMUPS = 3;
const SAMPLES = 30;
const CONTEXT_DEADLINE_MS = 1_500;
const RESPONSE_BUDGET_BYTES = 128 * 1024;
const HTTP_P95_BUDGET_MS = 200;
const METADATA_P95_BUDGET_MS = 50;
const DELETE_FACT_BATCH_SIZE = 500;
const DELETE_QUANTUM_BUDGET_MS = 20;

const roots: string[] = [];
const cores: RunningCore[] = [];
let executed = false;

afterAll(async () => {
  const failures: unknown[] = [];
  while (cores.length > 0) {
    try {
      await cores.pop()!.close();
    } catch (error) {
      failures.push(error);
    }
  }
  while (roots.length > 0) {
    try {
      rmSync(roots.pop()!, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (!executed) failures.unshift(new Error('P3-06 Run performance denominator did not execute'));
  if (failures.length > 0) throw new AggregateError(failures, 'P3-06 Run performance cleanup failed');
});

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]!;
}

function requireCommitted(result: TurnDelivery | TransientContextTimeout): TurnDelivery {
  if ('transient' in result) throw new Error(`unexpected transient ${result.outcome}`);
  return result;
}

async function fixture(compiled: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p3-run-performance-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const start = compiled ? ((await import('../dist/composition/root.js')).startCore as unknown as typeof startCore) : startCore;
  const core = await start({
    dataDir,
    uiDir,
    platform,
    runtimePlatformPolicy: coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  if (process.platform === 'win32') {
    expect(core.stack.db.pragmaValue<number>('wal_autocheckpoint')).toBe(0);
    expect(core.stack.db.pragmaValue<number>('synchronous')).toBe(2);
  }
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing web bootstrap ticket');
  const bootstrap = await loopbackHttp({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  const session = JSON.parse(bootstrap.body) as { sessionToken: string };
  return {
    core,
    readHeaders: { host: canonical.host, origin: canonical.origin, 'x-sapilume-web-session': session.sessionToken },
  };
}

describe.each([499, 500, 501, 10_000, 100_000, 500_000])('Agent Run deletion quantum with %i facts', (rows) => {
  let runId: string;
  let core: RunningCore;
  let repository: SqliteAgentRuntimeRepository;

  beforeAll(async () => {
    ({ core } = await fixture(false));
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    repository = new SqliteAgentRuntimeRepository(core.stack.db);
    // Each measurement owns its original corpus; other scale cases must not
    // add records or index pages to this database.
    const run = core.stack.agentRuntime.ensureNativeRun({
      turnId: `delete-scale-turn-${rows}`,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'delete-scale-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'delete-scale-session',
      nativeTurnId: `delete-scale-native-turn-${rows}`,
    }).record;
    core.stack.db.run(
      `WITH RECURSIVE sequence(value) AS (
         SELECT 0 UNION ALL SELECT value + 1 FROM sequence WHERE value + 1 < ?
       )
       INSERT INTO ar_run_fact_links (
         link_id, run_id, exposure_id, kind, source_id, source_revision_id,
         evidence_span_id, native_session_id, native_turn_id, cognition_id,
         cognitive_revision_id, ordinal, command_id, created_at_ms
       )
       SELECT 'delete-scale-link-' || ? || '-' || value, ?, NULL, 'USER_FEEDBACK',
              'source-' || value, 'revision-' || value, 'span-' || value,
              NULL, NULL, NULL, NULL, NULL,
              'delete-scale-command-' || ? || '-' || value, value
       FROM sequence`,
      rows,
      rows,
      run.runId,
      rows,
    );

    runId = run.runId;
    // Finish publishing the fixture before the deletion measurement starts;
    // Windows checkpoints run asynchronously in the production owner.
    if (process.platform === 'win32') await requireWindowsSqliteCheckpointPort(core.stack.db).waitForWriteAheadLogCheckpoint();
  });

  afterAll(async () => {
    if (core !== undefined) {
      await core.close();
      cores.splice(cores.indexOf(core), 1);
    }
  });

  it('deletes at most 500 facts within the quantum budget', () => {
    executed = true;
    if (runId === undefined) throw new Error('deletion corpus was not prepared');
    const startedAt = performance.now();
    const complete = repository.deleteRunBatch(runId, DELETE_FACT_BATCH_SIZE);
    const elapsedMs = performance.now() - startedAt;
    const remaining = core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE run_id = ?', runId)?.count;
    expect(remaining).toBe(Math.max(0, rows - DELETE_FACT_BATCH_SIZE));
    expect(complete).toBe(rows <= DELETE_FACT_BATCH_SIZE);
    console.info(`P3 Agent Run delete quantum budget: ${JSON.stringify({ rows, elapsedMs })}`);
    expect(elapsedMs).toBeLessThanOrEqual(DELETE_QUANTUM_BUDGET_MS);
  });
});

it('meets the bounded Run history, metadata and Context timeout budgets', async () => {
  executed = true;
  const { core, readHeaders } = await fixture(true);
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('Codex test registration missing');
  core.stack.userControl.setAgentConnectionPreference(connection.agentRegistrationId, 'enabled');
  const userId = core.stack.userControl.getState().userId;
  const contextGrant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  const deletionGeneration = core.stack.dataLifecycle.ownerGenerations().deletionGeneration;
  const repository = new SqliteAgentRuntimeRepository(core.stack.db);
  const deterministic = new DeterministicContextPort();
  const runIds: string[] = [];
  const cognitionEvidence: Array<{ sourceId: string; sourceRevisionId: string; evidenceSpanId: string }> = [];
  const initialContextEligibility = () => ({
    eligible: true,
    contextPermissionGeneration: contextGrant.generation,
    deletionGenerationObserved: deletionGeneration,
    conversationCaptureGeneration: 0,
  });

  const seedRuntime = new AgentRuntime(repository, deterministic, CONTEXT_DEADLINE_MS, initialContextEligibility);
  for (let runIndex = 0; runIndex < RUN_COUNT; runIndex += 1) {
    const run = seedRuntime.ensureNativeRun({
      turnId: `p3-performance-turn-${runIndex}`,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p3-performance-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p3-performance-session',
      nativeTurnId: `p3-performance-native-turn-${runIndex}`,
    }).record;
    runIds.push(run.runId);
    for (let feedbackIndex = 0; feedbackIndex < FEEDBACK_REFS_PER_RUN; feedbackIndex += 1) {
      const feedback = core.stack.runFeedback.record({
        userId,
        runId: run.runId,
        exposureId: null,
        commandId: randomUUID(),
        text: `P3 performance feedback ${runIndex}:${feedbackIndex}`,
      });
      if (cognitionEvidence.length < INCLUDED_REVISIONS_PER_EXPOSURE) {
        cognitionEvidence.push({
          sourceId: feedback.sourceId,
          sourceRevisionId: feedback.sourceRevisionId,
          evidenceSpanId: feedback.evidenceSpanId,
        });
      }
    }
    await yieldTurn();
  }

  const cognitionRepository = new SqliteCognitionRepository(core.stack.db, core.stack.readModelStore);
  cognitionRepository.insertTrigger({
    triggerId: 'p3-performance-trigger',
    kind: 'EXPLICIT_COMMAND',
    sourceRevisionId: null,
    observedDeletionGeneration: deletionGeneration,
    processorVersion: 'p3-run-performance-v1',
    priority: 1,
    createdAtMs: 1,
    requestIdFingerprint: null,
  });
  cognitionRepository.insertOperation({
    operationId: 'p3-performance-operation',
    operationKind: 'INTERPRETATION',
    triggerId: 'p3-performance-trigger',
    state: 'completed',
    inputDigest: 'p3-performance',
    permissionSnapshot: null,
    interpretationRounds: 0,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: null,
    claimedAtMs: null,
    leaseUntilMs: null,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs: 1,
    updatedAtMs: 1,
    terminalAtMs: 1,
  });
  for (const [index, evidence] of cognitionEvidence.entries()) {
    cognitionRepository.transact(() =>
      cognitionRepository.insertCognitionWithFirstRevision({
        cognitionId: `p3-performance-cognition-${index}`,
        revisionId: `p3-performance-revision-${index}`,
        statement: `P3 performance directive ${index}`,
        type: 'UserDirective',
        applicability: {
          summary: 'P3 Run performance',
          activities: ['performance'],
          objects: ['Run'],
          toolsTechnologies: ['Sapilume'],
          environments: [],
          audiences: [],
        },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0,
        assertion: 'USER_CONFIRMED',
        createdByOperationId: 'p3-performance-operation',
        basisSpanRefs: [{ ...evidence, ordinal: 0 }],
        createdAtMs: index + 2,
      }),
    );
  }
  const contextReads = new CognitionContextReadFacade({ repository: cognitionRepository, sourceEvidence: core.stack.sourceEvidence });
  const packager = new ContextEvidencePackager({ cognition: contextReads });
  const packaged = packager.package(
    cognitionEvidence.map((_, index) => ({
      cognitionId: `p3-performance-cognition-${index}`,
      revisionId: `p3-performance-revision-${index}`,
    })),
  );
  const items: readonly ContextPackItem[] = packaged.map(({ revision, evidenceSpans }) => ({
    cognitionId: revision.cognitionId,
    revisionId: revision.revisionId,
    type: revision.type,
    applicabilitySummary: revision.applicability.summary,
    statement: revision.statement,
    allowedInfluence: revision.allowedInfluence,
    temporalSummary: JSON.stringify(revision.temporalValidity),
    uncertainty: revision.uncertainty,
    conflictNotice: revision.conflictNotice,
    provenanceHealth: revision.provenanceHealth,
    evidenceState: 'PACKAGED',
    evidenceSpans,
    inclusionCodes: ['INCLUDED_APPLICABILITY_MATCH', 'INCLUDED_TEMPORAL_MATCH', 'INCLUDED_TASK_RELEVANT'],
  }));
  expect(items).toHaveLength(INCLUDED_REVISIONS_PER_EXPOSURE);

  const context: ContextPort = {
    prepare: async (request) => {
      const prepared = await deterministic.prepare(request);
      const owner = core.stack.db.get<{ watermark: number; context_watermark: number }>(
        'SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1',
      );
      if (owner === undefined) throw new Error('Cognition owner state missing');
      const decisions = items.map((item) => ({
        cognitionId: item.cognitionId,
        revisionId: item.revisionId,
        outcome: 'INCLUDED' as const,
        reasonCodes: item.inclusionCodes,
      }));
      const renderedContent = 'Sapilume P3 Run performance context.';
      return {
        ...prepared,
        requestIdentity: contextRequestIdentity(request, String(owner.watermark), new SqliteContextRepository(core.stack.db).cacheBinding()),
        cognitionWatermark: String(owner.watermark),
        contextWatermark: owner.context_watermark,
        retrievalTrace: {
          ...prepared.retrievalTrace,
          evaluatedAtMs: prepared.evaluatedAtMs,
          cognitionWatermark: String(owner.watermark),
          contextWatermark: owner.context_watermark,
          deletionGeneration,
          eligibleCount: items.length,
          lexicalCandidateCount: items.length,
        },
        items,
        decisions,
        renderedContent,
        evidenceOnlyFallback: { ...prepared.evidenceOnlyFallback, items, decisions, renderedContent },
      };
    },
    commit: (prepared, committer) => core.stack.context.commit(prepared, committer),
    readFrozen: (input) => core.stack.context.readFrozen(input),
    explanationSummary: (input) => core.stack.context.explanationSummary(input),
    explain: (input) => core.stack.context.explain(input),
    latestPackForCognition: (cognitionId) => core.stack.context.latestPackForCognition(cognitionId),
    qualifyEvidenceAnswer: (input) => deterministic.qualifyEvidenceAnswer(input),
    evidenceAnswerQualificationStatus: () => deterministic.evidenceAnswerQualificationStatus(),
    close: () => Promise.resolve(),
  };
  const runtime = new AgentRuntime(repository, context, CONTEXT_DEADLINE_MS, initialContextEligibility);

  for (const [runIndex, runId] of runIds.entries()) {
    const common = {
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p3-performance-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p3-performance-session',
      nativeTurnId: `p3-performance-native-turn-${runIndex}`,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: deletionGeneration,
      conversationCaptureGeneration: 0,
      currentCwd: '/synthetic/p3-performance',
      signal: new AbortController().signal,
    } as const;
    const initial = requireCommitted(
      await runtime.requestContextForRun({ ...common, turnId: `p3-performance-turn-${runIndex}`, taskText: 'Measure bounded Run history.' }, () => 'ALLOWED'),
    );
    expect(initial.delivery.outcome, JSON.stringify(initial.delivery)).toBe('PREPARED');
    let exposureId = initial.delivery.exposureId;
    for (let attempt = 1; attempt < EXPOSURES_PER_RUN; attempt += 1) {
      const refresh = requireCommitted(
        await runtime.requestExplicitContext(
          { ...common, runId, baseExposureId: exposureId, requestId: randomUUID(), queryText: `Refresh bounded Run history ${attempt}.` },
          () => 'ALLOWED',
        ),
      );
      expect(refresh.delivery.outcome, JSON.stringify(refresh.delivery)).toBe('PREPARED');
      exposureId = refresh.delivery.exposureId;
    }
    await yieldTurn();
  }

  expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_coordination_records')?.count).toBe(RUN_COUNT);
  expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results')?.count).toBe(RUN_COUNT * EXPOSURES_PER_RUN);
  expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind='CONTEXT_COGNITION'")?.count).toBe(
    RUN_COUNT * EXPOSURES_PER_RUN * INCLUDED_REVISIONS_PER_EXPOSURE,
  );
  expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind='USER_FEEDBACK'")?.count).toBe(
    RUN_COUNT * FEEDBACK_REFS_PER_RUN,
  );

  const detailPath = `/api/v1/agent-runs/${encodeURIComponent(runIds[Math.floor(RUN_COUNT / 2)]!)}`;
  const listMs: number[] = [];
  const detailMs: number[] = [];
  const read = async (path: string, samples: number[]) => {
    const started = performance.now();
    const response = await loopbackHttp({ port: core.port, path, headers: readHeaders, maximumResponseBytes: RESPONSE_BUDGET_BYTES });
    samples.push(performance.now() - started);
    expect(response.status, response.body).toBe(200);
    expect(Buffer.byteLength(response.body)).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    return JSON.parse(response.body) as Record<string, unknown>;
  };
  for (let index = 0; index < WARMUPS; index += 1) {
    await read('/api/v1/agent-runs?limit=50', []);
    await read(detailPath, []);
  }
  let listBody: Record<string, unknown> = {};
  let detailBody: Record<string, unknown> = {};
  for (let index = 0; index < SAMPLES; index += 1) {
    listBody = await read('/api/v1/agent-runs?limit=50', listMs);
    detailBody = await read(detailPath, detailMs);
  }
  expect(listBody.items).toHaveLength(50);
  expect(detailBody).toMatchObject({ exposures: expect.arrayContaining([expect.objectContaining({ outcome: 'PREPARED' })]) });
  expect(detailBody.facts).toHaveLength(50);
  expect(detailBody.nextFactCursor).toEqual(expect.any(String));
  expect(JSON.stringify(detailBody)).not.toContain('P3 performance feedback');

  const startMs: number[] = [];
  const endMs: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const input = {
      turnId: `p3-metadata-turn-${index}`,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p3-metadata-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p3-metadata-session',
      nativeTurnId: `p3-metadata-native-turn-${index}`,
    } as const;
    let started = performance.now();
    const created = runtime.ensureNativeRun(input).record;
    const startDuration = performance.now() - started;
    started = performance.now();
    const ended = runtime.observeRunBoundary({ ...input, eventId: randomUUID(), boundary: 'TERMINAL', observedAtMs: Date.now() });
    const endDuration = performance.now() - started;
    expect(created.contextTimeoutMs).toBe(CONTEXT_DEADLINE_MS);
    expect(ended?.record.state).toBe('ENDED');
    if (index >= WARMUPS) {
      startMs.push(startDuration);
      endMs.push(endDuration);
    }
  }

  const timeoutContext: ContextPort = {
    ...context,
    prepare: async () => {
      throw new ContextDeadlineExceeded();
    },
  };
  const timeoutRuntime = new AgentRuntime(repository, timeoutContext, CONTEXT_DEADLINE_MS, initialContextEligibility);
  const timeout = await timeoutRuntime.requestContextForRun(
    {
      turnId: 'p3-timeout-turn',
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p3-timeout-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'p3-timeout-session',
      nativeTurnId: 'p3-timeout-native-turn',
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: deletionGeneration,
      conversationCaptureGeneration: 0,
      taskText: 'This transient content must never be retained.',
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  if (!('transient' in timeout)) throw new Error('expected Context timeout');
  expect(timeout).toMatchObject({ outcome: 'TIMEOUT', record: { contextTimeoutMs: CONTEXT_DEADLINE_MS } });
  expect('content' in timeout).toBe(false);
  expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs WHERE run_id = ?', timeout.record.runId)?.count).toBe(0);
  expect(
    core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE run_id = ? AND kind='CONTEXT_COGNITION'", timeout.record.runId)
      ?.count,
  ).toBe(0);
  const timeoutDetail = await loopbackHttp({
    port: core.port,
    path: `/api/v1/agent-runs/${encodeURIComponent(timeout.record.runId)}`,
    headers: readHeaders,
    maximumResponseBytes: RESPONSE_BUDGET_BYTES,
  });
  expect(timeoutDetail.status, timeoutDetail.body).toBe(200);
  expect(JSON.parse(timeoutDetail.body)).toMatchObject({ exposures: [expect.objectContaining({ outcome: 'TIMEOUT', contextPackId: null })] });
  expect(timeoutDetail.body).not.toContain('This transient content');

  const metrics = {
    runCount: RUN_COUNT,
    exposureCount: RUN_COUNT * EXPOSURES_PER_RUN,
    contextRevisionRefCount: RUN_COUNT * EXPOSURES_PER_RUN * INCLUDED_REVISIONS_PER_EXPOSURE,
    sourceFeedbackRefCount: RUN_COUNT * FEEDBACK_REFS_PER_RUN,
    listP95Ms: percentile(listMs, 0.95),
    detailP95Ms: percentile(detailMs, 0.95),
    startP95Ms: percentile(startMs, 0.95),
    endP95Ms: percentile(endMs, 0.95),
  };
  console.info(`P3-06 Run performance: ${JSON.stringify(metrics)}`);
  expect(metrics.listP95Ms).toBeLessThanOrEqual(HTTP_P95_BUDGET_MS);
  expect(metrics.detailP95Ms).toBeLessThanOrEqual(HTTP_P95_BUDGET_MS);
  expect(metrics.startP95Ms).toBeLessThanOrEqual(METADATA_P95_BUDGET_MS);
  expect(metrics.endP95Ms).toBeLessThanOrEqual(METADATA_P95_BUDGET_MS);

  const withdrawal = await core.stack.commandRouter.submitBrowserCommand({
    kind: 'FORGET',
    commandText: 'Retire the first synthetic performance directive.',
    callerIdempotencyKey: randomUUID(),
    targetHint: { kind: 'COGNITION_ID', cognitionId: 'p3-performance-cognition-0' },
    useForEvolution: false,
  });
  expect(withdrawal).toMatchObject({
    finalResult: 'SAVED',
    detailCode: 'COGNITION_WITHDRAWN',
  });
  expect(core.stack.db.get<{ count: number }>("SELECT count(*) AS count FROM ar_run_fact_links WHERE kind = 'CONTEXT_COGNITION'")?.count).toBe(
    RUN_COUNT * EXPOSURES_PER_RUN * INCLUDED_REVISIONS_PER_EXPOSURE,
  );
  for (let index = 1; index < INCLUDED_REVISIONS_PER_EXPOSURE - 2; index += 1) {
    const retired = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'FORGET',
      commandText: 'Retire the synthetic directive before the separate mixed judgment corpus.',
      callerIdempotencyKey: randomUUID(),
      targetHint: { kind: 'COGNITION_ID', cognitionId: `p3-performance-cognition-${index}` },
      useForEvolution: false,
    });
    expect(retired).toMatchObject({ finalResult: 'SAVED', detailCode: 'COGNITION_WITHDRAWN' });
  }
  expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind = 'CONTEXT_COGNITION'")?.count).toBe(
    RUN_COUNT * EXPOSURES_PER_RUN * INCLUDED_REVISIONS_PER_EXPOSURE,
  );
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    decisionSupportEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
    expectedDecisionSupportRevision: 0,
  });
  const deliveryScope = {
    maxCadence: 'NORMAL' as const,
    maxExpressionDepth: 'COMPACT' as const,
    allowAutoActivationWithinEnvelope: false,
    interventionBudgetRevisionRef: 1 as const,
  };
  core.stack.decisionSupportEnvelope.approve({
    commandId: randomUUID(),
    scope: deliveryScope,
    approvalText: decisionSupportEnvelopeApprovalText(deliveryScope),
    expectedGeneration: 0,
    expectedP5Revision: 1,
    expectedDecisionSupportRevision: 1,
  });
  createJudgmentStandardCorpus(core, 5, 3, false);
  const mixedTaskText = 'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.';
  const currentHeads = core.stack.db.all<{ cognition_id: string; current_revision_id: string }>(
    "SELECT cognition_id, current_revision_id FROM cg_cognitions WHERE lifecycle_state = 'ACTIVE'",
  );
  expect(
    new SqliteCognitionLexicalStore(core.stack.db).rebuild(
      currentHeads.map(({ cognition_id: cognitionId, current_revision_id: revisionId }) => ({ cognitionId, revisionId })),
      Date.now(),
    ),
  ).toBe(currentHeads.length);
  await vi.waitFor(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      expect(core.stack.db.get("SELECT count(*) AS count FROM app_cognition_fts_work_receipts WHERE status <> 'done'")).toEqual({ count: 0 });
    },
    { timeout: 30_000 },
  );
  await core.stack.cognitionLexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
  expect(core.stack.cognitionLexicalIndex.projectionStatus().readiness).toBe('CURRENT');
  let p5Blocks = 0;
  let budgetOmitted = 0;
  const mixedReasons: string[] = [];
  const mixedRunIds: string[] = [];
  for (let runIndex = 0; runIndex < 3; runIndex += 1) {
    const turnId = `p5-mixed-run-${runIndex}`;
    const common = {
      userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p5-mixed-run-installation',
      agentSessionGeneration: 1,
      nativeSessionId: turnId,
      nativeTurnId: turnId,
      contextPermissionGeneration: contextGrant.generation,
      deletionGenerationObserved: deletionGeneration,
      conversationCaptureGeneration: 0,
      currentCwd: '/synthetic/p5-mixed-run',
      signal: new AbortController().signal,
    } as const;
    const result = requireCommitted(await requestSourceBoundContext(core, { ...common, turnId, taskText: mixedTaskText }, () => 'ALLOWED'));
    expect(result.delivery.outcome, JSON.stringify(result.delivery)).toBe('PREPARED');
    mixedRunIds.push(result.record.runId);
    const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE exposure_id = ?', result.delivery.exposureId);
    if (pack === undefined) throw new Error('P5 mixed Run Pack missing');
    const support = core.stack.context.explain({ packId: pack.pack_id })?.decisionSupport;
    mixedReasons.push(support?.frame.reason ?? 'NO_FRAME');
    if (support?.frame.reason === 'INCLUDED' && support.block !== null) p5Blocks += 1;
    if (support?.frame.reason === 'BUDGET_EXHAUSTED' && support.block === null) budgetOmitted += 1;
    let exposureId = result.delivery.exposureId;
    for (let refresh = 1; refresh < EXPOSURES_PER_RUN; refresh += 1) {
      const next = requireCommitted(
        await core.stack.agentRuntime.requestExplicitContext(
          { ...common, runId: result.record.runId, baseExposureId: exposureId, requestId: randomUUID(), queryText: `Refresh mixed Run ${refresh}.` },
          () => 'ALLOWED',
        ),
      );
      expect(next.delivery.outcome).toBe('PREPARED');
      exposureId = next.delivery.exposureId;
    }
  }
  expect(p5Blocks, JSON.stringify(mixedReasons)).toBe(1);
  expect(budgetOmitted).toBe(2);
  expect(core.stack.db.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_coordination_records')?.count).toBeGreaterThanOrEqual(
    RUN_COUNT + mixedRunIds.length,
  );
  expect(
    core.stack.db.get<{ count: number }>(
      `SELECT count(*) AS count FROM ar_context_delivery_results WHERE run_id IN (${mixedRunIds.map(() => '?').join(', ')})`,
      ...mixedRunIds,
    )?.count,
  ).toBe(mixedRunIds.length * EXPOSURES_PER_RUN);
  const mixedMetrics = {
    baselineRuns: RUN_COUNT,
    baselineExposures: RUN_COUNT * EXPOSURES_PER_RUN,
    mixedRuns: mixedRunIds.length,
    p5Blocks,
    budgetOmitted,
  };
  console.info(`P5 mixed Run corpus: ${JSON.stringify(mixedMetrics)}`);
}, 60_000);
