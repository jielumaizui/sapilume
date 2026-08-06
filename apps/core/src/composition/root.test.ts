import { createServer as createTcpServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapCredentialAccount } from '@sapilume/contracts/credential-account';
import {
  FakePlatformAdapter,
  InMemorySecureCredentialStore,
  type SecureCredentialStore,
} from '../platform/platform-adapter.js';
import { executeOpenCommand } from '../main.js';
import { BACKUP_KEY_SERVICE } from './backup-archive.js';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { ActivityLog } from '../support/activity-log.js';
import { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import {
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
  CONNECTOR_BOOTSTRAP_SERVICE,
} from './control-center-credential.js';
import { openControlCenter } from './control-center-launcher.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { defaultMigrationsDir } from './paths.js';
import {
  ControlCenterPortConflict,
  ControlCenterPortInvalid,
  startCore,
  type RunningCore,
} from './root.js';

const NOT_DETECTED_PROBE = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};

const PLUGIN_NOT_INSTALLED_PROBE = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
};

const tempDirs: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-core-'));
  tempDirs.push(dir);
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function occupyPort(port: number): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.listen(port, '127.0.0.1', () => {
      resolve(
        () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      );
    });
    server.on('error', reject);
  });
}

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function http(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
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
  const opened = await openControlCenter({ dataDir }, platform);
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
  it('auto-opens the Control Center exactly once and keeps the stable port across restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port });
    running.push(first);
    expect(platform.openedUrls).toHaveLength(1);
    expect(new URL(platform.openedUrls[0] as string).origin).toBe(new URL(first.url).origin);
    expect(new URL(platform.openedUrls[0] as string).hash).toMatch(/^#sapilume-bootstrap=/);
    await first.close();
    running.pop();

    const second = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform });
    running.push(second);
    expect(second.port).toBe(port);
    expect(platform.openedUrls).toHaveLength(1);
  });

  it('routes first auto-open through the same SecureCredentialStore launcher path', async () => {
    const dataDir = makeDataDir();
    const reads: Array<{ service: string; account: string }> = [];
    const scopedAccount = bootstrapCredentialAccount(dataDir);
    const credentials: SecureCredentialStore = {
      read: (service, account) => {
        reads.push({ service, account });
        const scopedControlReads = reads.filter(
          (entry) =>
            entry.service === CONTROL_CENTER_BOOTSTRAP_SERVICE &&
            entry.account === scopedAccount,
        ).length;
        return Promise.resolve(scopedControlReads === 1 ? 'A'.repeat(43) : 'B'.repeat(43));
      },
      create: () => Promise.reject(new Error('unexpected create')),
      delete: () => Promise.resolve(),
    };
    const platform = new FakePlatformAdapter(dataDir, credentials);

    await expect(
      startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: await freePort() }),
    ).rejects.toMatchObject({ code: 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_REJECTED' });
    expect(
      reads.filter(
        (entry) =>
          entry.service === CONTROL_CENTER_BOOTSTRAP_SERVICE &&
          entry.account === scopedAccount,
      ),
    ).toHaveLength(2);
    expect(platform.openedUrls).toEqual([]);
  });

  it('persists an explicitly changed canonical port for later restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const originalPort = await freePort();
    const changedPort = await freePort();

    const first = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: originalPort, autoOpen: false });
    await first.close();

    const changed = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: changedPort, autoOpen: false });
    expect(changed.port).toBe(changedPort);
    await changed.close();

    const restarted = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, autoOpen: false });
    running.push(restarted);
    expect(restarted.port).toBe(changedPort);
  });

  it('fails with a typed conflict when the persisted port is occupied', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port });
    await first.close();

    const release = await occupyPort(port);
    await expect(startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform })).rejects.toThrow(ControlCenterPortConflict);
    await release();
  });

  it('rejects a second core for the same data directory', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const firstPort = await freePort();
    const secondPort = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: firstPort,
      autoOpen: false,
    });
    running.push(first);

    await expect(
      startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: secondPort, autoOpen: false }),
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
    running.push(second);
    expect(second.port).toBe(port);
    // The first close committed all successful resource steps. A retry only
    // revisits the failed runtime cleanup and must not close the new core.
    await expect(first.close()).resolves.toBeUndefined();
    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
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
    running.push(recovered);
    expect(recovered.port).toBeGreaterThan(0);
  });

  it('releases the instance lock when SQLite cannot be opened', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const databasePath = join(dataDir, 'sapilume.db');
    mkdirSync(databasePath);

    await expect(startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, autoOpen: false })).rejects.toThrow();
    rmSync(databasePath, { recursive: true, force: true });

    const recovered = await startCore({
      codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(recovered);
    expect(recovered.port).toBeGreaterThan(0);
  });

  it('establishes installation identity before a slow catalog probe can expose background failures', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    let signalProbeStarted: (() => void) | null = null;
    const probeStarted = new Promise<void>((resolveStarted) => {
      signalProbeStarted = resolveStarted;
    });
    let releaseProbe: (
      value: Awaited<ReturnType<typeof NOT_DETECTED_PROBE.probeCodex>>,
    ) => void = () => {
      throw new Error('probe release was not initialized');
    };
    const delayedProbeResult = new Promise<
      Awaited<ReturnType<typeof NOT_DETECTED_PROBE.probeCodex>>
    >((resolveProbe) => {
      releaseProbe = resolveProbe;
    });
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
    await probeStarted;

    const observer = openDatabase(join(dataDir, 'sapilume.db'), 5000);
    let issue: { code: string; object_key: string; detail: string } | undefined;
    try {
      // The initial owner pass has completed before syncCatalog. Breaking its
      // queue now forces the interval reporter to run while the probe awaits.
      observer.run('DROP TABLE lag_connector_inbox');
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
    } finally {
      releaseProbe(await NOT_DETECTED_PROBE.probeCodex());
      observer.close();
    }

    const core = await starting;
    running.push(core);
    expect(issue).toMatchObject({
      code: 'BACKGROUND_WORK_FAILED',
      object_key: 'owner-work-capture',
    });
    expect(issue?.detail).not.toContain('initialization');
  });

  it(
    'projects an exhausted deletion owner as a durable terminal failure instead of retrying forever',
    async () => {
      const dataDir = makeDataDir();
      const platform = new FakePlatformAdapter(dataDir);
      const databasePath = join(dataDir, 'sapilume.db');
      const seed = openDatabase(databasePath, 5000);
      runMigrations(seed, defaultMigrationsDir);
      const targetKey = [
        'turn-terminal-owner',
        'registration-terminal-owner',
        'installation-terminal-owner',
        'session-terminal-owner',
        'native-turn-terminal-owner',
        'project-terminal-owner',
      ].join('\u0000');
      seed.run(
        `INSERT INTO dl_deletion_generations
           (target_type, target_key, generation, updated_at_ms)
         VALUES ('source', ?, 1, 1)`,
        targetKey,
      );
      seed.run(
        `INSERT INTO dl_deletion_tombstones
           (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
         VALUES ('tombstone-terminal-owner', 'source', ?, 1, 0, 1)`,
        targetKey,
      );
      seed.run(
        `INSERT INTO dl_lifecycle_operations
           (operation_id, operation_kind, target_identity_kind, target_type, target_key,
            source_id, turn_id, agent_registration_id,
            connector_installation_id, native_session_id, native_turn_id, project_id,
            deletion_generation, source_generation, status, created_at_ms)
         VALUES ('operation-terminal-owner', 'DELETE_SOURCE', 'TURN_SCOPED', 'source', ?,
                 NULL, 'turn-terminal-owner',
                 'registration-terminal-owner', 'installation-terminal-owner',
                 'session-terminal-owner', 'native-turn-terminal-owner',
                 'project-terminal-owner', 1, 0, 'pending', 1)`,
        targetKey,
      );
      seed.run(
        `INSERT INTO dl_lifecycle_participant_results
           (operation_id, participant_name, participant_order, status,
            attempts, next_retry_at_ms)
         VALUES ('operation-terminal-owner', 'retired-owner', 0, 'pending', 0, 1)`,
      );
      seed.close();

      const core = await startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: await freePort(),
        autoOpen: false,
      });
      running.push(core);
      const observer = openDatabase(databasePath, 5000);
      let operation: { status: string } | undefined;
      const deadline = Date.now() + 7_000;
      while (Date.now() < deadline) {
        operation = observer.get<{ status: string }>(
          "SELECT status FROM dl_lifecycle_operations WHERE operation_id = 'operation-terminal-owner'",
        );
        if (operation?.status === 'failed') {
          break;
        }
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
      }

      expect(operation).toEqual({ status: 'failed' });
      expect(
        observer.get<{ status: string; attempts: number; next_retry_at_ms: number | null }>(
          `SELECT status, attempts, next_retry_at_ms
           FROM dl_lifecycle_participant_results
           WHERE operation_id = 'operation-terminal-owner' AND participant_name = 'retired-owner'`,
        ),
      ).toEqual({ status: 'failed', attempts: 5, next_retry_at_ms: null });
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
      observer.close();
      await core.close();
      running.pop();

      // Needs Attention is a projection. If it is lost, the failed owner row
      // recreates it at the next boot instead of relying on the callback gap.
      const withoutProjection = openDatabase(databasePath, 5000);
      withoutProjection.run(
        "DELETE FROM app_needs_attention WHERE code = 'SOURCE_DELETION_FAILED'",
      );
      withoutProjection.close();
      const restarted = await startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: core.port,
        autoOpen: false,
      });
      running.push(restarted);
      const afterRestart = openDatabase(databasePath, 5000);
      expect(
        afterRestart.get<{ code: string; object_key: string }>(
          `SELECT code, object_key FROM app_needs_attention
           WHERE code = 'SOURCE_DELETION_FAILED' AND object_key = 'source-deletion'`,
        ),
      ).toEqual({ code: 'SOURCE_DELETION_FAILED', object_key: 'source-deletion' });
      afterRestart.close();
    },
    12_000,
  );

  it('stores the long-lived bootstrap credential only in SecureCredentialStore', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const credentialPath = join(dataDir, 'control-center.bootstrap');

    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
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
      await platform.credentials.read(
        CONTROL_CENTER_BOOTSTRAP_SERVICE,
        (runtime as { bootstrapCredentialAccount: string }).bootstrapCredentialAccount,
      ),
    ).toEqual(expect.any(String));
  });

  it('deletes an exact legacy plaintext credential without importing its value', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const legacyCredentialPath = join(dataDir, 'control-center.bootstrap');
    const legacySecret = 'legacy-secret-that-must-never-be-imported';
    writeFileSync(legacyCredentialPath, legacySecret, { mode: 0o600 });

    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const runtime = new ControlCenterRuntimeFiles(dataDir).read();

    expect(existsSync(legacyCredentialPath)).toBe(false);
    expect(
      await platform.credentials.read(
        CONTROL_CENTER_BOOTSTRAP_SERVICE,
        (runtime as { bootstrapCredentialAccount: string }).bootstrapCredentialAccount,
      ),
    ).not.toBe(legacySecret);
  });

  it('unlinks an exact legacy symlink without touching its target', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const target = join(dataDir, 'protected-target');
    const legacyCredentialPath = join(dataDir, 'control-center.bootstrap');
    writeFileSync(target, 'keep-me');
    symlinkSync(target, legacyCredentialPath);

    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);

    expect(existsSync(legacyCredentialPath)).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('keep-me');
  });

  it('fails on an abnormal legacy path and removes a newly-created credential', async () => {
    const dataDir = makeDataDir();
    mkdirSync(join(dataDir, 'control-center.bootstrap'));
    const memory = new InMemorySecureCredentialStore();
    let createdAccount: string | null = null;
    let deletedAccount: string | null = null;
    const credentials: SecureCredentialStore = {
      read: (service, account) => memory.read(service, account),
      create: async (service, account, secret) => {
        createdAccount = account;
        await memory.create(service, account, secret);
      },
      delete: async (service, account) => {
        deletedAccount = account;
        await memory.delete(service, account);
      },
    };
    const platform = new FakePlatformAdapter(dataDir, credentials);

    await expect(
      startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: await freePort(), autoOpen: false }),
    ).rejects.toThrow('LEGACY_BOOTSTRAP_CREDENTIAL_UNSAFE_TYPE');

    expect(createdAccount).not.toBeNull();
    expect(deletedAccount).toBe(createdAccount);
    if (createdAccount === null) {
      throw new Error('credential was not created');
    }
    expect(
      await memory.read(
        CONTROL_CENTER_BOOTSTRAP_SERVICE,
        createdAccount,
      ),
    ).toBeNull();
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
      errors: [
        expect.any(ControlCenterPortInvalid),
        expect.any(Error),
        expect.any(Error),
      ],
    });
    expect(deleteAttempts).toEqual([
      CONTROL_CENTER_BOOTSTRAP_SERVICE,
      CONNECTOR_BOOTSTRAP_SERVICE,
    ]);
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
    running.push(core);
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
    const backupPath = join(dataDir, 'before-online-restore.sapbk');
    const backup = await http(
      'POST',
      `${base}/api/v1/backup/create`,
      writeHeaders,
      JSON.stringify({ destinationPath: backupPath }),
    );
    expect(backup.status).toBe(200);

    const pause = credentials.pauseNextBackupRead();
    const restoring = http(
      'POST',
      `${base}/api/v1/backup/restore`,
      writeHeaders,
      JSON.stringify({ path: backupPath }),
    );
    await pause.started;

    let lateMutationSettled = false;
    const lateMutation = http(
      'POST',
      `${base}/api/v1/user-control/projects`,
      writeHeaders,
      JSON.stringify({ name: 'After restore started' }),
    ).then((response) => {
      lateMutationSettled = true;
      return response;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(lateMutationSettled).toBe(false);

    pause.release();
    expect((await restoring).status).toBe(200);
    expect((await lateMutation).status).toBe(200);
    const session = await http('GET', `${base}/api/v1/session`, {
      host: canonical.host,
      'x-sapilume-web-session': browser.sessionToken,
    });
    expect(session.status).toBe(200);
    expect(
      (JSON.parse(session.body) as { projects: Array<{ name: string }> }).projects,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'After restore started' }),
      ]),
    );
  });

  it('recovers explicit browser sessions and UserControl state across core restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port });
    running.push(first);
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
    await first.close();
    running.pop();

    const second = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform });
    running.push(second);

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
    const core = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port });
    running.push(core);

    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    expect(JSON.parse(live.body)).toMatchObject({ status: 'ok', runtimeId: expect.any(String) });
  });

  it('keeps the SQLite handle private to the core composition', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const core = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port, autoOpen: false });
    running.push(core);

    expect(core).not.toHaveProperty('db');
  });

  it('opens the Control Center without opening SQLite in the launcher process', async () => {
    const dataDir = makeDataDir();
    const systemCredentials = new InMemorySecureCredentialStore();
    const corePlatform = new FakePlatformAdapter(dataDir, systemCredentials);
    const launcherPlatform = new FakePlatformAdapter(dataDir, systemCredentials);
    const port = await freePort();
    const core = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform: corePlatform, port, autoOpen: false });
    running.push(core);

    renameSync(join(dataDir, 'sapilume.db'), join(dataDir, 'sapilume.db.held-by-core'));
    const opened = await executeOpenCommand(
      { dataDir, noOpen: false, confirmReintroduceOldData: false },
      launcherPlatform,
    );

    expect(opened.canonicalUrl).toBe(core.url);
    expect(launcherPlatform.openedUrls).toEqual([opened.openUrl]);
    expect(new URL(opened.openUrl).hash).toMatch(/^#sapilume-bootstrap=/);
  });

  it('reports a rejected Keychain credential instead of disguising it as an offline core', async () => {
    const dataDir = makeDataDir();
    const corePlatform = new FakePlatformAdapter(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: corePlatform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const runtime = new ControlCenterRuntimeFiles(dataDir).read();
    if (!runtime) {
      throw new Error('missing runtime descriptor');
    }
    const wrongCredentials = new InMemorySecureCredentialStore();
    await wrongCredentials.create(
      CONTROL_CENTER_BOOTSTRAP_SERVICE,
      runtime.bootstrapCredentialAccount,
      'wrong-credential-that-is-long-enough',
    );
    const launcherPlatform = new FakePlatformAdapter(dataDir, wrongCredentials);

    await expect(
      executeOpenCommand({ dataDir, noOpen: false, confirmReintroduceOldData: false }, launcherPlatform),
    ).rejects.toMatchObject({ code: 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_REJECTED' });
  });

  it('rejects invalid explicit ports instead of persisting them', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await expect(startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: 0 })).rejects.toThrow(
      ControlCenterPortInvalid,
    );
    await expect(startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: Number('abc') })).rejects.toThrow(
      ControlCenterPortInvalid,
    );
    await expect(startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: 70000 })).rejects.toThrow(
      ControlCenterPortInvalid,
    );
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

    const first = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform: throwing, port });
    running.push(first);
    expect(throwing.openedUrls).toHaveLength(1);
    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    await first.close();
    running.pop();

    const healthy = new FakePlatformAdapter(dataDir);
    const second = await startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform: healthy });
    running.push(second);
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

  async function fetchAgents(
    dataDir: string,
    platform: FakePlatformAdapter,
    port: number,
  ): Promise<Array<Record<string, unknown>>> {
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);
    const response = await http('GET', `http://127.0.0.1:${port}/api/v1/session`, {
      host: canonical.host,
      'x-sapilume-web-session': browserSession.sessionToken,
    });
    expect(response.status).toBe(200);
    return (JSON.parse(response.body) as { agents: Array<Record<string, unknown>> }).agents;
  }

  it('enables a detected compatible Codex only at the first deployment sync', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const core = await startCore({
      codexProbe: DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    running.push(core);

    const agents = await fetchAgents(dataDir, platform, port);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      agentType: 'codex',
      preference: 'enabled',
      observed: { state: 'CONNECTING', reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED' },
    });
  });

  it('keeps a later-detected Codex disabled across restarts until the user opts in', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    running.push(first);
    expect((await fetchAgents(dataDir, platform, port))[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'WAITING_FOR_AGENT' },
    });
    await first.close();
    running.pop();

    // Codex appears after the first deployment: detection is reported, but
    // the preference stays disabled.
    const second = await startCore({ codexProbe: DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform });
    running.push(second);
    expect((await fetchAgents(dataDir, platform, second.port))[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'CONNECTING', reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED' },
    });
    await second.close();
    running.pop();

    // The user enables it once; later restarts keep the choice.
    const third = await startCore({ codexProbe: DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform });
    running.push(third);
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);
    const directBase = `http://127.0.0.1:${third.port}`;
    const agentsBefore = await fetchAgents(dataDir, platform, third.port);
    const registrationId = agentsBefore[0]?.['agentRegistrationId'] as string;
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
    await third.close();
    running.pop();

    const fourth = await startCore({ codexProbe: DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform });
    running.push(fourth);
    expect((await fetchAgents(dataDir, platform, fourth.port))[0]).toMatchObject({
      preference: 'enabled',
    });
  });
});
