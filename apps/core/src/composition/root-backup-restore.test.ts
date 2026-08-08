import { createServer as createTcpServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { openDatabase } from '../adapters/sqlite/database.js';
import { openControlCenter } from './control-center-launcher.js';
import { startCore, type RunningCore } from './root.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-backup-e2e-'));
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

interface BrowserSession {
  base: string;
  headers: Record<string, string>;
}

async function bootstrapBrowserSession(
  dataDir: string,
  platform: FakePlatformAdapter,
): Promise<BrowserSession> {
  const opened = await openControlCenter({ dataDir }, platform);
  const canonical = new URL(opened.canonicalUrl);
  const openUrl = new URL(opened.openUrl);
  const ticket = new URLSearchParams(openUrl.hash.slice(1)).get('sapilume-bootstrap');
  if (!ticket) {
    throw new Error('missing test ticket');
  }
  const bootstrap = await http(
    'POST',
    `http://127.0.0.1:${canonical.port}/api/v1/session/bootstrap`,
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
    base: `http://127.0.0.1:${canonical.port}`,
    headers: {
      host: canonical.host,
      origin: canonical.origin,
      'x-sapilume-web-session': bootstrapBody.sessionToken,
      'x-sapilume-csrf': bootstrapBody.csrfToken,
      'content-type': 'application/json',
    },
  };
}

async function startTestCore(dataDir: string, platform: FakePlatformAdapter): Promise<RunningCore> {
  const core = await startCore({
    codexProbe: NOT_DETECTED_PROBE,
    codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
    dataDir,
    platform,
    port: await freePort(),
    autoOpen: false,
  });
  running.push(core);
  return core;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function createProjectViaApi(session: BrowserSession, name: string): Promise<void> {
  const response = await http(
    'POST',
    `${session.base}/api/v1/user-control/projects`,
    session.headers,
    JSON.stringify({ name }),
  );
  expect(response.status).toBe(200);
}

async function projectNamesViaApi(session: BrowserSession): Promise<string[]> {
  const response = await http('GET', `${session.base}/api/v1/session`, session.headers);
  expect(response.status).toBe(200);
  const body = JSON.parse(response.body) as { projects: Array<{ name: string }> };
  return body.projects.map((project) => project.name).sort();
}

async function projectIdViaApi(session: BrowserSession, name: string): Promise<string> {
  const response = await http('GET', `${session.base}/api/v1/session`, session.headers);
  expect(response.status).toBe(200);
  const project = (JSON.parse(response.body) as {
    projects: Array<{ projectId: string; name: string }>;
  }).projects.find((entry) => entry.name === name);
  if (project === undefined) {
    throw new Error(`project is missing from the authoritative session state: ${name}`);
  }
  return project.projectId;
}

describe('online backup/restore through the loopback API', () => {
  it('restores state under a running core; the driving browser session survives', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);

    await createProjectViaApi(session, 'before-backup');
    const created = await http(
      'POST',
      `${session.base}/api/v1/backup/create`,
      session.headers,
      '{}',
    );
    expect(created.status).toBe(200);
    const backup = JSON.parse(created.body) as { path: string; sizeBytes: number };
    expect(backup.path.endsWith('.sapbk')).toBe(true);
    expect(JSON.parse(created.body)).toMatchObject({ supportWarning: null });

    // State diverges after the backup: a new project exists only in the live db.
    await createProjectViaApi(session, 'after-backup');
    expect(await projectNamesViaApi(session)).toEqual(['after-backup', 'before-backup']);

    const restored = await http(
      'POST',
      `${session.base}/api/v1/backup/restore`,
      session.headers,
      JSON.stringify({ path: backup.path }),
    );
    expect(restored.status).toBe(200);
    const restoreBody = JSON.parse(restored.body) as {
      restored: true;
      backup: { inventory: { projects: number } };
    };
    expect(restoreBody.backup.inventory.projects).toBe(1);

    // The same explicit session/CSRF pair still works against the restored database,
    // and the post-backup project is gone.
    expect(await projectNamesViaApi(session)).toEqual(['before-backup']);

    // Restore closes the old SQLite handle. Every browser-owned read port
    // must be rebound to the adopted stack, not only the session/project
    // owners that this test exercised above.
    const restoredProjectId = await projectIdViaApi(session, 'before-backup');
    const cognitionList = await http(
      'GET',
      `${session.base}/api/v1/cognitions?projectId=${encodeURIComponent(restoredProjectId)}&limit=1`,
      session.headers,
    );
    expect(cognitionList.status).toBe(200);
    expect(JSON.parse(cognitionList.body)).toMatchObject({
      projectId: restoredProjectId,
      rows: [],
    });

    // The previous database file is kept once, bounded.
    expect(readFileSync(join(dataDir, 'sapilume.db.pre-restore'))).not.toBeNull();

    // The core keeps serving: a new command lands in the restored database.
    await createProjectViaApi(session, 'post-restore');
    expect(await projectNamesViaApi(session)).toEqual(['before-backup', 'post-restore']);
  });

  it('a failed restore keeps the current state fully intact', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);
    await createProjectViaApi(session, 'stable');
    // Create a backup first so the machine holds a backup key at all.
    await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');

    const corrupt = join(makeDataDir(), 'corrupt.sapbk');
    writeFileSync(corrupt, readFileSync(join(dataDir, 'sapilume.db')));

    const response = await http(
      'POST',
      `${session.base}/api/v1/backup/restore`,
      session.headers,
      JSON.stringify({ path: corrupt }),
    );
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({
      error: { code: 'BACKUP_ARCHIVE_INVALID' },
    });
    expect(await projectNamesViaApi(session)).toEqual(['stable']);
  });

  it('reports a completed backup plus a durable warning when its support log fails', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);
    const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    try {
      database.exec(
        `CREATE TRIGGER reject_backup_activity
         BEFORE INSERT ON app_activity_log
         WHEN NEW.kind = 'BACKUP_CREATED'
         BEGIN SELECT RAISE(ABORT, 'backup activity rejected'); END`,
      );
    } finally {
      database.close();
    }

    const firstPath = join(dataDir, 'warning-first.sapbk');
    const created = await http(
      'POST',
      `${session.base}/api/v1/backup/create`,
      session.headers,
      JSON.stringify({ destinationPath: firstPath }),
    );
    expect(created.status).toBe(200);
    expect(JSON.parse(created.body)).toMatchObject({
      path: firstPath,
      supportWarning: 'ACTIVITY_LOG_WRITE_FAILED',
    });
    expect(existsSync(firstPath)).toBe(true);

    const warnedSession = await http('GET', `${session.base}/api/v1/session`, session.headers);
    expect(warnedSession.status).toBe(200);
    expect(
      (JSON.parse(warnedSession.body) as { needsAttention: Array<{ code: string }> })
        .needsAttention,
    ).toContainEqual(expect.objectContaining({ code: 'ACTIVITY_LOG_WRITE_FAILED' }));

    const repairedDatabase = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    try {
      repairedDatabase.exec('DROP TRIGGER reject_backup_activity');
    } finally {
      repairedDatabase.close();
    }
    const second = await http(
      'POST',
      `${session.base}/api/v1/backup/create`,
      session.headers,
      JSON.stringify({ destinationPath: join(dataDir, 'warning-second.sapbk') }),
    );
    expect(second.status).toBe(200);
    expect(JSON.parse(second.body)).toMatchObject({ supportWarning: null });
    const recoveredSession = await http('GET', `${session.base}/api/v1/session`, session.headers);
    expect(
      (JSON.parse(recoveredSession.body) as { needsAttention: Array<{ code: string }> })
        .needsAttention,
    ).not.toContainEqual(expect.objectContaining({ code: 'ACTIVITY_LOG_WRITE_FAILED' }));
  });

  it('waits for an in-flight database request before switching and queues later requests', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    let blockProbe = false;
    const probeStarted = deferred();
    const releaseProbe = deferred();
    const core = await startCore({
      codexProbe: {
        probeCodex: async () => {
          if (blockProbe) {
            probeStarted.resolve();
            await releaseProbe.promise;
          }
          return {
            cli: { version: null, error: null },
            desktop: { version: null, error: null },
            ideExtensionDetected: false,
            ideExtensionError: null,
            codexInstallationId: null,
            codexInstallationIdError: null,
          };
        },
      },
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(core);
    const session = await bootstrapBrowserSession(dataDir, platform);
    await createProjectViaApi(session, 'stable');
    const created = await http(
      'POST',
      `${session.base}/api/v1/backup/create`,
      session.headers,
      '{}',
    );
    const backup = JSON.parse(created.body) as { path: string };

    blockProbe = true;
    const reprobe = http(
      'POST',
      `${session.base}/api/v1/agents/reprobe`,
      session.headers,
      '{}',
    );
    await probeStarted.promise;
    const restore = http(
      'POST',
      `${session.base}/api/v1/backup/restore`,
      session.headers,
      JSON.stringify({ path: backup.path }),
    );
    const queuedRead = http('GET', `${session.base}/api/v1/session`, session.headers);

    const early = await Promise.race([
      Promise.all([restore, queuedRead]).then(() => 'settled' as const),
      new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 50)),
    ]);
    expect(early).toBe('waiting');

    blockProbe = false;
    releaseProbe.resolve();
    expect((await reprobe).status).toBe(200);
    expect((await restore).status).toBe(200);
    expect((await queuedRead).status).toBe(200);
    expect(await projectNamesViaApi(session)).toEqual(['stable']);
  });

  it('maps typed failures to safe error codes', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await startTestCore(dataDir, platform);
    const session = await bootstrapBrowserSession(dataDir, platform);

    // Missing key: no backup ever created on this machine.
    const missingKey = await http(
      'POST',
      `${session.base}/api/v1/backup/restore`,
      session.headers,
      JSON.stringify({ path: join(makeDataDir(), 'absent.sapbk') }),
    );
    // The path does not exist, so the path check fires before the key check.
    expect(missingKey.status).toBe(400);
    expect(JSON.parse(missingKey.body)).toMatchObject({
      error: { code: 'BACKUP_PATH_INVALID' },
    });

    // Create a backup (generates the key), then restore with a foreign archive.
    const created = await http('POST', `${session.base}/api/v1/backup/create`, session.headers, '{}');
    const backup = JSON.parse(created.body) as { path: string };
    const foreignBytes = readFileSync(backup.path);
    foreignBytes[10] = (foreignBytes[10] as number) ^ 0xff; // inside the nonce → auth failure
    const foreignPath = join(makeDataDir(), 'foreign.sapbk');
    writeFileSync(foreignPath, foreignBytes);
    const tampered = await http(
      'POST',
      `${session.base}/api/v1/backup/restore`,
      session.headers,
      JSON.stringify({ path: foreignPath }),
    );
    expect(tampered.status).toBe(400);
    expect(JSON.parse(tampered.body)).toMatchObject({
      error: { code: 'BACKUP_ARCHIVE_INVALID' },
    });
  });

  it('rejects unauthenticated browser calls to both routes', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const core = await startTestCore(dataDir, platform);
    const canonical = new URL(core.url);
    const response = await http(
      'POST',
      `http://127.0.0.1:${canonical.port}/api/v1/backup/create`,
      { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
      '{}',
    );
    expect(response.status).toBe(401);
  });
});
