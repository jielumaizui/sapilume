import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';

describe('migration 0017 hybrid retrieval trace', () => {
  let database: SqliteDatabase | null = null;
  let root: string | null = null;

  afterEach(() => {
    productionResourceCleanupPolicy.run('hybrid migration fixture cleanup failed', [
      () => database?.close(),
      () => {
        if (root !== null) rmSync(root, { recursive: true, force: true });
      },
    ]);
  });

  it('marks existing frozen packs honestly and requires one content-free trace per new pack', () => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-0017-'));
    const migrations = join(root, 'migrations');
    mkdirSync(migrations);
    for (let version = 1; version <= 16; version += 1) {
      const prefix = String(version).padStart(4, '0');
      const name = [
        'global_baseline',
        'source_contract',
        'cognition_context_contract',
        'projection_hive_cache_contract',
        'web_discovery_contract',
        'garden_summary_contract',
        'cognition_batch_head_contract',
        'data_use_scope_v2_contract',
        'source_representation_contract',
        'native_locator_contract',
        'directory_binding_contract',
        'conversation_history_contract',
        'human_readable_export_contract',
        'role_aware_model_profile_contract',
        'remote_model_data_use_contract',
        'embedding_vector_generation',
      ][version - 1]!;
      copyFileSync(join(defaultMigrationsDir, `${prefix}_${name}.sql`), join(migrations, `${prefix}_${name}.sql`));
    }
    database = openDatabase(join(root, 'sapilume.db'), 1_000);
    expect(runMigrations(database, migrations)).toHaveLength(16);
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
      INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
      INSERT INTO ct_context_packs (
        pack_id, pack_identity, request_identity, run_id, agent_registration_id,
        connector_installation_id, agent_session_generation, native_session_id,
        native_turn_id, context_permission_generation, deletion_generation_observed,
        cognition_watermark, renderer_version, rendered_content, truncated,
        evaluated_at_ms, created_at_ms
      ) VALUES (
        'pack-legacy', 'identity-legacy', 'request-legacy', 'run-legacy', 'agent-1',
        'installation-1', 1, 'session-1', 'turn-1', 0, 0, 7, 'v1', '', 0, 10, 10
      );
    `);
    copyFileSync(join(defaultMigrationsDir, '0017_hybrid_retrieval_trace.sql'), join(migrations, '0017_hybrid_retrieval_trace.sql'));
    expect(runMigrations(database, migrations)).toEqual([17]);
    expect(
      database.get(
        `SELECT evaluated_at_ms, cognition_watermark, vector_state
       FROM ct_context_retrieval_traces WHERE pack_id = 'pack-legacy'`,
      ),
    ).toEqual({
      evaluated_at_ms: 10,
      cognition_watermark: 7,
      vector_state: 'UNAVAILABLE_HISTORICAL',
    });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    database.run(`DELETE FROM ct_context_packs WHERE pack_id = 'pack-legacy'`);
    expect(database.get(`SELECT count(*) AS count FROM ct_context_retrieval_traces`)).toEqual({ count: 0 });
  });
});
