import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { SqliteAgentRuntimeRepository } from '../src/adapters/sqlite/agent-runtime-repository.js';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { SqliteContextRepository } from '../src/adapters/sqlite/context-repository.js';
import { SqliteDataLifecycleRepository } from '../src/adapters/sqlite/data-lifecycle-repository.js';
import { SqliteJudgmentStandardStore } from '../src/adapters/sqlite/judgment-standard-store.js';
import { SqliteSourceEvidenceRepository } from '../src/adapters/sqlite/source-evidence-repository.js';
import type { SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { requireWindowsSqliteCheckpointPort } from '../src/adapters/sqlite/windows-sqlite-database.js';
import { openDatabase } from '../src/composition/database-platform-policy.js';
import { coreRuntimePlatformPolicyFor } from '../src/composition/core-runtime-platform-policy.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { AgentRuntime, type TransientContextTimeout, type TurnDelivery } from '../src/modules/agent-runtime/agent-runtime.js';
import { CognitionContextReadFacade } from '../src/modules/cognition/cognition-context-read-facade.js';
import type { CognitionReadPort } from '../src/modules/cognition/cognition-contract.js';
import { ContextWorkerPool } from '../src/modules/context/context-worker-pool.js';
import { EmbeddingQueryStage } from '../src/modules/context/embedding-query-stage.js';
import { HybridRetrievalSelector } from '../src/modules/context/hybrid-retrieval-selector.js';
import { VectorGenerationUnavailable } from '../src/modules/context/cognition-vector-generation.js';
import { RerankerStage } from '../src/modules/context/reranker-stage.js';
import { Context } from '../src/modules/context/context.js';
import { ContextEvidencePackager } from '../src/modules/context/context-evidence-packager.js';
import { SourceEvidence } from '../src/modules/source-evidence/source-evidence.js';
import { DataLifecycle } from '../src/modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { CognitionLexicalIndex } from '../src/support/lexical-index/cognition-lexical-index.js';
import { SqliteCognitionLexicalStore } from '../src/support/lexical-index/cognition-lexical-store.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { InMemorySecureCredentialStore } from '../src/platform/platform-adapter.js';
import { childProcessesByCommandFragment } from './process-memory.js';

const NORMAL_WARMUPS = 3;
const NORMAL_SAMPLES = 30;
const CONCURRENCY = 8;
const CONTEXT_DEADLINE_MS = 1_500;
const CONTEXT_CORPUS_SIZE = 5_000;
const roots: string[] = [];
let database: SqliteDatabase | null = null;
let context: Context | null = null;
let executed = false;

afterAll(async () => {
  const failures: unknown[] = [];
  try {
    await context?.close();
  } catch (error) {
    failures.push(error);
  }
  try {
    if (database?.isOpen) {
      if (process.platform === 'win32') await requireWindowsSqliteCheckpointPort(database).drainWriteAheadLogCheckpoint();
      database.close();
    }
  } catch (error) {
    failures.push(error);
  }
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (!executed) failures.unshift(new Error('P1R-06 Context performance denominator did not execute'));
  if (failures.length > 0) throw new AggregateError(failures, 'P1R-06 Context performance cleanup failed');
});

const percentile = (values: readonly number[], fraction: number): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]!;
};

const deliveryOutcome = (result: TurnDelivery | TransientContextTimeout) => ('transient' in result ? result.outcome : result.delivery.outcome);

function requireCommitted(result: TurnDelivery | TransientContextTimeout): TurnDelivery {
  if ('transient' in result) throw new Error(`unexpected transient ${result.outcome}`);
  return result;
}

function childProcesses(commandFragment = 'context-worker-entry.js'): Array<{ pid: number; rssBytes: number }> {
  return childProcessesByCommandFragment(process.pid, commandFragment);
}

async function waitForExit(pids: readonly number[], commandFragment = 'context-worker-entry.js'): Promise<void> {
  const deadline = performance.now() + 1_000;
  while (performance.now() < deadline) {
    const live = new Set(childProcesses(commandFragment).map((child) => child.pid));
    if (pids.every((pid) => !live.has(pid))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Context workers did not exit: ${pids.join(',')}`);
}

function startLagSampler(intervalMs = 5): { stop: () => number } {
  const samples: number[] = [];
  let expected = performance.now() + intervalMs;
  const timer = setInterval(() => {
    const now = performance.now();
    samples.push(Math.max(0, now - expected));
    expected = now + intervalMs;
  }, intervalMs);
  return {
    stop: () => {
      clearInterval(timer);
      return samples.length === 0 ? 0 : percentile(samples, 0.99);
    },
  };
}

it('meets the production readonly Context pool, deadline and atomic commit budgets', async () => {
  executed = true;
  const root = mkdtempSync(join(tmpdir(), 'sapilume-context-performance-'));
  roots.push(root);
  const dbPath = join(root, 'sapilume.db');
  database = openDatabase(dbPath, 1_000);
  database.enableWriteAheadLog();
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);

  const readModels = new ReadModelStore(database);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, readModels));
  const grant = dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId: 'user-1',
    scope: exactDataUseScope({ agent: 'agent-1' }),
  });
  const cognitionRepository = new SqliteCognitionRepository(database, readModels);
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, readModels), dataLifecycle);
  const evidencePayload = Buffer.from('canonical evidence');
  const evidenceDigest = createHash('sha256').update(evidencePayload).digest('hex');
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
       connector_installation_id, native_session_id, portable_origin_id,
       source_generation, lifecycle_state, created_at_ms
     ) VALUES (
       'source-performance', 'user-1', 'FILE', x'01', NULL, NULL, NULL,
       NULL, 1, 'ACTIVE', 1
     )`,
  );
  database.run(`INSERT INTO se_content_objects VALUES ('content-performance', ?, ?, ?, 1, NULL)`, evidenceDigest, evidencePayload.byteLength, evidencePayload);
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, parent_source_revision_id, revision_seq,
       revision_kind, completeness, content_id, cwd_hint, native_turn_id,
       permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES (
       'source-revision-performance', 'source-performance', NULL, 1,
       'FILE_IMPORTED', 'COMPLETE', 'content-performance', NULL, NULL,
       0, 0, 1, 1, 1
     )`,
  );
  database.run(
    `INSERT INTO se_evidence (
       evidence_id, source_revision_id, role, fragment_ordinal,
       agent_registration_id, portable_origin_id, created_at_ms
     ) VALUES (
       'evidence-performance', 'source-revision-performance', 'DOCUMENT', 0, NULL, NULL, 1
     )`,
  );
  database.run(
    `INSERT INTO se_evidence_spans VALUES (
       'span-performance', 'evidence-performance', 0, ?, ?, 1, 1, 1
     )`,
    evidencePayload.byteLength,
    evidenceDigest,
  );
  const lexicalStore = new SqliteCognitionLexicalStore(database);
  cognitionRepository.insertTrigger({
    triggerId: 'performance-trigger',
    kind: 'EXPLICIT_COMMAND',
    sourceRevisionId: null,
    observedDeletionGeneration: 0,
    processorVersion: 'p1r06-context-performance-v1',
    priority: 1,
    createdAtMs: 1,
    requestIdFingerprint: null,
  });
  cognitionRepository.insertOperation({
    operationId: 'performance-operation',
    operationKind: 'INTERPRETATION',
    triggerId: 'performance-trigger',
    state: 'completed',
    inputDigest: 'performance',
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
  for (let index = 0; index < CONTEXT_CORPUS_SIZE; index += 1) {
    database.transaction(() => {
      cognitionRepository.insertCognitionWithFirstRevision({
        cognitionId: `cognition-${index}`,
        revisionId: `revision-${index}`,
        statement: `Deployment policy ${index}: preserve the canonical owner.`,
        type: index % 10 === 0 ? 'UserDirective' : 'WorldClaim',
        applicability: {
          summary: 'deployment review',
          activities: ['deployment', 'review'],
          objects: [],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: (index % 1_000) / 1_000,
        assertion: 'USER_CONFIRMED',
        createdByOperationId: 'performance-operation',
        basisSpanRefs: [
          {
            evidenceSpanId: 'span-performance',
            sourceRevisionId: 'source-revision-performance',
            sourceId: 'source-performance',
            ordinal: 0,
          },
        ],
        createdAtMs: index + 2,
      });
      lexicalStore.recordProjectionWork({
        revisionId: `revision-${index}`,
        cognitionId: `cognition-${index}`,
        supersedesRevisionId: null,
        createdAtMs: index + 2,
      });
    });
  }
  expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_cognitions')?.count).toBe(CONTEXT_CORPUS_SIZE);

  const lexicalOwner = {
    readLexicalProjection: (revisionId: string) => {
      const head = cognitionRepository.getRevisionHead(revisionId);
      return head === null || !head.isCurrentHead || head.lifecycle !== 'ACTIVE' || head.deleted
        ? null
        : {
            revisionId: head.revisionId,
            cognitionId: head.cognitionId,
            statement: head.statement,
            type: head.type,
            applicability: head.applicability,
            temporalValidity: head.temporalValidity,
          };
    },
    listCurrentRevisionRefs: () => cognitionRepository.listCurrentRevisionRefs(),
  };
  const lexicalIndex = new CognitionLexicalIndex({
    store: lexicalStore,
    projectionSource: () => lexicalOwner,
    retryPolicy: { maxAttempts: 1, delayMs: () => 0 },
    claimLeaseMs: 10_000,
  });
  await lexicalIndex.drainRebuild(Date.now(), new AbortController().signal);
  expect(lexicalIndex.projectionStatus().isCurrent).toBe(true);
  if (process.platform === 'win32') coreRuntimePlatformPolicyFor('windows').startDatabasePublication(database);

  const contextReads = new CognitionContextReadFacade({
    repository: cognitionRepository,
    sourceEvidence,
  });
  const cognition: CognitionReadPort = {
    readCurrent: (revisionIds) => contextReads.readCurrent(revisionIds),
  };
  const evidencePackager = new ContextEvidencePackager({ cognition, sourceEvidence });
  const pool = new ContextWorkerPool({
    databasePath: dbPath,
    workerEntryPath: fileURLToPath(new URL('../dist/modules/context/worker/context-worker-entry.js', import.meta.url)),
  });
  const contextDatabase = database;
  const credentials = new InMemorySecureCredentialStore();
  const createContext = (worker: ContextWorkerPool) => {
    const selector = new HybridRetrievalSelector({
      worker,
      cognition,
      embeddingQuery: new EmbeddingQueryStage({
        vectors: {
          queryAdmission: () => {
            throw new VectorGenerationUnavailable();
          },
        },
        dataLifecycle,
        profiles: () => [],
        userId: () => 'user-1',
        credentials,
        credentialService: 'performance-embedding',
        adapterFactory: () => {
          throw new Error('disabled Embedding adapter was called');
        },
      }),
      reranker: new RerankerStage({
        cognition,
        dataLifecycle,
        profiles: () => [],
        userId: () => 'user-1',
        credentials,
        credentialService: 'performance-reranker',
        adapterFactory: () => {
          throw new Error('disabled Reranker adapter was called');
        },
        deadlineNowMs: () => performance.now(),
        wallNowMs: () => Date.now(),
      }),
      deadlineNowMs: () => performance.now(),
      wallNowMs: () => Date.now(),
    });
    return new Context({
      repository: new SqliteContextRepository(contextDatabase),
      interventionBudget: { reserve: () => true },
      p5Settings: { read: () => ({ p5Enabled: false, p5Revision: 0, decisionSupportEnabled: false, decisionSupportRevision: 0 }) },
      decisionSupportDeliveryPolicy: () => ({
        cadence: 'QUIET',
        expressionDepth: 'COMPACT',
        candidateId: null,
        evaluationId: null,
        policyRevision: 0,
        bundleDigest: null,
        targetDigest: 'a'.repeat(64),
      }),
      judgmentStandards: {
        isStructuredRevision: (revisionId) => new SqliteJudgmentStandardStore(contextDatabase).isStructuredRevision(revisionId),
        read: () => null,
        currentEvidenceRelations: () => [],
        currentCounterexamples: () => [],
      },
      judgmentSignals: { presentationHold: () => false },
      selector,
      evidencePackager,
      evidenceAnswer: {
        previewAnswer: async () => {
          throw new Error('unexpected evaluation preview');
        },
        evaluationQualificationPlan: () => {
          throw new Error('unexpected evaluation qualification');
        },
        runEvaluationQualificationCase: async () => {
          throw new Error('unexpected evaluation qualification case');
        },
        saveEvaluationQualification: () => {
          throw new Error('unexpected evaluation qualification save');
        },
        answer: async () => ({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' }),
        qualify: async () => undefined,
        status: () => ({
          state: 'UNQUALIFIED',
          qualifiedModes: 0,
          executableModes: 1,
          modelIdentityKind: null,
          expiresAtMs: null,
        }),
        isCurrent: () => true,
        listOnlyByUserChoice: () => true,
      },
      retentionDays: () => 30,
      nowMs: () => Date.now(),
      deadlineNowMs: () => performance.now(),
    });
  };
  context = createContext(pool);
  const selectorProbe = await pool.select({
    consumer: 'CONTEXT',
    userId: 'user-1',
    agentRegistrationId: 'agent-1',
    contextPermissionGeneration: grant.generation,
    terms: ['deployment'],
    evaluatedAtMs: Date.now(),
    limit: 80,
    deadlineMs: performance.now() + CONTEXT_DEADLINE_MS,
    vectorQuery: null,
    vectorState: 'DISABLED_INDEX',
  });
  expect(selectorProbe).toMatchObject({
    cognitionWatermark: String(cognitionRepository.cognitionHeadIdentity().watermark),
    candidateRefs: expect.any(Array),
  });
  const initialContextEligibility = () => ({ eligible: true, contextPermissionGeneration: grant.generation, deletionGenerationObserved: 0 });
  const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, CONTEXT_DEADLINE_MS, initialContextEligibility);
  let ordinal = 0;
  const deliver = () =>
    runtime.requestContextForRun(
      {
        turnId: `performance-turn-${ordinal}`,
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: `native-turn-${ordinal++}`,
        contextPermissionGeneration: grant.generation,
        deletionGenerationObserved: 0,
        taskText: 'Review the deployment policy and canonical owner.',
        currentCwd: '/synthetic/performance',
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );

  for (let index = 0; index < NORMAL_WARMUPS; index += 1) {
    expect(requireCommitted(await deliver()).delivery.outcome).toBe('PREPARED');
  }
  const lag = startLagSampler();
  const normalMs: number[] = [];
  let lagP99Ms: number;
  try {
    for (let index = 0; index < NORMAL_SAMPLES; index += 1) {
      const started = performance.now();
      const delivered = requireCommitted(await deliver());
      normalMs.push(performance.now() - started);
      expect(delivered.delivery.outcome).toBe('PREPARED');
      expect(Buffer.byteLength(delivered.content ?? '', 'utf8')).toBeLessThanOrEqual(2_200);
      expect(delivered.content).toContain('activities=["deployment","review"]');
      expect(delivered.content).toContain('time=STANDING');
      expect(delivered.content).toContain('source=HEALTHY');
    }
  } finally {
    lagP99Ms = lag.stop();
  }
  const normal = {
    p50: percentile(normalMs, 0.5),
    p95: percentile(normalMs, 0.95),
    p99: percentile(normalMs, 0.99),
    max: Math.max(...normalMs),
    lagP99Ms,
  };
  console.info(`P1R-06 Context normal: ${JSON.stringify(normal)}`);
  expect(normal.p95).toBeLessThanOrEqual(350);
  expect(normal.p99).toBeLessThanOrEqual(1_000);
  expect(normal.max).toBeLessThanOrEqual(1_500);
  expect(normal.lagP99Ms).toBeLessThanOrEqual(30);
  expect(
    database.get<{ maxItems: number; maxChars: number }>(
      `SELECT COALESCE(MAX(item_count), 0) AS maxItems,
            COALESCE(MAX(length(rendered_content)), 0) AS maxChars
     FROM (SELECT pack.pack_id, pack.rendered_content, COUNT(item.ordinal) AS item_count
           FROM ct_context_packs AS pack
           LEFT JOIN ct_context_pack_items AS item ON item.pack_id = pack.pack_id
           GROUP BY pack.pack_id)`,
    ),
  ).toEqual({ maxItems: 10, maxChars: expect.any(Number) });
  expect(
    database.get<{ maxChars: number }>('SELECT COALESCE(MAX(length(rendered_content)), 0) AS maxChars FROM ct_context_packs')!.maxChars,
  ).toBeLessThanOrEqual(2_200);

  const burst = await Promise.all(Array.from({ length: CONCURRENCY }, () => deliver()));
  expect(burst.filter((result) => deliveryOutcome(result) === 'PREPARED')).toHaveLength(2);
  expect(burst.filter((result) => deliveryOutcome(result) === 'UNAVAILABLE')).toHaveLength(6);

  const rowCounts = () => ({
    packs: contextDatabase.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')!.count,
    runs: contextDatabase.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_coordination_records')!.count,
    deliveries: contextDatabase.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results')!.count,
    factLinks: contextDatabase.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_fact_links')!.count,
  });
  const rowsBeforeTimeout = rowCounts();
  const rowsAfterTwoTimeouts = {
    ...rowsBeforeTimeout,
    runs: rowsBeforeTimeout.runs + 2,
    deliveries: rowsBeforeTimeout.deliveries + 2,
  };
  let timeoutMs: number;
  let timeoutReplacements: Array<{ pid: number; rssBytes: number }>;
  if (process.platform !== 'win32') {
    const stoppedWorkers = childProcesses();
    expect(stoppedWorkers).toHaveLength(2);
    for (const worker of stoppedWorkers) process.kill(worker.pid, 'SIGSTOP');
    const timeoutStarted = performance.now();
    const timedOut = await Promise.all([deliver(), deliver()]);
    timeoutMs = performance.now() - timeoutStarted;
    expect(timedOut.map(deliveryOutcome)).toEqual(['TIMEOUT', 'TIMEOUT']);
    expect(rowCounts()).toEqual(rowsAfterTwoTimeouts);
    await waitForExit(stoppedWorkers.map((worker) => worker.pid));
    timeoutReplacements = childProcesses();
    expect(timeoutReplacements.some((worker) => !stoppedWorkers.some((old) => old.pid === worker.pid))).toBe(true);
  } else {
    const timeoutWorkerCommand = 'context-worker-fixture.mjs';
    const timeoutPool = new ContextWorkerPool({
      databasePath: dbPath,
      workerEntryPath: fileURLToPath(new URL('../test-fixtures/context-worker-fixture.mjs', import.meta.url)),
      defaultSize: 2,
      maxSize: 2,
    });
    const timeoutContext = createContext(timeoutPool);
    const timeoutRuntime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), timeoutContext, CONTEXT_DEADLINE_MS, initialContextEligibility);
    let timeoutOrdinal = 0;
    const timeoutDeliver = () =>
      timeoutRuntime.requestContextForRun(
        {
          turnId: `performance-timeout-turn-${timeoutOrdinal}`,
          userId: 'user-1',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: 'session-1',
          nativeTurnId: `native-timeout-turn-${timeoutOrdinal++}`,
          contextPermissionGeneration: grant.generation,
          deletionGenerationObserved: 0,
          taskText: 'slow',
          currentCwd: '/synthetic/performance',
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
    try {
      timeoutPool.start();
      const stalledWorkers = childProcesses(timeoutWorkerCommand);
      expect(stalledWorkers).toHaveLength(2);
      const timeoutStarted = performance.now();
      const timedOut = await Promise.all([timeoutDeliver(), timeoutDeliver()]);
      timeoutMs = performance.now() - timeoutStarted;
      expect(timedOut.map(deliveryOutcome)).toEqual(['TIMEOUT', 'TIMEOUT']);
      expect(rowCounts()).toEqual(rowsAfterTwoTimeouts);
      await waitForExit(
        stalledWorkers.map((worker) => worker.pid),
        timeoutWorkerCommand,
      );
      timeoutReplacements = childProcesses(timeoutWorkerCommand);
      expect(timeoutReplacements).toHaveLength(2);
      expect(timeoutReplacements.some((worker) => !stalledWorkers.some((old) => old.pid === worker.pid))).toBe(true);
    } finally {
      await timeoutContext.close();
    }
  }
  expect(timeoutMs).toBeLessThanOrEqual(1_750);

  expect(requireCommitted(await deliver()).delivery.outcome).toBe('PREPARED');
  const replacements = childProcesses();
  expect(replacements.length).toBeGreaterThanOrEqual(1);
  expect(replacements.every((worker) => worker.rssBytes <= 256 * 1024 * 1024)).toBe(true);
  console.info(`P1R-06 Context timeout: ${JSON.stringify({ timeoutMs, timeoutReplacements, productionWorkers: replacements })}`);
}, 60_000);
