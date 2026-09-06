import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import type { AgentListEntry } from '../gateway/local-agent-gateway/agent-connection-contract.js';
import { Context } from '../modules/context/context.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore, type SecureCredentialStore } from '../platform/platform-adapter.js';
import { ActivityLog } from '../support/activity-log.js';
import { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { freePort, urlHttp as http, NOT_DETECTED_PROBE, PLUGIN_NOT_INSTALLED_PROBE, requireAgentProvider } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { BACKUP_KEY_SERVICE } from './backup-archive.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { openControlCenter } from './control-center-launcher.js';
import { ControlCenterPortConflict, ControlCenterPortInvalid } from './control-center-port-selection.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { windowsCoreRuntimePlatformPolicy } from './core-runtime-platform-policy.js';
import { legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import { defaultMigrationsDir } from './paths.js';
import { type RunningCore, type StartCoreOptions, startCore as startProductionCore } from './root.js';

function startCore(options: StartCoreOptions = {}): Promise<RunningCore> {
  return startProductionCore({
    ...ISOLATED_AGENT_PROBES,
    ...options,
  });
}

const tempDirs: string[] = [];
const running: RunningCore[] = [];
const databases: SqliteDatabase[] = [];
const occupiedPorts: Array<() => Promise<void>> = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const database of databases.splice(0).reverse()) {
    try {
      database.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const release of occupiedPorts.splice(0).reverse()) {
    try {
      await release();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of tempDirs.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'core lifecycle fixture cleanup failed');
  }
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-core-'));
  tempDirs.push(dir);
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(dir, true);
  return dir;
}

function trackCore(core: RunningCore): RunningCore {
  running.push(core);
  return core;
}

async function closeTrackedCore(core: RunningCore): Promise<void> {
  await core.close();
  const index = running.indexOf(core);
  if (index >= 0) running.splice(index, 1);
}

function trackDatabase(database: SqliteDatabase): SqliteDatabase {
  databases.push(database);
  return database;
}

function closeTrackedDatabase(database: SqliteDatabase): void {
  database.close();
  const index = databases.indexOf(database);
  if (index >= 0) databases.splice(index, 1);
}

function occupyPort(port: number): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        await new Promise<void>((done, fail) => {
          server.close((error) => (error === undefined ? done() : fail(error)));
        });
        released = true;
        const index = occupiedPorts.indexOf(release);
        if (index >= 0) occupiedPorts.splice(index, 1);
      };
      occupiedPorts.push(release);
      resolve(release);
    });
  });
}

class PausableBackupCredentialStore implements SecureCredentialStore {
  private readonly memory = new InMemorySecureCredentialStore();
  private pausedRead: {
    started: () => void;
    release: Promise<void>;
  } | null = null;

  pauseNextBackupRead(): { started: Promise<void>; release: () => void } {
    let markStarted: () => void = () => {};
    let releaseRead: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    this.pausedRead = { started: markStarted, release };
    return { started, release: releaseRead };
  }

  async read(service: string, account: string): Promise<string | null> {
    if (service === BACKUP_KEY_SERVICE && this.pausedRead !== null) {
      const pause = this.pausedRead;
      this.pausedRead = null;
      pause.started();
      await pause.release;
    }
    return this.memory.read(service, account);
  }

  create(service: string, account: string, secret: string): Promise<void> {
    return this.memory.create(service, account, secret);
  }

  delete(service: string, account: string): Promise<void> {
    return this.memory.delete(service, account);
  }
}

async function bootstrapBrowserSession(
  dataDir: string,
  platform: FakePlatformAdapter,
): Promise<{
  canonicalUrl: string;
  sessionToken: string;
  csrf: string;
}> {
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const canonical = new URL(opened.canonicalUrl);
  const directBase = `http://127.0.0.1:${canonical.port}`;
  const openUrl = new URL(opened.openUrl);
  const ticket = new URLSearchParams(openUrl.hash.slice(1)).get('sapilume-bootstrap');
  if (!ticket) {
    throw new Error('missing test ticket');
  }
  const bootstrap = await http(
    'POST',
    `${directBase}/api/v1/session/bootstrap`,
    {
      host: canonical.host,
      origin: canonical.origin,
      'content-type': 'application/json',
    },
    JSON.stringify({ ticket }),
  );
  if (bootstrap.status !== 200) {
    throw new Error(`browser bootstrap failed (${bootstrap.status}): ${bootstrap.body}`);
  }
  const bootstrapBody = JSON.parse(bootstrap.body) as {
    sessionToken: string;
    csrfToken: string;
  };
  return {
    canonicalUrl: opened.canonicalUrl,
    sessionToken: bootstrapBody.sessionToken,
    csrf: bootstrapBody.csrfToken,
  };
}

describe('core lifecycle', () => {
  it.runIf(process.platform === 'win32')('sweeps sidecar-only Windows restore scratch before opening the live database', async () => {
    const dataDir = makeDataDir();
    const journalPath = join(dataDir, '.sapilume-restore-03c22714-745a-4bbd-92aa-6ca0af814a58.db-journal');
    writeFileSync(journalPath, 'crash journal');
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir),
      runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(core);

    expect(existsSync(journalPath)).toBe(false);
  });

  it('auto-opens the Control Center exactly once and keeps the stable port across restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
    });
    trackCore(first);
    expect(platform.openedUrls).toHaveLength(1);
    expect(new URL(platform.openedUrls[0] as string).origin).toBe(new URL(first.url).origin);
    expect(new URL(platform.openedUrls[0] as string).hash).toMatch(/^#sapilume-bootstrap=/);
    await closeTrackedCore(first);

    const second = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(second);
    expect(second.port).toBe(port);
    expect(platform.openedUrls).toHaveLength(1);
  });

  it('routes first auto-open through the same SecureCredentialStore launcher path', async () => {
    const dataDir = makeDataDir();
    const reads: Array<{ service: string; account: string }> = [];
    const scopedAccount = legacyBootstrapCredentialAccount(dataDir);
    const credentials: SecureCredentialStore = {
      read: (service, account) => {
        reads.push({ service, account });
        const scopedControlReads = reads.filter((entry) => entry.service === CONTROL_CENTER_BOOTSTRAP_SERVICE && entry.account === scopedAccount).length;
        return Promise.resolve(scopedControlReads === 1 ? 'A'.repeat(43) : 'B'.repeat(43));
      },
      create: () => Promise.reject(new Error('unexpected create')),
      delete: () => Promise.resolve(),
    };
    const platform = new FakePlatformAdapter(dataDir, credentials);

    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: await freePort(),
      }),
    ).rejects.toMatchObject({ code: 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_REJECTED' });
    expect(reads.filter((entry) => entry.service === CONTROL_CENTER_BOOTSTRAP_SERVICE && entry.account === scopedAccount)).toHaveLength(2);
    expect(platform.openedUrls).toEqual([]);
  });

  it('persists an explicitly changed canonical port for later restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const originalPort = await freePort();
    const changedPort = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: originalPort,
      autoOpen: false,
    });
    trackCore(first);
    await closeTrackedCore(first);

    const changed = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: changedPort,
      autoOpen: false,
    });
    trackCore(changed);
    expect(changed.port).toBe(changedPort);
    await closeTrackedCore(changed);

    const restarted = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      autoOpen: false,
    });
    trackCore(restarted);
    expect(restarted.port).toBe(changedPort);
  });

  it('fails with a typed conflict when the persisted port is occupied', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
    });
    trackCore(first);
    await closeTrackedCore(first);

    const release = await occupyPort(port);
    await expect(startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform })).rejects.toThrow(
      ControlCenterPortConflict,
    );
    await release();
  });

  it('rejects a second core for the same data directory', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const firstPort = await freePort();
    const secondPort = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: firstPort,
      autoOpen: false,
    });
    trackCore(first);

    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: secondPort,
        autoOpen: false,
      }),
    ).rejects.toMatchObject({ code: 'CORE_ALREADY_RUNNING' });

    const live = await http('GET', `http://127.0.0.1:${firstPort}/health/live`);
    expect(live.status).toBe(200);
  });

  it('still closes the server, database and instance lock when runtime cleanup fails', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(first);
    writeFileSync(join(dataDir, 'control-center.runtime.json'), '{"broken":');

    await expect(first.close()).rejects.toBeInstanceOf(AggregateError);
    const second = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(second);
    expect(second.port).toBe(port);
    // The first close committed all successful resource steps. A retry only
    // revisits the failed runtime cleanup and must not close the new core.
    await expect(closeTrackedCore(first)).resolves.toBeUndefined();
    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
  });

  it.runIf(process.platform === 'win32')('retains the open database and instance lock until an unsettled child closes on retry', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
      port,
      autoOpen: false,
    });
    trackCore(first);
    const contextClose = first.stack.context.close.bind(first.stack.context);
    const childFailure = new Error('CONTEXT_CLOSE_FAILED_BEFORE_SETTLEMENT');
    const closeSpy = vi.spyOn(first.stack.context, 'close').mockRejectedValueOnce(childFailure).mockImplementation(contextClose);
    try {
      await expect(first.close()).rejects.toMatchObject({
        errors: [childFailure],
      });
      expect(first.stack.db.isOpen).toBe(true);
      await expect(
        startCore({
          codexProbe: NOT_DETECTED_PROBE,
          codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
          dataDir,
          platform,
          runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
          port,
          autoOpen: false,
        }),
      ).rejects.toMatchObject({ code: 'CORE_ALREADY_RUNNING' });

      await expect(closeTrackedCore(first)).resolves.toBeUndefined();
      const recovered = await startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
        port,
        autoOpen: false,
      });
      trackCore(recovered);
    } finally {
      closeSpy.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('retains the instance lock until a retry closes the database handle', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
      port,
      autoOpen: false,
    });
    trackCore(first);
    const retireSpy = vi.spyOn(first.stack, 'closeForDatabaseReplacement');
    const database = requireWindowsSqliteCheckpointPort(first.stack.db);
    const databaseClose = database.closeRetiredWriteAheadLog.bind(database);
    const closeFailure = new Error('DATABASE_CLOSE_FAILED_ONCE');
    const closeSpy = vi.spyOn(database, 'closeRetiredWriteAheadLog').mockImplementationOnce(() => {
      throw closeFailure;
    });
    try {
      await expect(first.close()).rejects.toMatchObject({ errors: [closeFailure] });
      expect(first.stack.db.isOpen).toBe(true);
      await expect(
        startCore({
          codexProbe: NOT_DETECTED_PROBE,
          codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
          dataDir,
          platform,
          runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
          port,
          autoOpen: false,
        }),
      ).rejects.toMatchObject({ code: 'CORE_ALREADY_RUNNING' });

      closeSpy.mockImplementation(databaseClose);
      await expect(closeTrackedCore(first)).resolves.toBeUndefined();
      expect(retireSpy).toHaveBeenCalledOnce();
      expect(first.stack.db.isOpen).toBe(false);
      const recovered = await startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
        port,
        autoOpen: false,
      });
      trackCore(recovered);
    } finally {
      closeSpy.mockRestore();
      retireSpy.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('settles a startup replacement failure before closing the database and releasing its lock', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const contextClose = Context.prototype.close;
    const childFailure = new Error('STARTUP_CONTEXT_CLOSE_FAILED_BEFORE_SETTLEMENT');
    const closeSpy = vi
      .spyOn(Context.prototype, 'close')
      .mockRejectedValueOnce(childFailure)
      .mockImplementation(async function (this: Context) {
        await contextClose.call(this);
      });

    try {
      await expect(
        startCore({
          codexProbe: NOT_DETECTED_PROBE,
          codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
          dataDir,
          platform,
          runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
          port: 0,
          autoOpen: false,
        }),
      ).rejects.toMatchObject({
        errors: [expect.any(ControlCenterPortInvalid), childFailure],
      });
    } finally {
      closeSpy.mockRestore();
    }

    const recovered = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      runtimePlatformPolicy: windowsCoreRuntimePlatformPolicy,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(recovered);
  });

  it('releases the instance lock when a pre-open log rotation fails', async () => {
    const dataDir = makeDataDir();
    const logsDir = join(dataDir, 'logs');
    mkdirSync(logsDir);
    const liveLog = join(logsDir, 'core.stdout.log');
    writeFileSync(liveLog, 'x'.repeat(11 * 1024 * 1024));
    mkdirSync(`${liveLog}.prev`);
    const platform = new FakePlatformAdapter(dataDir);

    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: await freePort(),
        autoOpen: false,
      }),
    ).rejects.toThrow();

    rmSync(`${liveLog}.prev`, { recursive: true });
    const recovered = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(recovered);
    expect(recovered.port).toBeGreaterThan(0);
  });

  it('releases the instance lock when SQLite cannot be opened', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const databasePath = join(dataDir, 'sapilume.db');
    mkdirSync(databasePath);

    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        autoOpen: false,
      }),
    ).rejects.toThrow();
    rmSync(databasePath, { recursive: true, force: true });

    const recovered = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(recovered);
    expect(recovered.port).toBeGreaterThan(0);
  });

  it('establishes installation identity before a slow catalog probe can expose background failures', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    let signalProbeStarted: (() => void) | null = null;
    const probeStarted = new Promise<void>((resolveStarted) => {
      signalProbeStarted = resolveStarted;
    });
    let releaseProbe: (value: Awaited<ReturnType<typeof NOT_DETECTED_PROBE.probeCodex>>) => void = () => {
      throw new Error('probe release was not initialized');
    };
    const delayedProbeResult = new Promise<Awaited<ReturnType<typeof NOT_DETECTED_PROBE.probeCodex>>>((resolveProbe) => {
      releaseProbe = resolveProbe;
    });
    const probeResult = await NOT_DETECTED_PROBE.probeCodex();
    const starting = startCore({
      codexProbe: {
        probeCodex: () => {
          signalProbeStarted?.();
          return delayedProbeResult;
        },
      },
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    void starting.catch(() => undefined);
    let observer: SqliteDatabase | undefined;
    let issue: { code: string; object_key: string; detail: string } | undefined;
    let primaryFailure: unknown;
    let primaryFailed = false;
    try {
      await probeStarted;
      observer = trackDatabase(openDatabase(join(dataDir, 'sapilume.db'), 5000));
      // The initial owner pass has completed before syncCatalog. Breaking its
      // queue now forces the interval reporter to run while the probe awaits.
      observer.run('DROP TABLE se_connector_inbox');
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        issue = observer.get<{ code: string; object_key: string; detail: string }>(
          "SELECT code, object_key, detail FROM app_needs_attention WHERE code = 'BACKGROUND_WORK_FAILED'",
        );
        if (issue !== undefined) {
          break;
        }
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
      }
    } catch (error) {
      primaryFailed = true;
      primaryFailure = error;
    } finally {
      const cleanupFailures: unknown[] = [];
      releaseProbe(probeResult);
      if (observer !== undefined) {
        try {
          closeTrackedDatabase(observer);
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      const [settledStarting] = await Promise.allSettled([starting]);
      if (settledStarting?.status === 'fulfilled') trackCore(settledStarting.value);
      else if (settledStarting !== undefined) cleanupFailures.push(settledStarting.reason);
      if (primaryFailed) {
        if (cleanupFailures.length > 0) throw new AggregateError([primaryFailure, ...cleanupFailures], 'slow catalog probe fixture cleanup failed');
        throw primaryFailure;
      }
      if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures, 'slow catalog probe fixture cleanup failed');
    }
    expect(issue).toMatchObject({
      code: 'BACKGROUND_WORK_FAILED',
      object_key: 'owner-work-capture',
    });
    expect(issue?.detail).not.toContain('initialization');
  });

  it('projects an exhausted deletion owner as a durable terminal failure instead of retrying forever', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const databasePath = join(dataDir, 'sapilume.db');
    const seed = trackDatabase(openDatabase(databasePath, 5000));
    runMigrations(seed, defaultMigrationsDir);
    const targetKey = 'source-terminal-owner';
    seed.exec(`
        INSERT INTO uc_users VALUES ('user-terminal-owner', 'en', 'done', 1, 1);
        INSERT INTO se_sources (
          source_id, user_id, source_kind, stable_origin_key, source_generation,
          lifecycle_state, created_at_ms
        ) VALUES ('source-terminal-owner', 'user-terminal-owner', 'FILE', X'01', 1,
          'CONTENT_REMOVED', 1);
      `);
    seed.run(
      `INSERT INTO dl_deletion_generations
           (target_type, target_key, generation, updated_at_ms)
         VALUES ('source', ?, 1, 1)`,
      targetKey,
    );
    seed.run(
      `INSERT INTO dl_deletion_tombstones
           (tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms)
         VALUES ('tombstone-terminal-owner', 'source', ?, 1, 1, 'source-terminal-owner', 1)`,
      targetKey,
    );
    seed.run(
      `INSERT INTO dl_lifecycle_operations
           (operation_id, operation_kind, target_type, target_key, source_id,
            deletion_generation, source_generation, status, created_at_ms)
         VALUES ('operation-terminal-owner', 'DELETE_SOURCE_KEEP_COGNITION', 'source', ?,
                 'source-terminal-owner', 1, 1, 'WAITING', 1)`,
      targetKey,
    );
    seed.run(
      `INSERT INTO dl_lifecycle_participant_results
           (operation_id, participant_name, participant_order, status,
            attempts, due_at_ms)
         VALUES ('operation-terminal-owner', 'retired-owner', 0, 'pending', 0, 1)`,
    );
    closeTrackedDatabase(seed);

    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(core);
    const observer = trackDatabase(openDatabase(databasePath, 5000));
    let operation: { status: string } | undefined;
    const deadline = Date.now() + 7_000;
    while (Date.now() < deadline) {
      operation = observer.get<{ status: string }>("SELECT status FROM dl_lifecycle_operations WHERE operation_id = 'operation-terminal-owner'");
      if (operation?.status === 'FAILED') {
        break;
      }
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
    }

    expect(operation).toEqual({ status: 'FAILED' });
    expect(
      observer.get<{ status: string; attempts: number; due_at_ms: number }>(
        `SELECT status, attempts, due_at_ms
           FROM dl_lifecycle_participant_results
           WHERE operation_id = 'operation-terminal-owner' AND participant_name = 'retired-owner'`,
      ),
    ).toMatchObject({ status: 'failed', attempts: 5 });
    expect(
      observer.get<{ code: string; object_key: string }>(
        `SELECT code, object_key FROM app_needs_attention
           WHERE code = 'SOURCE_DELETION_FAILED' AND object_key = 'source-deletion'`,
      ),
    ).toEqual({ code: 'SOURCE_DELETION_FAILED', object_key: 'source-deletion' });
    expect(new DiagnosticsReadModel(observer, new ActivityLog(observer)).summary()).toMatchObject({
      pendingJobs: 0,
      failedJobs: 1,
    });
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 500));
    expect(
      observer.get<{ attempts: number }>(
        `SELECT attempts FROM dl_lifecycle_participant_results
           WHERE operation_id = 'operation-terminal-owner' AND participant_name = 'retired-owner'`,
      ),
    ).toEqual({ attempts: 5 });
    closeTrackedDatabase(observer);
    await closeTrackedCore(core);

    // Needs Attention is a projection. If it is lost, the failed owner row
    // recreates it at the next boot instead of relying on the callback gap.
    const withoutProjection = trackDatabase(openDatabase(databasePath, 5000));
    withoutProjection.run("DELETE FROM app_needs_attention WHERE code = 'SOURCE_DELETION_FAILED'");
    closeTrackedDatabase(withoutProjection);
    const restarted = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: core.port,
      autoOpen: false,
    });
    trackCore(restarted);
    const afterRestart = trackDatabase(openDatabase(databasePath, 5000));
    expect(
      afterRestart.get<{ code: string; object_key: string }>(
        `SELECT code, object_key FROM app_needs_attention
           WHERE code = 'SOURCE_DELETION_FAILED' AND object_key = 'source-deletion'`,
      ),
    ).toEqual({ code: 'SOURCE_DELETION_FAILED', object_key: 'source-deletion' });
    closeTrackedDatabase(afterRestart);
  }, 12_000);

  it('stores the long-lived bootstrap credential only in SecureCredentialStore', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const credentialPath = join(dataDir, 'control-center.bootstrap');

    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(core);
    const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
    const runtime = runtimeFiles.read();

    expect(existsSync(credentialPath)).toBe(false);
    expect(runtime).toMatchObject({ installationId: expect.any(String) });
    expect(runtimeFiles.readInstallationIdentity()).toBe(runtime?.installationId);
    expect(runtimeFiles.listCredentialAccounts()).toEqual(
      expect.arrayContaining([
        {
          service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
          account: runtime?.bootstrapCredentialAccount,
        },
        {
          service: CONNECTOR_BOOTSTRAP_SERVICE,
          account: runtime?.bootstrapCredentialAccount,
        },
      ]),
    );
    expect(
      await platform.credentials.read(CONTROL_CENTER_BOOTSTRAP_SERVICE, (runtime as { bootstrapCredentialAccount: string }).bootstrapCredentialAccount),
    ).toEqual(expect.any(String));
  });

  it('attempts cleanup of every newly-created credential before reporting startup failure', async () => {
    const dataDir = makeDataDir();
    const memory = new InMemorySecureCredentialStore();
    const deleteAttempts: string[] = [];
    const credentials: SecureCredentialStore = {
      read: (service, account) => memory.read(service, account),
      create: (service, account, secret) => memory.create(service, account, secret),
      delete: (service) => {
        deleteAttempts.push(service);
        return Promise.reject(new Error(`delete failed: ${service}`));
      },
    };

    const result = startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir, credentials),
      port: 0,
      autoOpen: false,
    });

    await expect(result).rejects.toMatchObject({
      errors: [expect.any(ControlCenterPortInvalid), expect.any(Error), expect.any(Error)],
    });
    expect(deleteAttempts).toEqual([CONTROL_CENTER_BOOTSTRAP_SERVICE, CONNECTOR_BOOTSTRAP_SERVICE]);
  });

  it('holds new mutations outside the whole online restore, including staging', async () => {
    const dataDir = makeDataDir();
    const credentials = new PausableBackupCredentialStore();
    const platform = new FakePlatformAdapter(dataDir, credentials);
    const port = await freePort();
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(core);
    const browser = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browser.canonicalUrl);
    const base = `http://127.0.0.1:${port}`;
    const writeHeaders = {
      host: canonical.host,
      origin: canonical.origin,
      'x-sapilume-web-session': browser.sessionToken,
      'content-type': 'application/json',
      'x-sapilume-csrf': browser.csrf,
    };
    expect((await http('POST', `${base}/api/v1/user-control/locale`, writeHeaders, JSON.stringify({ locale: 'en' }))).status).toBe(200);
    const backupDestination = makeDataDir();
    const backupPath = join(backupDestination, 'before-online-restore.sapbk');
    const backup = await http('POST', `${base}/api/v1/backup/create`, writeHeaders, JSON.stringify({ destinationPath: backupPath }));
    expect(backup.status, backup.body).toBe(200);

    const pause = credentials.pauseNextBackupRead();
    const restoring = http('POST', `${base}/api/v1/backup/restore`, writeHeaders, JSON.stringify({ path: backupPath }));
    void restoring.catch(() => undefined);
    let lateMutation: ReturnType<typeof http> | undefined;
    try {
      await pause.started;

      let lateMutationSettled = false;
      lateMutation = http('POST', `${base}/api/v1/user-control/locale`, writeHeaders, JSON.stringify({ locale: 'zh' })).then((response) => {
        lateMutationSettled = true;
        return response;
      });
      void lateMutation.catch(() => undefined);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lateMutationSettled).toBe(false);

      pause.release();
      const restored = await restoring;
      expect(restored.status).toBe(200);
      // Publication rotates the browser authority. The queued request is
      // admitted only after restore and therefore cannot mutate with the stale
      // bearer/CSRF pair it presented before publication.
      expect((await lateMutation).status).toBe(401);
      const restoredSession = (
        JSON.parse(restored.body) as {
          session: { sessionToken: string; csrfToken: string };
        }
      ).session;
      const session = await http('GET', `${base}/api/v1/session`, {
        host: canonical.host,
        'x-sapilume-web-session': restoredSession.sessionToken,
      });
      expect(session.status).toBe(200);
      expect((JSON.parse(session.body) as { userControl: { locale: string } }).userControl.locale).toBe('en');
      const currentMutation = await http(
        'POST',
        `${base}/api/v1/user-control/locale`,
        {
          ...writeHeaders,
          'x-sapilume-web-session': restoredSession.sessionToken,
          'x-sapilume-csrf': restoredSession.csrfToken,
        },
        JSON.stringify({ locale: 'zh' }),
      );
      expect(currentMutation.status).toBe(200);
    } finally {
      pause.release();
      await Promise.allSettled(lateMutation === undefined ? [restoring] : [restoring, lateMutation]);
    }
  });

  it('recovers explicit browser sessions and UserControl state across core restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
    });
    trackCore(first);
    const base = `http://127.0.0.1:${port}`;
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);

    const setLocale = await http(
      'POST',
      `${base}/api/v1/user-control/locale`,
      {
        host: canonical.host,
        origin: canonical.origin,
        'x-sapilume-web-session': browserSession.sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': browserSession.csrf,
      },
      JSON.stringify({ locale: 'en' }),
    );
    expect(setLocale.status).toBe(200);
    await closeTrackedCore(first);

    const second = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(second);

    const recovered = await http('GET', `${base}/api/v1/session`, {
      host: canonical.host,
      'x-sapilume-web-session': browserSession.sessionToken,
    });
    expect(recovered.status).toBe(200);
    const state = JSON.parse(recovered.body) as {
      userControl: { locale: string | null; onboardingStep: 'bookmark' | 'language' | 'done' };
    };
    expect(state.userControl.locale).toBe('en');
  });

  it('serves liveness without installation details', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
    });
    trackCore(core);

    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    expect(JSON.parse(live.body)).toMatchObject({ status: 'ok', runtimeId: expect.any(String) });
  });

  it('keeps the SQLite handle private to the core composition', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(core);

    expect(core).not.toHaveProperty('db');
  });

  it('opens the Control Center without opening SQLite in the launcher process', async () => {
    const dataDir = makeDataDir();
    const systemCredentials = new InMemorySecureCredentialStore();
    const corePlatform = new FakePlatformAdapter(dataDir, systemCredentials);
    const launcherPlatform = new FakePlatformAdapter(dataDir, systemCredentials);
    const port = await freePort();
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: corePlatform,
      port,
      autoOpen: false,
    });
    trackCore(core);

    if (process.platform === 'win32') {
      // Windows forbids renaming an open SQLite handle. The EBUSY attests the
      // handle is held by Core; the launcher must still open the Control Center
      // against the locked database path without opening SQLite itself.
      expect(() => renameSync(join(dataDir, 'sapilume.db'), join(dataDir, 'sapilume.db.held-by-core'))).toThrow(/^EBUSY/u);
    } else {
      renameSync(join(dataDir, 'sapilume.db'), join(dataDir, 'sapilume.db.held-by-core'));
    }
    const opened = await openControlCenter({ runtimeRoot: dataDir }, launcherPlatform);

    expect(opened.canonicalUrl).toBe(core.url);
    expect(launcherPlatform.openedUrls).toEqual([opened.openUrl]);
    expect(new URL(opened.openUrl).hash).toMatch(/^#sapilume-bootstrap=/);
  });

  it('reports a rejected Keychain credential instead of disguising it as an offline core', async () => {
    const dataDir = makeDataDir();
    const corePlatform = new FakePlatformAdapter(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: corePlatform,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(core);
    const runtime = new ControlCenterRuntimeFiles(dataDir).read();
    if (!runtime) {
      throw new Error('missing runtime descriptor');
    }
    const wrongCredentials = new InMemorySecureCredentialStore();
    await wrongCredentials.create(CONTROL_CENTER_BOOTSTRAP_SERVICE, runtime.bootstrapCredentialAccount, 'wrong-credential-that-is-long-enough');
    const launcherPlatform = new FakePlatformAdapter(dataDir, wrongCredentials);

    await expect(openControlCenter({ runtimeRoot: dataDir }, launcherPlatform)).rejects.toMatchObject({
      code: 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_REJECTED',
    });
  });

  it('rejects invalid explicit ports instead of persisting them', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: 0,
      }),
    ).rejects.toThrow(ControlCenterPortInvalid);
    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: Number('abc'),
      }),
    ).rejects.toThrow(ControlCenterPortInvalid);
    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: 70000,
      }),
    ).rejects.toThrow(ControlCenterPortInvalid);
  });

  it('keeps core serving when the browser auto-open fails, and retries next start', async () => {
    const dataDir = makeDataDir();
    class ThrowingPlatform extends FakePlatformAdapter {
      override openBrowser(url: string): Promise<void> {
        this.openedUrls.push(url);
        return Promise.reject(new Error('no browser available'));
      }
    }
    const throwing = new ThrowingPlatform(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: throwing,
      port,
    });
    trackCore(first);
    expect(throwing.openedUrls).toHaveLength(1);
    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    await closeTrackedCore(first);

    const healthy = new FakePlatformAdapter(dataDir);
    const second = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: healthy,
    });
    trackCore(second);
    expect(healthy.openedUrls).toHaveLength(1);
    expect(new URL(healthy.openedUrls[0] as string).origin).toBe(new URL(second.url).origin);
    expect(new URL(healthy.openedUrls[0] as string).hash).toMatch(/^#sapilume-bootstrap=/);
  });

  const DETECTED_PROBE = {
    probeCodex: () =>
      Promise.resolve({
        cli: { version: '0.142.0', error: null },
        desktop: { version: null, error: null },
        ideExtensionDetected: false,
        ideExtensionError: null,
        codexInstallationId: 'codex-installation-1',
        codexInstallationIdError: null,
      }),
  };
  async function fetchAgents(dataDir: string, platform: FakePlatformAdapter, port: number): Promise<AgentListEntry[]> {
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);
    const response = await http('GET', `http://127.0.0.1:${port}/api/v1/session`, {
      host: canonical.host,
      'x-sapilume-web-session': browserSession.sessionToken,
    });
    expect(response.status).toBe(200);
    return (JSON.parse(response.body) as { agents: AgentListEntry[] }).agents;
  }

  it('enables a detected compatible Codex only at the first deployment sync', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const core = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(core);

    const agents = await fetchAgents(dataDir, platform, port);
    expect(agents).toHaveLength(6);
    expect(requireAgentProvider(agents, 'codex')).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' } },
    });
  });

  it('keeps a later-detected Codex disabled across restarts until the user opts in', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(first);
    expect(requireAgentProvider(await fetchAgents(dataDir, platform, port), 'codex')).toMatchObject({
      preference: 'disabled',
      observed: { state: 'WAITING_FOR_AGENT' },
    });
    await closeTrackedCore(first);

    // Codex appears after the first deployment: detection is reported, but
    // the preference stays disabled.
    const second = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(second);
    expect(requireAgentProvider(await fetchAgents(dataDir, platform, second.port), 'codex')).toMatchObject({
      preference: 'disabled',
      observed: { state: 'CONNECTING', reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' } },
    });
    await closeTrackedCore(second);

    // The user enables it once; later restarts keep the choice.
    const third = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(third);
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);
    const directBase = `http://127.0.0.1:${third.port}`;
    const agentsBefore = await fetchAgents(dataDir, platform, third.port);
    const registrationId = requireAgentProvider(agentsBefore, 'codex').agentRegistrationId;
    const toggle = await http(
      'POST',
      `${directBase}/api/v1/user-control/agents/preference`,
      {
        host: canonical.host,
        origin: canonical.origin,
        'x-sapilume-web-session': browserSession.sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': browserSession.csrf,
      },
      JSON.stringify({ agentRegistrationId: registrationId, preference: 'enabled' }),
    );
    expect(toggle.status).toBe(200);
    await closeTrackedCore(third);

    const fourth = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(fourth);
    expect(requireAgentProvider(await fetchAgents(dataDir, platform, fourth.port), 'codex')).toMatchObject({
      preference: 'enabled',
    });
  });
});
