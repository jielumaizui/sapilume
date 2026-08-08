import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../src/adapters/sqlite/configuration-repository.js';
import { SqliteContextRepository } from '../src/adapters/sqlite/context-repository.js';
import { SqliteDataLifecycleRepository } from '../src/adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../src/adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../src/adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { buildCoreStack } from '../src/composition/core-stack.js';
import { Cognition, CognitionConfiguration } from '../src/modules/cognition/cognition.js';
import { DistillationConfiguration } from '../src/modules/cognition/distillation-configuration.js';
import { Context } from '../src/modules/context/context.js';
import { DataLifecycle } from '../src/modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../src/modules/source-evidence/source-evidence.js';
import { UserControl } from '../src/modules/user-control/user-control.js';
import { InMemorySecureCredentialStore } from '../src/platform/platform-adapter.js';
import { CognitionLexicalIndex } from '../src/support/lexical-index/cognition-lexical-index.js';
import { SqliteCognitionLexicalStore } from '../src/support/lexical-index/cognition-lexical-store.js';
import {
  F1_SCALE,
  F1_CONTEXT_TOPIC_COUNT,
  F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS,
  F1_SYNTHETIC_CORPUS_SEED,
  type F1SyntheticCorpus,
  seedF1LexicalProjection,
  seedF1SyntheticCorpus,
} from './f1-synthetic-corpus.js';

const WARMUP_COUNT = 5;
const SAMPLE_COUNT = 1_000;
const BATCH_COUNT = 10;
const SAMPLES_PER_BATCH = SAMPLE_COUNT / BATCH_COUNT;

function percentile(samples: readonly number[], value: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(sorted.length * value) - 1);
  return sorted[index] ?? 0;
}

describe('F1 fixed-scale Context owner gate', () => {
  let dir: string | undefined;
  let db: SqliteDatabase | undefined;
  let corpus: F1SyntheticCorpus;
  let context: Context;
  let userControl: UserControl;
  const samples: number[] = [];
  let largestItemCount = 0;
  let largestRenderedLength = 0;
  let setupCompleted = false;
  let cpuStarted: NodeJS.CpuUsage | undefined;

  const requestFor = (index: number) => ({
    runId: `benchmark-run-${index}`,
    userId: userControl.getState().userId,
    projectId: corpus.projectId,
    agentRegistrationId: corpus.fixtureAgentRegistrationIds[
      index % corpus.fixtureAgentRegistrationIds.length
    ] as string,
    connectorInstallationId: 'benchmark-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'benchmark-session',
    nativeTurnId: `benchmark-turn-${index}`,
    currentCwd: null,
    taskText: `topic${String((index % F1_CONTEXT_TOPIC_COUNT) + 1).padStart(3, '0')}`,
    deadlineMs: Number.MAX_SAFE_INTEGER,
    contextPermissionGeneration: 1,
    deletionGenerationObserved: 0,
  });

  beforeAll(() => {
    cpuStarted = process.cpuUsage();
    dir = mkdtempSync(join(tmpdir(), 'sapilume-f1-context-'));
    db = openDatabase(join(dir, 'f1-context.db'), 5_000);
    runMigrations(db, defaultMigrationsDir);
    corpus = seedF1SyntheticCorpus(db);
    seedF1LexicalProjection(db);
    const database = db;

    // This is the same boot-time failure-status projection that runs before
    // the HTTP surface binds. Keep it in the fixed corpus gate: a scale
    // fixture must never turn a real owner failure into a logged TypeError.
    expect(() => buildCoreStack({
      database,
      installationId: 'f1-context-benchmark',
      requestedDataDir: dir as string,
      credentials: new InMemorySecureCredentialStore(),
    }).synchronizeFailureProjection()).not.toThrow();

    const configuration = new SqliteConfigurationRepository(db);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
      configuration,
    );
    userControl = new UserControl(new SqliteUserControlRepository(db));
    const lexicalStore = new SqliteCognitionLexicalStore(db);
    let cognition: Cognition;
    const lexicalIndex = new CognitionLexicalIndex({
      store: lexicalStore,
      projectionSource: () => cognition,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    cognition = new Cognition({
      repository: new SqliteCognitionRepository(db),
      sourceEvidence,
      dataLifecycle,
      scopeAuthorization: userControl,
      modelResolver: async () => null,
      configuration: new CognitionConfiguration(configuration),
      distillation: new DistillationConfiguration({
        configurationStore: configuration,
        activeModelBudgets: () => null,
      }),
      relationCandidates: lexicalIndex,
      lexicalReceipts: lexicalStore,
      userId: () => userControl.getState().userId,
      modelTimeoutMs: () => 30_000,
      evidenceWaitMaxMs: () => 30_000,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    context = new Context({
      repository: new SqliteContextRepository(db),
      lexicalCandidates: lexicalIndex,
      cognition,
      outputBudgetChars: () => 2_200,
      maxItems: () => 20,
      retentionDays: () => 30,
      nowMs: () => F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS,
      deadlineNowMs: () => 0,
    });

    expect(lexicalIndex.projectionStatus()).toEqual({
      pendingReceipts: 0,
      processingReceipts: 0,
      failedReceipts: 0,
      appliedReceiptSeq: F1_SCALE.activeCognitiveRevisions,
      latestWrittenReceiptSeq: F1_SCALE.activeCognitiveRevisions,
      isCurrent: true,
    });
    expect(cognition.currentWatermark()).toBe(String(F1_SCALE.activeCognitiveRevisions));
    expect(corpus.seed).toBe(F1_SYNTHETIC_CORPUS_SEED);
    expect(
      db.all<{ agent_registration_id: string; agent_instance_key: string; preference: string }>(
        `SELECT registration.agent_registration_id, registration.agent_instance_key, preference.preference
         FROM uc_agent_registrations AS registration
         JOIN uc_agent_connection_preferences AS preference
           ON preference.agent_registration_id = registration.agent_registration_id
         ORDER BY registration.agent_registration_id`,
      ),
    ).toEqual(corpus.fixtureAgentRegistrationIds.map((agentRegistrationId, index) => ({
      agent_registration_id: agentRegistrationId,
      agent_instance_key: `fixture-${String(index + 1).padStart(2, '0')}`,
      preference: 'disabled',
    })));
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM uc_local_agent_bindings')?.n,
    ).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM lag_agent_sessions')?.n).toBe(0);
    expect(
      db.all<{ agent_registration_id: string; n: number }>(
        `SELECT scope_agent_registration_id AS agent_registration_id, COUNT(*) AS n
         FROM cg_revisions
         WHERE effective_scope = 'PROJECT_AGENT'
         GROUP BY scope_agent_registration_id
         ORDER BY scope_agent_registration_id`,
      ),
    ).toEqual(corpus.fixtureAgentRegistrationIds.map((agentRegistrationId) => ({
      agent_registration_id: agentRegistrationId,
      n: F1_SCALE.activeCognitiveRevisions / 32 + 8,
    })));
    expect(
      db.all<{ temporal_validity: string; effective_from_ms: number | null; expires_at_ms: number | null; n: number }>(
        `SELECT temporal_validity, effective_from_ms, expires_at_ms, COUNT(*) AS n
         FROM cg_revisions
         WHERE cognition_id LIKE 'cognition-%'
         GROUP BY temporal_validity, effective_from_ms, expires_at_ms
         ORDER BY temporal_validity, effective_from_ms, expires_at_ms`,
      ),
    ).toEqual([
      { temporal_validity: 'EFFECTIVE_DURING', effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS - 2, expires_at_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS, n: F1_SCALE.activeCognitiveRevisions / 8 },
      { temporal_validity: 'EFFECTIVE_DURING', effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS - 1, expires_at_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1, n: F1_SCALE.activeCognitiveRevisions / 8 - F1_SCALE.agentRegistrations },
      { temporal_validity: 'EFFECTIVE_DURING', effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1, expires_at_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 2, n: F1_SCALE.agentRegistrations },
      { temporal_validity: 'EFFECTIVE_FROM', effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS - 1, expires_at_ms: null, n: F1_SCALE.activeCognitiveRevisions / 8 },
      { temporal_validity: 'EFFECTIVE_FROM', effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS, expires_at_ms: null, n: F1_SCALE.activeCognitiveRevisions / 8 },
      { temporal_validity: 'EFFECTIVE_FROM', effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1, expires_at_ms: null, n: F1_SCALE.activeCognitiveRevisions / 8 },
      { temporal_validity: 'EXPIRES_AT', effective_from_ms: null, expires_at_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS, n: F1_SCALE.activeCognitiveRevisions / 8 },
      { temporal_validity: 'EXPIRES_AT', effective_from_ms: null, expires_at_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1, n: F1_SCALE.activeCognitiveRevisions / 8 },
      { temporal_validity: 'STANDING', effective_from_ms: null, expires_at_ms: null, n: F1_SCALE.activeCognitiveRevisions / 8 },
    ]);
    const expectedCases = [
      'STANDING',
      'EFFECTIVE_FROM_PAST',
      'EFFECTIVE_FROM_BOUNDARY',
      'EFFECTIVE_FROM_FUTURE',
      'EXPIRES_AT_FUTURE',
      'EXPIRES_AT_BOUNDARY',
      'EFFECTIVE_DURING_BEFORE',
      'EFFECTIVE_DURING_INSIDE',
      'EFFECTIVE_DURING_AFTER',
    ];
    expect(corpus.temporalMarkers).toHaveLength(
      F1_SCALE.agentRegistrations * expectedCases.length,
    );
    for (const agentRegistrationId of corpus.fixtureAgentRegistrationIds) {
      expect(
        corpus.temporalMarkers
          .filter((marker) => marker.agentRegistrationId === agentRegistrationId)
          .map((marker) => marker.caseId)
          .sort(),
      ).toEqual([...expectedCases].sort());
    }
    for (const [index, marker] of corpus.temporalMarkers.entries()) {
      const permitted = context.prepare({
        ...requestFor(SAMPLE_COUNT + index),
        projectId: marker.projectId,
        agentRegistrationId: marker.agentRegistrationId,
        nativeTurnId: `temporal-visible-${index}`,
        taskText: marker.taskText,
      });
      const decision = permitted.decisions.find(
        (candidate) => candidate.revisionId === marker.revisionId,
      );
      expect(decision, `${marker.agentRegistrationId}/${marker.caseId}`).toEqual(
        expect.objectContaining({
          outcome: marker.expectedOutcome,
          reasonCodes: expect.arrayContaining([marker.expectedReasonCode]),
        }),
      );
      expect(permitted.items.some((item) => item.revisionId === marker.revisionId)).toBe(
        marker.expectedOutcome === 'INCLUDED',
      );

      context.commit(permitted, () => undefined);
      expect(context.explain({
        packId: permitted.packId,
        projectId: marker.projectId,
        cognitionId: marker.cognitionId,
      })).toMatchObject({
        packId: permitted.packId,
        evaluatedAtMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS,
        status: 'FROZEN',
        decisions: [
          {
            cognitionId: marker.cognitionId,
            revisionId: marker.revisionId,
            outcome: marker.expectedOutcome,
            reasonCodes: expect.arrayContaining([marker.expectedReasonCode]),
          },
        ],
      });

      for (const otherAgentRegistrationId of corpus.fixtureAgentRegistrationIds) {
        if (otherAgentRegistrationId === marker.agentRegistrationId) continue;
        const hidden = context.prepare({
          ...requestFor(SAMPLE_COUNT + corpus.temporalMarkers.length + index),
          projectId: marker.projectId,
          agentRegistrationId: otherAgentRegistrationId,
          nativeTurnId: `temporal-hidden-${index}-${otherAgentRegistrationId}`,
          taskText: marker.taskText,
        });
        expect(hidden.items.map((item) => item.revisionId)).not.toContain(marker.revisionId);
        expect(hidden.decisions.map((item) => item.revisionId)).not.toContain(marker.revisionId);
      }
    }
    for (const agentRegistrationId of corpus.fixtureAgentRegistrationIds) {
      const pair = corpus.temporalMarkers.filter(
        (marker) =>
          marker.agentRegistrationId === agentRegistrationId &&
          marker.taskText.endsWith('temporalpair'),
      );
      expect(pair).toHaveLength(2);
      expect(new Set(pair.map((marker) => marker.statement)).size).toBe(1);
      expect(new Set(pair.map((marker) => marker.projectId)).size).toBe(1);
      expect(new Set(pair.map((marker) => marker.cognitionId)).size).toBe(2);
      const pairStatement = pair[0]?.statement;
      if (pairStatement === undefined) throw new Error('temporal pair statement missing');
      expect(
        db.all<{ cognition_id: string; temporal_validity: string; effective_from_ms: number }>(
          `SELECT cognition_id, temporal_validity, effective_from_ms
           FROM cg_revisions
           WHERE statement = ? AND scope_agent_registration_id = ?
           ORDER BY effective_from_ms`,
          pairStatement,
          agentRegistrationId,
        ),
      ).toEqual([
        {
          cognition_id: pair.find((marker) => marker.caseId === 'EFFECTIVE_DURING_INSIDE')?.cognitionId,
          temporal_validity: 'EFFECTIVE_DURING',
          effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS - 1,
        },
        {
          cognition_id: pair.find((marker) => marker.caseId === 'EFFECTIVE_DURING_BEFORE')?.cognitionId,
          temporal_validity: 'EFFECTIVE_DURING',
          effective_from_ms: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1,
        },
      ]);
    }
    expect(db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM app_cognition_fts WHERE cognition_id = ?',
      corpus.withdrawnDeletedCognitionId,
    )?.n).toBe(0);
    expect(db.get<{ n: number }>(
      `SELECT COUNT(DISTINCT type) AS n
       FROM cg_revisions
       WHERE deleted_at_ms IS NULL`,
    )?.n).toBe(4);
    for (let index = 0; index < WARMUP_COUNT; index += 1) {
      const prepared = context.prepare(requestFor(index));
      expect(prepared.items).not.toHaveLength(0);
    }
    setupCompleted = true;
  }, 180_000);

  for (let batch = 0; batch < BATCH_COUNT; batch += 1) {
    it(`builds Context samples ${batch * SAMPLES_PER_BATCH + 1}-${(batch + 1) * SAMPLES_PER_BATCH} through the real owner path`, () => {
      const batchSamples: number[] = [];
      for (let offset = 0; offset < SAMPLES_PER_BATCH; offset += 1) {
        const index = batch * SAMPLES_PER_BATCH + offset + WARMUP_COUNT;
        const startedAt = performance.now();
        const prepared = context.prepare(requestFor(index));
        const elapsedMs = performance.now() - startedAt;
        batchSamples.push(elapsedMs);
        samples.push(elapsedMs);
        largestItemCount = Math.max(largestItemCount, prepared.items.length);
        largestRenderedLength = Math.max(largestRenderedLength, prepared.renderedContent.length);
        expect(prepared.items).not.toHaveLength(0);
      }

      // The ten deterministic batches together are the specified 1,000
      // samples. Bound each batch as well, so a localized regression cannot
      // hide inside an aggregate percentile.
      expect(percentile(batchSamples, 0.95)).toBeLessThanOrEqual(350);
      expect(percentile(batchSamples, 0.99)).toBeLessThanOrEqual(1_000);
    }, 30_000);
  }

  afterAll(() => {
    // Do not obscure a corpus/setup failure with an unrelated teardown TypeError.
    if (!setupCompleted || corpus === undefined) {
      db?.close();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      db = undefined;
      dir = undefined;
      return;
    }
    const metrics = {
      p50Ms: percentile(samples, 0.5),
      p95Ms: percentile(samples, 0.95),
      p99Ms: percentile(samples, 0.99),
      maxMs: Math.max(...samples),
      largestItemCount,
      largestRenderedLength,
    };
    console.info(JSON.stringify({
      f1ContextPerformance: {
        corpus: corpus.counts,
        warmups: WARMUP_COUNT,
        samples: SAMPLE_COUNT,
        metrics: Object.fromEntries(
          Object.entries(metrics).map(([key, value]) => [key, Math.round(value * 100) / 100]),
        ),
        node: process.version,
        sqlite: db?.get<{ version: string }>('SELECT sqlite_version() AS version')?.version,
        rssBytes: process.memoryUsage().rss,
        cpuMs: cpuStarted === undefined
          ? null
          : Object.fromEntries(
              Object.entries(process.cpuUsage(cpuStarted)).map(([key, value]) => [key, Math.round(value / 1_000)]),
            ),
        databasePages: db?.get<{ page_count: number }>('PRAGMA page_count')?.page_count,
        databasePageSizeBytes: db?.get<{ page_size: number }>('PRAGMA page_size')?.page_size,
        ftsRows: db?.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')?.n,
        modelBacklog: db?.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM cg_operations WHERE state <> 'completed'",
        )?.n,
        lexicalBacklog: db?.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM app_cognition_fts_work_receipts WHERE status <> 'done'",
        )?.n,
      },
    }));

    try {
      expect(samples).toHaveLength(SAMPLE_COUNT);
      expect(metrics.p95Ms).toBeLessThanOrEqual(350);
      expect(metrics.p99Ms).toBeLessThanOrEqual(1_000);
      expect(metrics.largestItemCount).toBeLessThanOrEqual(20);
      expect(metrics.largestRenderedLength).toBeLessThanOrEqual(2_200);
    } finally {
      db?.close();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      db = undefined;
      dir = undefined;
    }
  });
});
