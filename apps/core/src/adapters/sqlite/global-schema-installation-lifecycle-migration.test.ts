import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('installation lifecycle SQLite projection', () => {
  it('adds only the exact data-generation and active-pair binding columns', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, defaultMigrationsDir)).toHaveLength(53);

    expect(
      database.all<{ name: string; type: string; notnull: number; pk: number }>(
        `SELECT name, type, "notnull", pk FROM pragma_table_info('app_installations') ORDER BY cid`,
      ),
    ).toEqual([
      { name: 'installation_id', type: 'TEXT', notnull: 0, pk: 1 },
      { name: 'control_center_port', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'created_at_ms', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'data_generation_id', type: 'TEXT', notnull: 0, pk: 0 },
      { name: 'active_pair_binding_id', type: 'TEXT', notnull: 0, pk: 0 },
    ]);
    database.run(`INSERT INTO app_installations VALUES ('legacy', 43119, 1, NULL, NULL)`);
    database.run(`INSERT INTO app_installations VALUES ('bound', 43120, 1, 'data-generation', 'binding')`);
    expect(() => database.run(`INSERT INTO app_installations VALUES ('partial-a', 43121, 1, 'data-generation', NULL)`)).toThrow();
    expect(() => database.run(`INSERT INTO app_installations VALUES ('partial-b', 43122, 1, NULL, 'binding')`)).toThrow();
    database.run(`INSERT INTO uc_credential_cleanup_operations (
      cleanup_id, service, account, owner_kind, owner_id, status, due_at_ms, created_at_ms
    ) VALUES ('binding-cleanup', 'binding-service', 'binding-account', 'AGENT_BINDING', 'binding', 'PENDING', 1, 1)`);
    expect(database.get(`SELECT owner_kind FROM uc_credential_cleanup_operations WHERE cleanup_id = 'binding-cleanup'`)).toEqual({
      owner_kind: 'AGENT_BINDING',
    });
  });

  it('preserves a pre-adoption installation row as an explicitly unbound projection', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO app_installations VALUES ('legacy', 43119, 7, NULL, NULL)`);

    expect(database.get(`SELECT * FROM app_installations WHERE installation_id = 'legacy'`)).toEqual({
      installation_id: 'legacy',
      control_center_port: 43119,
      created_at_ms: 7,
      data_generation_id: null,
      active_pair_binding_id: null,
    });
  });
});
