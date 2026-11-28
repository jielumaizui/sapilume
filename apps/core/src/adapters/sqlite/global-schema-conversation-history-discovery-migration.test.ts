import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('migration 0027 conversation history discovery', () => {
  it('adds independent history-read authorization and restartable discovery generations', () => {
    const v26Directory = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0026')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v26Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v26Directory)).toHaveLength(26);
    const captureScope = JSON.stringify({
      agent: { mode: 'ANY' },
      source: { mode: 'ANY' },
      operation: { mode: 'ANY' },
      processingLocation: { mode: 'ANY' },
      provider: { mode: 'ANY' },
      profileGeneration: { mode: 'ANY' },
      binding: { mode: 'ANY' },
      modelRole: { mode: 'ANY' },
      modelPurpose: { mode: 'ANY' },
      destinationFingerprint: { mode: 'ANY' },
    });
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
      INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
      UPDATE dl_data_use_generations
      SET current_generation = 1, updated_at_ms = 1
      WHERE use_kind = 'NEW_CONVERSATION_CAPTURE';
      INSERT INTO dl_data_use_grants (
        permission_id, use_kind, user_id, scope_json, state, generation,
        retention_policy, created_at_ms, updated_at_ms
      ) VALUES (
        'capture-grant', 'NEW_CONVERSATION_CAPTURE', 'user-1',
        '${captureScope}',
        'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1
      );
      INSERT INTO se_conversation_history_streams VALUES (
        'stream-1', 'user-1', 'agent-1', 'installation-1', 'native-tui',
        'session-1', 'reader-1', 1, NULL, 'COMPLETED', 1, 1
      );
      INSERT INTO se_conversation_history_ranges VALUES (
        'range-1', 'stream-1', 'turn:1', 0, 'ORIGINAL_COMPLETE',
        NULL, NULL, NULL, 2, 0, 'PENDING', NULL, 1, 1
      );
    `);

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64,
      65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(
      database.get(
        `SELECT current_generation FROM dl_data_use_generations
       WHERE use_kind = 'CONVERSATION_HISTORY_READ'`,
      ),
    ).toEqual({ current_generation: 0 });
    expect(database.get(`SELECT permission_id FROM dl_data_use_grants WHERE permission_id = 'capture-grant'`)).toEqual({
      permission_id: 'capture-grant',
    });
    expect(
      database.get(
        `SELECT surface_id, state, cursor_json, discovery_generation
       FROM se_conversation_history_streams
       WHERE history_stream_id = 'stream-1'`,
      ),
    ).toEqual({
      surface_id: 'tui',
      state: 'ACTIVE',
      cursor_json: null,
      discovery_generation: 2,
    });
    expect(
      database.get(
        `SELECT last_observed_generation, content_sha256, content_byte_length
       FROM se_conversation_history_ranges
       WHERE history_range_id = 'range-1'`,
      ),
    ).toEqual({ last_observed_generation: 1, content_sha256: null, content_byte_length: 0 });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
