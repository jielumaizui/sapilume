import { productionResourceCleanupPolicy } from './resource-cleanup.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { boundedChildProcessUnconfirmedPids, runBoundedChildProcess } from '../composition/bounded-child-process.js';
import { rootIdentityV1 } from '../composition/fs-target-discipline.js';
import { defaultMigrationsDir, repoRootDir } from '../composition/paths.js';
import { canonicalJsonScj1 } from './canonical-json.js';
import { runDiagnosticSqliteChild } from './diagnostic-runner.js';

const roots: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];
// This test owns post-start hang termination; process startup performance has a separate gate.
const REAL_CHILD_HANG_DEADLINE_MS = 1_000;
afterEach(() => {
  productionResourceCleanupPolicy.run('diagnostic-sqlite-process.test.ts fixture cleanup failed', [
    ...databases.splice(0).map((database) => () => {
      if (database.isOpen) database.close();
    }),
    ...roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  ]);
});

describe('compiled diagnostic SQLite process isolation', () => {
  it('executes the real fixed child under Node permissions and returns one bound SCJ1 response', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-diagnostic-process-'));
    roots.push(root);
    const dataRootCreated = join(root, 'data');
    const temporary = join(root, 'temp');
    mkdirSync(dataRootCreated);
    mkdirSync(temporary);
    const dataRoot = realpathSync.native(dataRootCreated);
    const db = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(db);
    runMigrations(db, defaultMigrationsDir);
    const installationId = randomUUID();
    const activePairBindingId = randomBytes(32).toString('hex');
    const installations = new SqliteInstallationRepository(db);
    installations.create(43123, installationId, 1);
    installations.bindActivePair({
      installationId,
      controlCenterPort: 43123,
      dataGenerationId: randomUUID(),
      activePairBindingId,
    });
    db.close();
    const response = await runDiagnosticSqliteChild({
      request: {
        schema: 'DIAGNOSTIC_SQLITE_CHECK_REQUEST_V1',
        challenge: randomBytes(32).toString('base64url'),
        checkId: 'FOREIGN_KEY_CHECK',
        dataRoot,
        dataRootIdentity: rootIdentityV1(dataRoot, (detail) => new Error(detail)),
        databaseRelative: 'sapilume.db',
        activePairBindingId,
        storeRevision: 1,
        activePairRevision: 1,
        ownerWatermark: 0,
        maxRows: 100,
      },
      nodePath: process.execPath,
      childEntrypoint: join(repoRootDir, 'apps', 'core', 'dist', 'development-executable', 'core', 'diagnostic-sqlite-child.mjs'),
      executableRoot: join(repoRootDir, 'apps', 'core', 'dist', 'development-executable'),
      isolatedTempRoot: temporary,
      deadlineMs: 30_000,
    });
    expect(response).toMatchObject({ status: 'PASS', checkId: 'FOREIGN_KEY_CHECK', facts: { violationCount: 0 } });
  });

  it('kills and confirms the same child at every fixed real-child hang window', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-diagnostic-native-hang-'));
    roots.push(root);
    const created = join(root, 'data');
    const temporary = join(root, 'temp');
    mkdirSync(created);
    mkdirSync(temporary);
    const dataRoot = realpathSync.native(created);
    const db = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(db);
    runMigrations(db, defaultMigrationsDir);
    db.close();
    const childEntrypoint = join(repoRootDir, 'apps', 'core', 'src', 'test-support', 'diagnostic-sqlite-hang-child.mjs');
    const request = Buffer.from(
      canonicalJsonScj1(
        {
          schema: 'DIAGNOSTIC_SQLITE_CHECK_REQUEST_V1',
          challenge: randomBytes(32).toString('base64url'),
          checkId: 'TEST_NATIVE_HANG',
          dataRoot,
          dataRootIdentity: rootIdentityV1(dataRoot, (detail) => new Error(detail)),
          databaseRelative: 'sapilume.db',
          activePairBindingId: 'test-binding',
          storeRevision: 1,
          activePairRevision: 1,
          ownerWatermark: 0,
          maxRows: 1,
        },
        (detail) => new Error(detail),
      ),
    );
    const server = createServer((_incoming, response) => response.end('alive'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('TEST_HTTP_SERVER_INVALID');
    try {
      for (const point of ['NATIVE_CALL', 'BEFORE_OUTPUT', 'AFTER_OUTPUT']) {
        let childPid: number | undefined;
        let timerAdvanced = false;
        const timer = setTimeout(() => {
          timerAdvanced = true;
        }, 10);
        try {
          const httpResponse = new Promise<string>((resolve, reject) => {
            setTimeout(() => {
              const outgoing = httpRequest({ host: '127.0.0.1', port: address.port }, (incoming) => {
                const chunks: Buffer[] = [];
                incoming.once('error', reject);
                incoming.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                incoming.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
              });
              outgoing.setTimeout(2_000, () => outgoing.destroy(new Error('diagnostic responsiveness request timed out')));
              outgoing.on('error', reject);
              outgoing.end();
            }, 10);
          });
          const outcomes = await Promise.allSettled([
            runBoundedChildProcess(
              {
                command: process.execPath,
                arguments: [
                  '--permission',
                  '--allow-addons',
                  '--disable-warning=SecurityWarning',
                  `--allow-fs-read=${repoRootDir}`,
                  `--allow-fs-read=${dataRoot}`,
                  `--allow-fs-read=${temporary}`,
                  `--allow-fs-write=${temporary}`,
                  childEntrypoint,
                ],
                cwd: repoRootDir,
                environment: {
                  SAPILUME_DIAGNOSTIC_TEST_HANG_POINT: point,
                  HOME: temporary,
                  USERPROFILE: temporary,
                  TMP: temporary,
                  TEMP: temporary,
                  PATH: '',
                  LANG: 'C',
                  LC_ALL: 'C',
                  TZ: 'UTC',
                  NODE_PATH: '',
                  NODE_OPTIONS: '',
                },
                stdin: request,
                deadlineMs: REAL_CHILD_HANG_DEADLINE_MS,
                stdoutLimitBytes: 256 * 1024,
                stderrLimitBytes: 64 * 1024,
                terminationConfirmationMs: 2_000,
              },
              {
                spawn: (command, args, options) => {
                  const child = spawn(command, args, options);
                  childPid = child.pid;
                  return child;
                },
              },
            ),
            httpResponse,
          ]);
          const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
          if (failures.length > 0)
            throw new AggregateError(
              failures.map((outcome) => outcome.reason),
              'diagnostic child and responsiveness probe failed',
            );
          const [childOutcome, httpOutcome] = outcomes;
          if (childOutcome.status !== 'fulfilled' || httpOutcome.status !== 'fulfilled') throw new Error('diagnostic outcomes did not settle successfully');
          const result = childOutcome.value;
          const response = httpOutcome.value;
          expect(result, point).toMatchObject({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true });
          const reached = JSON.parse(readFileSync(join(temporary, `diagnostic-hang-${point}.json`), 'utf8'));
          expect(reached, point).toMatchObject({ point, pid: expect.any(Number) });
          expect(reached.pid, point).toBeGreaterThan(0);
          expect(reached.pid, point).toBe(childPid);
          expect(timerAdvanced, point).toBe(true);
          expect(response, point).toBe('alive');
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      server.close();
      if (process.platform === 'win32') server.closeAllConnections();
      await once(server, 'close');
    }
  });

  it('propagates caller cancellation through the SQLite wrapper and confirms child termination', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-diagnostic-cancel-'));
    roots.push(root);
    const created = join(root, 'data');
    const temporary = join(root, 'temp');
    mkdirSync(created);
    mkdirSync(temporary);
    const dataRoot = realpathSync.native(created);
    const db = openDatabase(join(dataRoot, 'sapilume.db'), 1_000);
    if (process.platform === 'win32') databases.push(db);
    runMigrations(db, defaultMigrationsDir);
    db.close();
    const controller = new AbortController();
    const completion = runDiagnosticSqliteChild({
      request: {
        schema: 'DIAGNOSTIC_SQLITE_CHECK_REQUEST_V1',
        challenge: randomBytes(32).toString('base64url'),
        checkId: 'QUICK_CHECK',
        dataRoot,
        dataRootIdentity: rootIdentityV1(dataRoot, (detail) => new Error(detail)),
        databaseRelative: 'sapilume.db',
        activePairBindingId: 'test-binding',
        storeRevision: 1,
        activePairRevision: 1,
        ownerWatermark: 0,
        maxRows: 1,
      },
      nodePath: process.execPath,
      childEntrypoint: join(repoRootDir, 'apps', 'core', 'src', 'test-support', 'diagnostic-sqlite-hang-child.mjs'),
      executableRoot: repoRootDir,
      isolatedTempRoot: temporary,
      deadlineMs: 30_000,
      signal: controller.signal,
    });
    const cancelled = expect(completion).rejects.toMatchObject({ code: 'ABORTED' });
    try {
      const marker = join(temporary, 'diagnostic-hang-BEFORE_OUTPUT.json');
      for (let attempt = 0; attempt < 200 && !existsSync(marker); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ point: 'BEFORE_OUTPUT', pid: expect.any(Number) });
    } finally {
      controller.abort(new Error('DIAGNOSTIC_RUN_CANCELLED'));
      await cancelled;
    }
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });
});
