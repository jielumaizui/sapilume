import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, expect, it } from 'vitest';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../src/adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { SUPPORTED_AGENT_CATALOG } from '../src/modules/user-control/agent-catalog.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { productionResourceCleanupPolicy } from '../src/support/resource-cleanup.js';

const RANGE_COUNT = 20_000;
const PAGE_SIZE = 500;
const AGENT_TYPES = SUPPORTED_AGENT_CATALOG.list().map(({ agentType }) => agentType);
const WARMUPS = 3;
const SAMPLES = 30;
const P95_BUDGET_MS = 100;
const PER_OPERATION_HEAP_DELTA_BUDGET_BYTES = 24 * 1024 * 1024;

const directory = mkdtempSync(join(tmpdir(), 'sapilume-agent-history-performance-'));
const database = (() => {
  try {
    return openDatabase(join(directory, 'sapilume.db'), 5_000);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
    return productionResourceCleanupPolicy.rethrow(error, 'history performance fixture initialization failed', [
      () => rmSync(directory, { recursive: true, force: true }),
    ]);
  }
})();

afterAll(() => {
  productionResourceCleanupPolicy.run('history performance fixture cleanup failed', [
    () => database.close(),
    () => rmSync(directory, { recursive: true, force: true }),
  ]);
});

function percentile(samples: readonly number[], value: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * value) - 1)]!;
}

it('looks up every current Agent’s 500-range discovery pages without scanning any 20k-range history', () => {
  const expectedAgents = ['claude-code', 'codex', 'openclaw', 'hermes', 'opencode', 'cline'];
  if (process.platform === 'darwin' || process.platform === 'win32') expectedAgents.push('workbuddy');
  expect([...AGENT_TYPES].sort()).toEqual(expectedAgents.sort());
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.transaction(() => {
    for (const [agentIndex, agentType] of AGENT_TYPES.entries()) {
      const agentRegistrationId = `agent-${agentIndex}`;
      const historyStreamId = `stream-${agentIndex}`;
      database.run(`INSERT INTO uc_agent_registrations VALUES (?, ?, 'primary', 1, 1)`, agentRegistrationId, agentType);
      database.run(
        `INSERT INTO se_conversation_history_streams (
           history_stream_id, user_id, agent_registration_id, connector_installation_id,
           surface_id, native_session_id, reader_id, reader_version, cursor_json, state,
           discovery_generation, created_at_ms, updated_at_ms
         ) VALUES (?, 'user-1', ?, ?, 'tui', ?, 'reader-1', 1, NULL, 'COMPLETED', 1, 1, 1)`,
        historyStreamId,
        agentRegistrationId,
        `installation-${agentIndex}`,
        `session-${agentIndex}`,
      );
      database.run(
        `WITH RECURSIVE range_indices(range_index) AS (
           VALUES(0)
           UNION ALL
           SELECT range_index + 1 FROM range_indices WHERE range_index + 1 < ?
         )
         INSERT INTO se_conversation_history_ranges (
           history_range_id, history_stream_id, native_range_key, range_seq,
           fidelity, missing_reason, compression_source, estimated_loss_note,
           planned_event_count, imported_event_count, import_state, import_operation_id,
           created_at_ms, updated_at_ms, last_observed_generation,
           content_sha256, content_byte_length
         )
         SELECT
           printf('range-%d-%d', ?, range_index), ?, printf('turn:%d', range_index), range_index,
           'ORIGINAL_COMPLETE', NULL, NULL, NULL, 1, 0, 'PENDING', NULL, 1, 1, 1,
           printf('%064x', range_index), 1
         FROM range_indices`,
        RANGE_COUNT,
        agentIndex,
        historyStreamId,
      );
    }
  });
  const repository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
  const nativeRangeKeys = Array.from({ length: PAGE_SIZE }, (_, index) => `turn:${RANGE_COUNT - PAGE_SIZE + index}`);
  const nativeKeyPlaceholders = nativeRangeKeys.map(() => '?').join(', ');
  const nativeKeyPlan = database
    .all<{ detail: string }>(
      `EXPLAIN QUERY PLAN
     SELECT history_range_id FROM se_conversation_history_ranges
     WHERE history_stream_id = ? AND native_range_key IN (${nativeKeyPlaceholders})`,
      'stream-0',
      ...nativeRangeKeys,
    )
    .map(({ detail }) => detail)
    .join('\n');
  const nextSequencePlan = database
    .all<{ detail: string }>(
      `EXPLAIN QUERY PLAN
     SELECT COALESCE(MAX(range_seq) + 1, 0) AS next_sequence
     FROM se_conversation_history_ranges WHERE history_stream_id = ?`,
      'stream-0',
    )
    .map(({ detail }) => detail)
    .join('\n');
  expect(nativeKeyPlan).toContain('sqlite_autoindex_se_conversation_history_ranges_2');
  expect(nextSequencePlan).toContain('sqlite_autoindex_se_conversation_history_ranges_3');
  const execute = () =>
    AGENT_TYPES.map((_agentType, agentIndex) => {
      const historyStreamId = `stream-${agentIndex}`;
      return {
        ranges: repository.findHistoryRangesByNativeKeys({ historyStreamId, nativeRangeKeys }),
        nextSequence: repository.nextHistoryRangeSequence(historyStreamId),
      };
    });

  for (let warmup = 0; warmup < WARMUPS; warmup += 1) execute();
  const samples: number[] = [];
  let maximumHeapDeltaBytes = 0;
  let maximumRssDeltaBytes = 0;
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const memoryBefore = process.memoryUsage();
    const started = performance.now();
    const result = execute();
    samples.push(performance.now() - started);
    const memoryAfter = process.memoryUsage();
    maximumHeapDeltaBytes = Math.max(maximumHeapDeltaBytes, memoryAfter.heapUsed - memoryBefore.heapUsed);
    maximumRssDeltaBytes = Math.max(maximumRssDeltaBytes, memoryAfter.rss - memoryBefore.rss);
    expect(result).toHaveLength(AGENT_TYPES.length);
    for (const agentResult of result) {
      expect(agentResult.ranges).toHaveLength(PAGE_SIZE);
      expect(agentResult.nextSequence).toBe(RANGE_COUNT);
    }
  }

  expect(percentile(samples, 0.95)).toBeLessThan(P95_BUDGET_MS);
  expect(maximumHeapDeltaBytes, `maximum per-operation heap delta=${maximumHeapDeltaBytes}, RSS delta=${maximumRssDeltaBytes}`).toBeLessThan(
    PER_OPERATION_HEAP_DELTA_BUDGET_BYTES,
  );
});
