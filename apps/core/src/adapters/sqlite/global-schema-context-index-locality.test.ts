import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteContextRepository } from './context-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('upgrades populated v62 decisions atomically without changing identities, lookup results or within-pack order', () => {
  const old = harness.temporaryDirectory();
  const broken = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql'))) {
    if (name.slice(0, 4) <= '0062') copyFileSync(join(defaultMigrationsDir, name), join(old, name));
    copyFileSync(join(defaultMigrationsDir, name), join(broken, name));
  }
  const migrationName = '0063_context_decision_index_locality.sql';
  writeFileSync(join(broken, migrationName), readFileSync(join(broken, migrationName), 'utf8') + '\nSELECT * FROM nonexistent_migration_probe;\n');
  const path = join(harness.temporaryDirectory(), 'sapilume.db');
  const db = harness.databaseAt(path);
  expect(runMigrations(db, old)).toHaveLength(62);
  db.exec("INSERT INTO uc_users VALUES ('user-1','en','done',1,1); INSERT INTO uc_agent_registrations VALUES ('agent-1','codex','primary',1,1)");
  const now = Date.now();
  db.transaction(() => {
    for (let pack = 0; pack < 4; pack++) {
      db.run(
        `INSERT INTO ct_context_packs (
        pack_id,pack_identity,request_identity,run_id,exposure_id,agent_registration_id,
        connector_installation_id,agent_session_generation,native_session_id,native_turn_id,
        context_permission_generation,deletion_generation_observed,cognition_watermark,
        renderer_version,rendered_content,truncated,evaluated_at_ms,created_at_ms,expires_at_ms,
        evidence_answer_state,evidence_answer_reason_code
      ) VALUES (?, ?, ?, ?, ?, 'agent-1', 'installation', 1, 'session', ?, 0, 0, 0, 'v1', '', 0, ?, ?, ?, 'EVIDENCE_LIST_ONLY', 'SYNTHESIS_NOT_REQUESTED')`,
        `pack-${pack}`,
        `identity-${pack}`,
        `request-${pack}`,
        `run-${pack}`,
        `exposure-${pack}`,
        `turn-${pack}`,
        now,
        now + pack,
        now + 60000,
      );
      for (let decision = 0; decision < 40; decision++)
        db.run(
          `INSERT INTO ct_context_decisions VALUES (?, ?, ?, ?, 'EXCLUDED', '["OUTPUT_BUDGET"]', ?)`,
          randomUUID(),
          `pack-${pack}`,
          decision === 0 ? null : `cognition-${decision}`,
          decision === 0 ? null : `revision-${decision}`,
          now,
        );
    }
  });
  const rows = () => db.all('SELECT * FROM ct_context_decisions ORDER BY pack_id,created_at_ms,decision_id');
  const before = rows();
  const repository = new SqliteContextRepository(db);
  expect(repository.findLatestPackForCognition('cognition-1')).toBe('pack-3');
  expect(() => runMigrations(db, broken)).toThrow();
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 62 });
  expect(db.get("SELECT name FROM sqlite_schema WHERE name='ct_context_decisions_cognition'")).toBeDefined();
  expect(db.get("SELECT name FROM sqlite_schema WHERE name='ct_context_decisions_pack_cognition'")).toBeUndefined();
  expect(rows()).toEqual(before);
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
  expect(rows()).toEqual(before);
  expect(repository.findLatestPackForCognition('cognition-1')).toBe('pack-3');
  expect(db.get("SELECT name FROM sqlite_schema WHERE name='ct_context_decisions_cognition'")).toBeUndefined();
  expect(
    db
      .all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT decision_id FROM ct_context_decisions WHERE pack_id=? AND cognition_id=?', 'pack-3', 'cognition-1')
      .some((row) => row.detail.includes('ct_context_decisions_pack_cognition')),
  ).toBe(true);
  const withdrawalPlan = db.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN
    SELECT DISTINCT dependency.evaluation_id FROM ev_dependencies AS dependency
    JOIN ct_context_decisions AS decision ON decision.pack_id = dependency.ref_id
    WHERE dependency.owner = 'CT' AND dependency.ref_kind = 'PACK' AND decision.cognition_id = ?`,
    'cognition-1',
  );
  expect(withdrawalPlan.some((row) => row.detail.includes('SEARCH decision USING COVERING INDEX ct_context_decisions_pack_cognition'))).toBe(true);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  db.close();
  const reopened = harness.databaseAt(path);
  expect(runMigrations(reopened, defaultMigrationsDir)).toEqual([]);
  expect(reopened.all('SELECT * FROM ct_context_decisions ORDER BY pack_id,created_at_ms,decision_id')).toEqual(before);
  reopened.run("DELETE FROM ct_context_packs WHERE pack_id='pack-3'");
  expect(reopened.get<{ n: number }>("SELECT count(*) AS n FROM ct_context_decisions WHERE pack_id='pack-3'")!.n).toBe(0);
  expect(new SqliteContextRepository(reopened).findLatestPackForCognition('cognition-1')).toBe('pack-2');
});
