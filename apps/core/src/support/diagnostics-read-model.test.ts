import { productionResourceCleanupPolicy } from './resource-cleanup.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase, type SqliteValue } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { ReadModelStore } from './read-models/read-model-store.js';
import { boundedChildProcessUnconfirmedPids } from '../composition/bounded-child-process.js';
import { rootIdentityV1 } from '../composition/fs-target-discipline.js';
import { defaultMigrationsDir, repoRootDir } from '../composition/paths.js';
import { SupportBundleService } from '../composition/support-bundle.js';
import { ActivityLog } from './activity-log.js';
import {
  CoreVersionUnavailable,
  DIAGNOSTIC_FULL_RUN_MAXIMUM_CALLERS,
  DIAGNOSTIC_OPERATION_COUNTS_SQL,
  DiagnosticsFullRunBusy,
  DiagnosticsFullRunCancelled,
  DiagnosticsReadModel,
  readInstalledCoreVersion,
} from './diagnostics-read-model.js';

const tempDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  productionResourceCleanupPolicy.run('diagnostics-read-model.test.ts fixture cleanup failed', [
    ...databases.splice(0).map((database) => () => {
      if (database.isOpen) database.close();
    }),
    ...tempDirs.map(() => () => rmSync(tempDirs.pop()!, { recursive: true, force: true })),
  ]);
});

function packageFile(contents: string): URL {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-version-'));
  tempDirs.push(directory);
  const path = join(directory, 'package.json');
  writeFileSync(path, contents);
  return pathToFileURL(path);
}

function databaseHarness(): SqliteDatabase {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-diagnostics-'));
  tempDirs.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  if (process.platform === 'win32') databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  return database;
}

function installedHarness(childEntrypoint: string) {
  const created = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-admission-'));
  tempDirs.push(created);
  const dataRoot = realpathSync.native(created);
  const temporaryRoot = join(dataRoot, 'diagnostic-temp');
  mkdirSync(temporaryRoot);
  const database = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
  if (process.platform === 'win32') databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  const activePairBindingId = randomBytes(32).toString('hex');
  const installationId = randomUUID();
  const installations = new SqliteInstallationRepository(database);
  installations.create(43123, installationId, 1);
  installations.bindActivePair({
    installationId,
    controlCenterPort: 43123,
    dataGenerationId: randomUUID(),
    activePairBindingId,
  });
  let cutReads = 0;
  const diagnostics = new DiagnosticsReadModel(database, new ActivityLog(database), undefined, {
    nodePath: process.execPath,
    childEntrypoint,
    executableRoot: repoRootDir,
    temporaryRoot,
    readCut: () => {
      cutReads += 1;
      return {
        storeRevision: 4,
        activePairRevision: 2,
        activePairBindingId,
        dataRoot,
        dataRootIdentity: rootIdentityV1(dataRoot, (detail) => new Error(detail)),
        lifecycle: {
          storeVersion: 3,
          operationalHealth: 'HEALTHY',
          applicationBarrierClosed: false,
          currentOperationKind: null,
          activePackageIdentityPresent: true,
          trustHighwaterPresent: true,
        },
      };
    },
  });
  return { database, dataRoot, temporaryRoot, diagnostics, cutReads: () => cutReads };
}

async function waitForHangPoint(temporaryRoot: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const runs = readdirSync(temporaryRoot);
    if (runs.length === 1) {
      const marker = join(temporaryRoot, runs[0]!, 'diagnostic-hang-BEFORE_OUTPUT.json');
      if (existsSync(marker)) {
        expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ point: 'BEFORE_OUTPUT', pid: expect.any(Number) });
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('TEST_DIAGNOSTIC_CHILD_DID_NOT_REACH_HANG_POINT');
}

describe('installed core version diagnostics', () => {
  it('reports the exact version and rejects a damaged package', () => {
    expect(readInstalledCoreVersion(packageFile('{"version":"1.2.3"}'))).toBe('1.2.3');
    expect(() => readInstalledCoreVersion(packageFile('{"version":'))).toThrow(CoreVersionUnavailable);
    expect(() => readInstalledCoreVersion(packageFile('{}'))).toThrow(CoreVersionUnavailable);
  });
});

describe('global diagnostics owner summaries', () => {
  it('counts SourceEvidence inbox and Cognition owner states without a legacy owner', async () => {
    const database = databaseHarness();
    try {
      database.exec(`
        INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
        INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
      `);
      const repository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
      const source = repository.transact(() =>
        repository.ensureConversationSource({
          userId: 'user-1',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          nativeSessionId: 'session-1',
        }),
      );
      for (const [index, status] of ['accepted', 'running', 'retry_wait', 'failed'].entries()) {
        const terminal = status === 'failed';
        const running = status === 'running';
        database.run(
          `INSERT INTO se_connector_turns (
             connector_turn_id, capture_source_id, agent_registration_id, connector_installation_id,
             native_session_id, native_turn_id, event_kind,
             agent_session_generation_observed, permission_generation_observed,
             deletion_generation_observed, payload_sha256, captured_at_ms, accepted_at_ms
           ) VALUES (?, ?, 'agent-1', 'installation-1', 'session-1', ?,
             'USER_PROMPT_SUBMITTED', 1, 1, 0, ?, 1, 1)`,
          `turn-${index}`,
          source.sourceId,
          `native-turn-${index}`,
          'a'.repeat(64),
        );
        database.run(
          `INSERT INTO se_connector_inbox (
             inbox_id, connector_turn_id, bridge_request_id, payload_sha256, payload,
             status, due_at_ms, claim_token, claimed_at_ms, lease_until_ms,
             last_error_code, received_at_ms, processed_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1, ?)`,
          `inbox-${index}`,
          `turn-${index}`,
          `request-${index}`,
          'a'.repeat(64),
          terminal ? null : Buffer.from('payload'),
          status,
          running ? `claim-${index}` : null,
          running ? 1 : null,
          running ? 2 : null,
          terminal ? 'TERMINAL' : null,
          terminal ? 2 : null,
        );
      }
      database.exec(`
        INSERT INTO cg_triggers
          (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
        VALUES ('trigger-pending', 'AUTOMATIC_WINDOW', 0, 'global-test', 10, 1),
               ('trigger-failed', 'AUTOMATIC_WINDOW', 0, 'global-test', 10, 1);
        INSERT INTO cg_operations
          (operation_id, trigger_id, state, input_digest, failure_code, due_at_ms,
           created_at_ms, updated_at_ms, terminal_at_ms)
        VALUES ('operation-pending', 'trigger-pending', 'received', 'digest-a', NULL, 1, 1, 1, NULL),
               ('operation-failed', 'trigger-failed', 'failed', 'digest-b', 'MODEL_FAILED', 1, 1, 2, 2);
        INSERT INTO cg_triggers
          (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
        VALUES ('trigger-completed-history', 'AUTOMATIC_WINDOW', 0, 'global-test', 1, 1);
        WITH RECURSIVE sequence(value) AS (
          VALUES(1) UNION ALL SELECT value + 1 FROM sequence WHERE value < 10000
        )
        INSERT INTO cg_operations
          (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
        SELECT printf('completed-history-%05d', value), 'trigger-completed-history', 'completed',
               'completed-digest', value, value, value
        FROM sequence;
      `);

      const diagnostics = new DiagnosticsReadModel(database, new ActivityLog(database));
      expect(diagnostics.summary()).toMatchObject({
        pendingJobs: 3,
        failedJobs: 1,
        cognition: { pendingOperations: 1, failedOperations: 1, technical: { semanticRelations: 0 } },
      });
      const summaryPlan = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${DIAGNOSTIC_OPERATION_COUNTS_SQL}`).map(({ detail }) => detail);
      expect(summaryPlan.join('\n')).toContain('USING COVERING INDEX cg_operations_diagnostics_summary');
      await expect(diagnostics.fullRecheck()).resolves.toMatchObject({
        status: 'WARN',
        checks: [
          { checkId: 'ONLINE_SUMMARY', status: 'PASS' },
          { checkId: 'ACTIVE_PAIR_REQUIRED', status: 'SKIPPED' },
        ],
      });
    } finally {
      database.close();
    }
  });

  it('never runs synchronous SQLite full checks on the Core event loop', async () => {
    const database = databaseHarness();
    let fullPragmaCalls = 0;
    const guarded = {
      get: database.get.bind(database),
      all: <T>(sql: string, ...params: SqliteValue[]): T[] => {
        if (/^\s*PRAGMA\s+(?:quick_check|foreign_key_check)/iu.test(sql)) {
          fullPragmaCalls += 1;
          throw new Error('MAIN_THREAD_SQLITE_FULL_CHECK');
        }
        return database.all<T>(sql, ...params);
      },
    } as unknown as SqliteDatabase;
    try {
      await expect(new DiagnosticsReadModel(guarded, new ActivityLog(guarded)).fullRecheck()).resolves.toMatchObject({
        status: 'WARN',
      });
      expect(fullPragmaCalls).toBe(0);
    } finally {
      database.close();
    }
  });

  it('binds an installed full run to one pair/watermark cut and fails it when the store drifts', async () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-cut-'));
    tempDirs.push(created);
    const dataRoot = realpathSync.native(created);
    const temporaryRoot = join(dataRoot, 'diagnostic-temp');
    mkdirSync(temporaryRoot);
    const database = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    const installationId = randomUUID();
    const activePairBindingId = randomBytes(32).toString('hex');
    const installations = new SqliteInstallationRepository(database);
    installations.create(43123, installationId, 1);
    installations.bindActivePair({
      installationId,
      controlCenterPort: 43123,
      dataGenerationId: randomUUID(),
      activePairBindingId,
    });
    let reads = 0;
    const diagnostics = new DiagnosticsReadModel(database, new ActivityLog(database), undefined, {
      nodePath: process.execPath,
      childEntrypoint: join(repoRootDir, 'apps', 'core', 'dist', 'support', 'diagnostic-sqlite-child.js'),
      executableRoot: repoRootDir,
      temporaryRoot,
      readCut: () => ({
        storeRevision: reads++ === 0 ? 4 : 5,
        activePairRevision: 2,
        activePairBindingId,
        dataRoot,
        dataRootIdentity: rootIdentityV1(dataRoot, (detail) => new Error(detail)),
        lifecycle: {
          storeVersion: 3,
          operationalHealth: 'HEALTHY',
          applicationBarrierClosed: false,
          currentOperationKind: null,
          activePackageIdentityPresent: true,
          trustHighwaterPresent: true,
        },
      }),
    });
    try {
      await expect(diagnostics.fullRecheck()).resolves.toMatchObject({
        status: 'FAIL',
        stale: true,
        cut: { storeRevision: 4, activePairRevision: 2, activePairBindingId, ownerWatermark: 0 },
        checks: [
          { checkId: 'ONLINE_SUMMARY', status: 'PASS' },
          { checkId: 'LIFECYCLE_STATE', status: 'PASS' },
          { checkId: 'QUICK_CHECK', status: 'PASS' },
          { checkId: 'FOREIGN_KEY_CHECK', status: 'PASS' },
          { checkId: 'OWNER_INVARIANTS', status: 'PASS' },
          { checkId: 'DIAGNOSTIC_CUT_STALE', status: 'FAIL', reasonCode: 'STALE_RETRY_REQUIRED' },
        ],
      });
    } finally {
      database.close();
    }
  });

  it('shares one installed run across recheck, support preview and a second window until every caller cancels', async () => {
    const harness = installedHarness(join(repoRootDir, 'apps', 'core', 'src', 'test-support', 'diagnostic-sqlite-hang-child.mjs'));
    const controllers = [new AbortController(), new AbortController(), new AbortController()] as const;
    const support = new SupportBundleService(harness.diagnostics, harness.dataRoot);
    const firstCall = harness.diagnostics.fullRecheck(controllers[0].signal);
    const first = expect(firstCall).rejects.toThrow(DiagnosticsFullRunCancelled);
    const preview = expect(support.preview(controllers[1].signal)).rejects.toThrow(DiagnosticsFullRunCancelled);
    let secondSettled = false;
    const secondCall = harness.diagnostics.fullRecheck(controllers[2].signal).finally(() => {
      secondSettled = true;
    });
    const second = expect(secondCall).rejects.toThrow(DiagnosticsFullRunCancelled);
    try {
      await waitForHangPoint(harness.temporaryRoot);
      expect(harness.cutReads()).toBe(1);
      expect(readdirSync(harness.temporaryRoot)).toHaveLength(1);
      controllers[0].abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(secondSettled).toBe(false);
      controllers[1].abort();
      controllers[2].abort();
      await Promise.all([first, preview, second]);
      expect(harness.cutReads()).toBe(2);
      expect(readdirSync(harness.temporaryRoot)).toEqual([]);
      expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled([first, preview, second]);
      harness.database.close();
    }
  });

  it('admits only a bounded number of callers to one full run', async () => {
    const harness = installedHarness(join(repoRootDir, 'apps', 'core', 'src', 'test-support', 'diagnostic-sqlite-hang-child.mjs'));
    const controllers = Array.from({ length: DIAGNOSTIC_FULL_RUN_MAXIMUM_CALLERS }, () => new AbortController());
    const calls = controllers.map((controller) => harness.diagnostics.fullRecheck(controller.signal));
    try {
      await waitForHangPoint(harness.temporaryRoot);
      await expect(harness.diagnostics.fullRecheck(new AbortController().signal)).rejects.toThrow(DiagnosticsFullRunBusy);
      expect(harness.cutReads()).toBe(1);
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(calls);
      productionResourceCleanupPolicy.run('diagnostics capacity fixture cleanup failed', [
        () => expect(readdirSync(harness.temporaryRoot)).toEqual([]),
        () => expect(boundedChildProcessUnconfirmedPids()).toEqual([]),
        () => harness.database.close(),
      ]);
    }
  });
});
