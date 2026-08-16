import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../src/adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';

const RANGE_COUNT = 20_000;
const PAGE_SIZE = 500;
const WARMUPS = 3;
const SAMPLES = 30;
const P95_BUDGET_MS = 30;
const RSS_BUDGET_BYTES = 64 * 1024 * 1024;

const directory = mkdtempSync(join(tmpdir(), 'sapilume-agent-history-performance-'));
const database = openDatabase(join(directory, 'sapilume.db'), 5_000);

afterAll(() => {
  database.close();
  rmSync(directory, { recursive: true, force: true });
});

function percentile(samples: readonly number[], value: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * value) - 1)]!;
}

it('looks up one 500-range discovery page without scanning a 20k-range history', () => {
  runMigrations(database, defaultMigrationsDir);
  database.exec(`
    INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
    INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
    INSERT INTO se_conversation_history_streams (
      history_stream_id, user_id, agent_registration_id, connector_installation_id,
      surface_id, native_session_id, reader_id, reader_version, cursor_json, state,
      discovery_generation, created_at_ms, updated_at_ms
    ) VALUES (
      'stream-1', 'user-1', 'agent-1', 'installation-1', 'tui', 'session-1',
      'reader-1', 1, NULL, 'COMPLETED', 1, 1, 1
    );
  `);
  database.transaction(() => {
    for (let index = 0; index < RANGE_COUNT; index += 1) {
      database.run(
        `INSERT INTO se_conversation_history_ranges (
           history_range_id, history_stream_id, native_range_key, range_seq,
           fidelity, missing_reason, compression_source, estimated_loss_note,
           planned_event_count, imported_event_count, import_state, import_operation_id,
           created_at_ms, updated_at_ms, last_observed_generation,
           content_sha256, content_byte_length
         ) VALUES (?, 'stream-1', ?, ?, 'ORIGINAL_COMPLETE', NULL, NULL, NULL,
                   1, 0, 'PENDING', NULL, 1, 1, 1, ?, 1)`,
        `range-${index}`,
        `turn:${index}`,
        index,
        index.toString(16).padStart(64, '0'),
      );
    }
  });
  const repository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
  const nativeRangeKeys = Array.from(
    { length: PAGE_SIZE },
    (_, index) => `turn:${RANGE_COUNT - PAGE_SIZE + index}`,
  );
  const execute = () => ({
    ranges: repository.findHistoryRangesByNativeKeys({
      historyStreamId: 'stream-1',
      nativeRangeKeys,
    }),
    nextSequence: repository.nextHistoryRangeSequence('stream-1'),
  });

  for (let warmup = 0; warmup < WARMUPS; warmup += 1) execute();
  const rssBefore = process.memoryUsage().rss;
  const samples: number[] = [];
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const started = performance.now();
    const result = execute();
    samples.push(performance.now() - started);
    expect(result.ranges).toHaveLength(PAGE_SIZE);
    expect(result.nextSequence).toBe(RANGE_COUNT);
  }

  expect(percentile(samples, 0.95)).toBeLessThan(P95_BUDGET_MS);
  expect(process.memoryUsage().rss - rssBefore).toBeLessThan(RSS_BUDGET_BYTES);
});
