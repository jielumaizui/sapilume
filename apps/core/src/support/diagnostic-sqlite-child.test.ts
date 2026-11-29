import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { openDiagnosticReadonlyDatabase } from '../adapters/sqlite/diagnostic-readonly-database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { rootIdentityV1 } from '../composition/fs-target-discipline.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { executeDiagnosticSqliteCheck } from './diagnostic-sqlite-child.js';
import { type DiagnosticSqliteCheckRequest, DiagnosticSqliteCheckRequestSchema, DiagnosticSqliteCheckResponseSchema } from './diagnostic-sqlite-contract.js';
import { runAllCleanups } from './resource-cleanup.js';

const directories: string[] = [];
const databases: Array<ReturnType<typeof openDatabase>> = [];
afterEach(() => {
  if (process.platform === 'win32') {
    runAllCleanups('diagnostic SQLite fixture cleanup failed', [
      ...databases
        .splice(0)
        .reverse()
        .map((database) => () => {
          if (database.isOpen) database.close();
        }),
      ...directories
        .splice(0)
        .reverse()
        .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
    ]);
    return;
  }
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function harness(): { request: DiagnosticSqliteCheckRequest } {
  const createdRoot = mkdtempSync(join(tmpdir(), 'sapilume-diagnostic-child-'));
  directories.push(createdRoot);
  const dataRoot = realpathSync.native(createdRoot);
  const db = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
  if (process.platform === 'win32') databases.push(db);
  runMigrations(db, defaultMigrationsDir);
  const installationId = randomUUID();
  const dataGenerationId = randomUUID();
  const activePairBindingId = randomBytes(32).toString('hex');
  const installations = new SqliteInstallationRepository(db);
  installations.create(43123, installationId, 1);
  installations.bindActivePair({ installationId, controlCenterPort: 43123, dataGenerationId, activePairBindingId });
  db.close();
  return {
    request: {
      schema: 'DIAGNOSTIC_SQLITE_CHECK_REQUEST_V1',
      challenge: randomBytes(32).toString('base64url'),
      checkId: 'QUICK_CHECK',
      dataRoot,
      dataRootIdentity: rootIdentityV1(dataRoot, (detail) => new Error(detail)),
      databaseRelative: 'sapilume.db',
      activePairBindingId,
      storeRevision: 1,
      activePairRevision: 1,
      ownerWatermark: 0,
      maxRows: 100,
    },
  };
}

describe('read-only diagnostic SQLite child', () => {
  it('runs only the fixed check enum against the exact root/binding/watermark', () => {
    const { request } = harness();
    expect(executeDiagnosticSqliteCheck(request)).toMatchObject({
      schema: 'DIAGNOSTIC_SQLITE_CHECK_RESPONSE_V1',
      checkId: 'QUICK_CHECK',
      status: 'PASS',
      reasonCode: 'OK',
      facts: { resultRows: 1, issueCount: 0 },
    });
    expect(executeDiagnosticSqliteCheck({ ...request, checkId: 'OWNER_INVARIANTS' })).toMatchObject({
      status: 'PASS',
      reasonCode: 'OK',
      facts: {
        projectionRowCount: 4,
        missingProjectionKindCount: 0,
        readModelLagCount: 0,
        portableArchiveInconsistentCount: 0,
        portablePinInconsistentCount: 0,
        portableRestoreInconsistentCount: 0,
      },
    });
    expect(() => executeDiagnosticSqliteCheck({ ...request, activePairBindingId: 'foreign' })).toThrow('DIAGNOSTIC_ACTIVE_PAIR_BINDING_MISMATCH');
    expect(() => executeDiagnosticSqliteCheck({ ...request, ownerWatermark: 1 })).toThrow('DIAGNOSTIC_OWNER_WATERMARK_DRIFT');
  });

  it('materializes at most maximumRows plus one foreign-key violation sentinel', () => {
    const { request } = harness();
    const databasePath = join(request.dataRoot, request.databaseRelative);
    const db = openDatabase(databasePath, 1_000);
    if (process.platform === 'win32') databases.push(db);
    db.exec(`
      CREATE TABLE diagnostic_fk_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE diagnostic_fk_child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES diagnostic_fk_parent(id)
      );
    `);
    db.setForeignKeyEnforcement(false);
    db.transaction(() => {
      db.runMany(
        'INSERT INTO diagnostic_fk_child (id, parent_id) VALUES (?, ?)',
        Array.from({ length: 10_257 }, (_, index) => [index + 1, index + 1]),
      );
    });
    db.setForeignKeyEnforcement(true);
    db.close();

    const diagnostic = openDiagnosticReadonlyDatabase(databasePath, 1_000);
    try {
      expect(diagnostic.foreignKeyViolationRows(10_000)).toHaveLength(10_001);
    } finally {
      diagnostic.close();
    }
    expect(() => executeDiagnosticSqliteCheck({ ...request, checkId: 'FOREIGN_KEY_CHECK', maxRows: 10_000 })).toThrow('DIAGNOSTIC_ROW_LIMIT_EXCEEDED');
  });

  it('rejects SQL text, alternate database paths and unknown checks at the exact protocol boundary', () => {
    const { request } = harness();
    copyFileSync(join(request.dataRoot, 'sapilume.db'), join(request.dataRoot, 'alternate.db'));
    expect(() => executeDiagnosticSqliteCheck({ ...request, sql: 'SELECT 1' })).toThrow();
    expect(() => executeDiagnosticSqliteCheck({ ...request, databaseRelative: 'alternate.db' })).toThrow();
    expect(() => DiagnosticSqliteCheckRequestSchema.parse({ ...request, checkId: 'ARBITRARY' })).toThrow();
    expect(() => executeDiagnosticSqliteCheck({ ...request, checkId: 'ARBITRARY' })).toThrow();
  });

  it('binds facts to the exact check and fails a missing canonical projection row', () => {
    const { request } = harness();
    expect(() =>
      DiagnosticSqliteCheckResponseSchema.parse({
        schema: 'DIAGNOSTIC_SQLITE_CHECK_RESPONSE_V1',
        challenge: request.challenge,
        checkId: 'QUICK_CHECK',
        status: 'PASS',
        reasonCode: 'OK',
        observedWatermark: 0,
        durationMs: 1,
        facts: {
          installationRows: 1,
          bindingMismatchCount: 0,
          watermarkRegressionCount: 0,
          projectionRowCount: 4,
          missingProjectionKindCount: 0,
          readModelLagCount: 0,
          failedProjectionCount: 0,
          portableArchiveInconsistentCount: 0,
          portablePinInconsistentCount: 0,
          portableRestoreInconsistentCount: 0,
        },
      }),
    ).toThrow();
    const db = openDatabase(join(request.dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(db);
    db.run("DELETE FROM app_projection_watermarks WHERE projection_kind = 'GARDEN'");
    db.close();
    expect(executeDiagnosticSqliteCheck({ ...request, checkId: 'OWNER_INVARIANTS' })).toMatchObject({
      status: 'FAIL',
      reasonCode: 'OWNER_INVARIANT_FAILED',
      facts: { projectionRowCount: 3, missingProjectionKindCount: 1 },
    });
  });

  it('reports rebuildable read-model lag without treating the projection as authority corruption', () => {
    const { request } = harness();
    const db = openDatabase(join(request.dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(db);
    db.run(
      "UPDATE app_projection_watermarks SET latest_written_owner_watermark = 1, backlog_count = 1, readiness = 'UPDATING' WHERE projection_kind = 'SOURCES'",
    );
    db.close();
    expect(executeDiagnosticSqliteCheck({ ...request, checkId: 'OWNER_INVARIANTS', ownerWatermark: 1 })).toMatchObject({
      status: 'WARN',
      reasonCode: 'READ_MODEL_LAGGING',
      facts: { readModelLagCount: 1 },
    });
  });

  it('fails completed portable archives without publication facts', () => {
    const { request } = harness();
    const db = openDatabase(join(request.dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(db);
    db.exec(`
      INSERT INTO uc_users VALUES ('diagnostic-user', 'en', 'done', 1, 1);
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, format_version, completed_items, total_items,
        completed_bytes, total_bytes, cleanup_state, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('diagnostic-archive', 'diagnostic-user', 'COMPLETED', 1, 0, 0, 0, 0, 'RELEASED', 1, 2, 1);
    `);
    db.close();
    expect(executeDiagnosticSqliteCheck({ ...request, checkId: 'OWNER_INVARIANTS' })).toMatchObject({
      status: 'FAIL',
      reasonCode: 'OWNER_INVARIANT_FAILED',
      facts: { portableArchiveInconsistentCount: 1, portablePinInconsistentCount: 0 },
    });
  });

  it('fails pins that outlive their operation-owned readable cut', () => {
    const { request } = harness();
    const db = openDatabase(join(request.dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(db);
    db.exec(`
      INSERT INTO uc_users VALUES ('diagnostic-user', 'en', 'done', 1, 1);
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, format_version, completed_items, total_items,
        completed_bytes, total_bytes, cleanup_state, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('diagnostic-archive', 'diagnostic-user', 'REQUESTED', 1, 0, 0, 0, 0, 'PENDING', 1, 2, 1);
      INSERT INTO dl_portable_content_pins (
        operation_id, content_id, content_sha256, expected_bytes, pin_generation
      ) VALUES ('diagnostic-archive', 'content-1', '${'a'.repeat(64)}', 1, 1);
    `);
    db.close();
    expect(executeDiagnosticSqliteCheck({ ...request, checkId: 'OWNER_INVARIANTS' })).toMatchObject({
      status: 'FAIL',
      reasonCode: 'OWNER_INVARIANT_FAILED',
      facts: { portablePinInconsistentCount: 1 },
    });
  });
});
