import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { canonicalDataUseScopeJson, exactDataUseScope } from '../src/modules/data-lifecycle/data-lifecycle-contract.js';
import { freezeModelDestination } from '../src/modules/user-control/user-control-contract.js';
import { ContextWorkerPool } from '../src/modules/context/context-worker-pool.js';
import { CONTEXT_WORKER_IPC_MAX_BYTES, ipcBytes, type ContextWorkerRequest } from '../src/modules/context/worker/context-worker-protocol.js';
import { modelDestinationFingerprint } from '../src/support/model-destination-fingerprint.js';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { CognitionLexicalIndex } from '../src/support/lexical-index/cognition-lexical-index.js';
import { SqliteCognitionLexicalStore } from '../src/support/lexical-index/cognition-lexical-store.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { childProcessesByCommandFragment } from './process-memory.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
const pools: ContextWorkerPool[] = [];
const CHILD_RSS_MAX_BYTES = 256 * 1024 * 1024;

afterEach(async () => {
  if (process.platform === 'win32') {
    const results = await Promise.allSettled(pools.splice(0).map(async (pool) => pool.close()));
    const failures: unknown[] = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
    const cleanups = [
      ...databases
        .splice(0)
        .reverse()
        .map((database) => () => database.close()),
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ];
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'hybrid retrieval fixture cleanup failed');
    return;
  }
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  while (databases.length > 0) databases.pop()?.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function createCorpus(size: number): Promise<{ db: SqliteDatabase; path: string }> {
  const root = mkdtempSync(join(tmpdir(), `sapilume-p2-retrieval-${size}-`));
  roots.push(root);
  const path = join(root, 'sapilume.db');
  const db = openDatabase(path, 1_000);
  databases.push(db);
  db.enableWriteAheadLog();
  runMigrations(db, defaultMigrationsDir);
  db.exec(`
    INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
    INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
    UPDATE dl_data_use_generations SET current_generation = 1
    WHERE use_kind = 'CONTEXT_DELIVERY';
    INSERT INTO cg_triggers (
      trigger_id, kind, target_span_refs_json, context_span_refs_json,
      observed_deletion_generation, processor_version, priority, created_at_ms
    ) VALUES ('trigger-performance', 'USER_REVISION', '[]', '[]', 0, 'p2-performance', 1, 1);
    INSERT INTO cg_operations (
      operation_id, trigger_id, state, input_digest, due_at_ms,
      created_at_ms, updated_at_ms, terminal_at_ms
    ) VALUES ('operation-performance', 'trigger-performance', 'completed', 'p2-performance', 1, 1, 1, 1);
  `);
  db.run(
    `INSERT INTO dl_data_use_grants (
       permission_id, use_kind, user_id, scope_json, state, generation,
       retention_policy, created_at_ms, updated_at_ms
     ) VALUES ('context-grant', 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', 1,
               'KEEP_UNTIL_USER_DELETES', 1, 1)`,
    canonicalDataUseScopeJson(exactDataUseScope({ agent: 'agent-1' })),
  );
  db.transaction(() => {
    const batchSize = 5_000;
    for (let offset = 0; offset < size; offset += batchSize) {
      const end = Math.min(size, offset + batchSize);
      const identities = Array.from({ length: end - offset }, (_, index) => {
        const ordinal = offset + index;
        const suffix = String(ordinal).padStart(6, '0');
        return { cognitionId: `cognition-${suffix}`, revisionId: `revision-${suffix}`, ordinal };
      });
      db.runMany(
        `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
         VALUES (?, NULL, 'ACTIVE', ?)`,
        identities.map((entry) => [entry.cognitionId, entry.ordinal + 1]),
      );
      db.runMany(
        `INSERT INTO cg_revisions (
           cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
           applicability_json, allowed_influence_json, temporal_validity, uncertainty,
           assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
         ) VALUES (?, ?, 1, ?, 'WorldClaim',
                   '{"summary":"retrieval","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
                   '["RETRIEVAL"]',
                   'STANDING', 0.1, 'USER_CONFIRMED', 'operation-performance', 'ACTIVE', ?)`,
        identities.map((entry) => [
          entry.revisionId,
          entry.cognitionId,
          entry.ordinal % 97 === 0 ? `needle exact ${entry.ordinal}` : `corpus statement ${entry.ordinal}`,
          entry.ordinal + 1,
        ]),
      );
      db.runMany(
        `UPDATE cg_cognitions SET current_revision_id = ? WHERE cognition_id = ?`,
        identities.map((entry) => [entry.revisionId, entry.cognitionId]),
      );
    }
  });
  db.run(
    `INSERT INTO cg_delivery_exceptions (
       cognition_id, agent_registration_id, decision, authorized_by_user_id, created_at_ms, updated_at_ms
     ) VALUES ('cognition-000000', 'agent-1', 'DENY', 'user-1', 1, 1)`,
  );
  db.run(`UPDATE cg_owner_state SET watermark = ?, context_watermark = 1, active_head_count = ? WHERE owner_id = 1`, size, size);
  const repository = new SqliteCognitionRepository(db, new ReadModelStore(db));
  const lexicalStore = new SqliteCognitionLexicalStore(db);
  const lexicalIndex = new CognitionLexicalIndex({
    store: lexicalStore,
    projectionSource: () => repository,
    retryPolicy: { maxAttempts: 3, delayMs: () => 0 },
    claimLeaseMs: 30_000,
  });
  lexicalStore.rebuild(repository.listCurrentRevisionRefs(), 1);
  await lexicalIndex.drainRebuild(2, new AbortController().signal);
  if (!lexicalIndex.projectionStatus().isCurrent) {
    throw new Error('the production lexical projection owner did not converge');
  }
  return { db, path };
}

function installVectors(db: SqliteDatabase, size: number) {
  const destination = freezeModelDestination('https://models.example.com/v1/embeddings')!;
  const destinationFingerprint = modelDestinationFingerprint(destination);
  const capabilityFingerprint = `sha256:${'b'.repeat(64)}`;
  db.run(
    `INSERT INTO uc_cognition_model_profiles (
       profile_id, model_role, adapter_kind, endpoint_url, model_id,
       destination_json, limits_json, capability_fingerprint, state,
       generation, created_at_ms, updated_at_ms
     ) VALUES ('embedding-1', 'EMBEDDING', 'OPENAI_COMPATIBLE', ?, 'embed-1',
               ?, ?, ?, 'active', 1, 1, 1)`,
    'https://models.example.com/v1/embeddings',
    JSON.stringify(destination),
    JSON.stringify({ kind: 'EMBEDDING', dimension: 2, timeoutMs: 1_000 }),
    capabilityFingerprint,
  );
  db.run(`UPDATE dl_data_use_generations SET current_generation = 2 WHERE use_kind = 'MODEL_PROCESSING'`);
  for (const [permissionId, purpose, generation] of [
    ['index-grant', 'EMBEDDING_INDEX', 1],
    ['query-grant', 'EMBEDDING_QUERY', 2],
  ] as const) {
    db.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json, state, generation,
         retention_policy, created_at_ms, updated_at_ms
       ) VALUES (?, 'MODEL_PROCESSING', 'user-1', ?, 'granted', ?,
                 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
      permissionId,
      canonicalDataUseScopeJson(
        exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: 'embedding-1',
          profileGeneration: 1,
          modelRole: 'EMBEDDING',
          modelPurpose: purpose,
          destinationFingerprint,
        }),
      ),
      generation,
    );
  }
  db.run(
    `INSERT INTO app_cognition_vector_generations (
       generation_id, profile_id, profile_generation, destination_fingerprint,
       capability_fingerprint, model_id, dimension, normalization, permission_id,
       permission_generation, deletion_generation, cognition_watermark,
       current_head_digest, expected_item_count, status, created_at_ms, activated_at_ms
     ) VALUES ('vector-1', 'embedding-1', 1, ?, ?, 'embed-1', 2, 'L2',
               'index-grant', 1, 0, ?, ?, ?, 'ACTIVE', 1, 1)`,
    destinationFingerprint,
    capabilityFingerprint,
    size,
    'a'.repeat(64),
    size,
  );
  db.transaction(() => {
    const vector = Buffer.from(Float32Array.from([1, 0]).buffer);
    for (let offset = 0; offset < size; offset += 5_000) {
      const end = Math.min(size, offset + 5_000);
      db.runMany(
        `INSERT INTO app_cognition_vector_items (
           generation_id, ordinal, cognition_id, revision_id, status,
           vector, due_at_ms, completed_at_ms
         ) VALUES ('vector-1', ?, ?, ?, 'COMPLETED', ?, 1, 1)`,
        Array.from({ length: end - offset }, (_, index) => {
          const ordinal = offset + index;
          const suffix = String(ordinal).padStart(6, '0');
          return [ordinal, `cognition-${suffix}`, `revision-${suffix}`, vector];
        }),
      );
    }
  });
  return {
    vector: Float32Array.from([1, 0]),
    admission: {
      generationId: 'vector-1',
      profileId: 'embedding-1',
      profileGeneration: 1,
      destinationFingerprint,
      capabilityFingerprint,
      modelId: 'embed-1',
      dimension: 2,
      indexPermissionId: 'index-grant',
      indexPermissionGeneration: 1,
      deletionGeneration: 0,
      cognitionWatermark: size,
      currentHeadDigest: 'a'.repeat(64),
    },
    queryPurpose: 'EMBEDDING_QUERY' as const,
    queryPermissionId: 'query-grant',
    queryPermissionGeneration: 2,
  };
}

function installRelationFanout(db: SqliteDatabase, count: number): void {
  db.run(
    `INSERT INTO cg_admission_decisions (
       admission_decision_id, operation_id, proposal_id, decision, reason_code,
       result_cognition_id, result_revision_id, created_at_ms
     ) VALUES ('performance-relation-decision', 'operation-performance', NULL,
               'ACCEPT', 'PERFORMANCE_FIXTURE', 'cognition-000001',
               'revision-000001', 1)`,
  );
  db.runMany(
    `INSERT INTO cg_relations (
       relation_id, from_revision_id, to_revision_id, relation_type,
       admission_decision_id, created_by_operation_id, explanation,
       lifecycle_state, created_at_ms
     ) VALUES (?, ?, ?, 'SUPPORTS', 'performance-relation-decision',
               'operation-performance', NULL, 'ACTIVE', 1)`,
    Array.from({ length: count }, (_, index) => {
      const source = String(index + 1).padStart(6, '0');
      const target = String(index + 5_000).padStart(6, '0');
      return [`relation-${source}`, `revision-${source}`, `revision-${target}`];
    }),
  );
}

function childRssBytes(): number {
  return childProcessesByCommandFragment(process.pid, 'context-worker-entry.js').reduce((total, child) => total + child.rssBytes, 0);
}

async function measuredSelection<T>(operation: () => Promise<T>): Promise<{
  result: T;
  durationMs: number;
  maxEventLoopLagMs: number;
}> {
  let maximumLag = 0;
  let expected = performance.now() + 5;
  const timer = setInterval(() => {
    const now = performance.now();
    maximumLag = Math.max(maximumLag, now - expected);
    expected = now + 5;
  }, 5);
  const started = performance.now();
  try {
    const result = await operation();
    return { result, durationMs: performance.now() - started, maxEventLoopLagMs: maximumLag };
  } finally {
    clearInterval(timer);
  }
}

function poolFor(path: string): ContextWorkerPool {
  const pool = new ContextWorkerPool({
    databasePath: path,
    workerEntryPath: fileURLToPath(new URL('../dist/modules/context/worker/context-worker-entry.js', import.meta.url)),
  });
  pools.push(pool);
  return pool;
}

it('scores a 10k exact eligible vector relation inside IPC, RSS and event-loop bounds', async () => {
  const { db, path } = await createCorpus(10_000);
  const vectorQuery = installVectors(db, 10_000);
  installRelationFanout(db, 320);
  const pool = poolFor(path);
  const measured = await measuredSelection(() =>
    pool.select({
      consumer: 'CONTEXT',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      terms: ['needle'],
      evaluatedAtMs: Date.now(),
      limit: 80,
      deadlineMs: performance.now() + 5_000,
      vectorState: 'USED',
      vectorQuery,
    }),
  );
  expect(measured.result.retrievalTrace).toMatchObject({
    eligibleCount: 9_999,
    vectorState: 'USED',
    vectorCandidateCount: 320,
    relationState: 'USED',
  });
  expect(measured.result.retrievalTrace.relationCandidateCount).toBeGreaterThanOrEqual(300);
  expect(measured.result.candidateRefs.some((candidate) => candidate.cognitionId === 'cognition-000000')).toBe(false);
  expect(measured.durationMs).toBeLessThan(1_500);
  expect(measured.maxEventLoopLagMs).toBeLessThan(100);
  expect(childRssBytes()).toBeGreaterThan(0);
  expect(childRssBytes()).toBeLessThanOrEqual(CHILD_RSS_MAX_BYTES);
  const wire: ContextWorkerRequest = {
    kind: 'SELECT',
    consumer: 'CONTEXT',
    requestId: 'byte-proof',
    generation: 1,
    userId: 'user-1',
    agentRegistrationId: 'agent-1',
    contextPermissionGeneration: 1,
    terms: ['needle'],
    evaluatedAtMs: 1,
    limit: 80,
    vectorState: 'USED',
    vectorQuery: {
      vectorBase64: Buffer.from(vectorQuery.vector.buffer).toString('base64'),
      ...vectorQuery.admission,
      queryPermissionId: vectorQuery.queryPermissionId,
      queryPermissionGeneration: vectorQuery.queryPermissionGeneration,
    },
  };
  expect(ipcBytes(wire)).toBeLessThanOrEqual(CONTEXT_WORKER_IPC_MAX_BYTES);
  expect(Buffer.byteLength(JSON.stringify(measured.result), 'utf8')).toBeLessThan(64 * 1024);
}, 30_000);

it('keeps 100k filter-first lexical selection off the main event loop', async () => {
  const beforeRss = process.memoryUsage().rss;
  const { path } = await createCorpus(100_000);
  const pool = poolFor(path);
  const measured = await measuredSelection(() =>
    pool.select({
      consumer: 'CONTEXT',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      terms: ['needle'],
      evaluatedAtMs: Date.now(),
      limit: 80,
      deadlineMs: performance.now() + 5_000,
      vectorState: 'DISABLED_PERMISSION',
      vectorQuery: null,
    }),
  );
  expect(measured.result.retrievalTrace).toMatchObject({
    eligibleCount: 99_999,
    vectorState: 'DISABLED_PERMISSION',
    vectorCandidateCount: 0,
  });
  expect(measured.durationMs).toBeLessThan(1_500);
  expect(measured.maxEventLoopLagMs).toBeLessThan(100);
  expect(childRssBytes()).toBeGreaterThan(0);
  expect(childRssBytes()).toBeLessThanOrEqual(CHILD_RSS_MAX_BYTES);
  expect(process.memoryUsage().rss - beforeRss).toBeLessThan(512 * 1024 * 1024);

  const rechecks = await measuredSelection(async () => {
    const first = await pool.recheck({
      consumer: 'CONTEXT',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      selection: measured.result,
      recheckedAtMs: Date.now(),
      deadlineMs: performance.now() + 1_500,
    });
    const second = await pool.recheck({
      consumer: 'CONTEXT',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      selection: measured.result,
      recheckedAtMs: Date.now(),
      deadlineMs: performance.now() + 1_500,
    });
    return [first, second];
  });
  expect(rechecks.result).toEqual([true, true]);
  expect(rechecks.durationMs).toBeLessThan(500);
  expect(rechecks.maxEventLoopLagMs).toBeLessThan(100);
}, 30_000);
