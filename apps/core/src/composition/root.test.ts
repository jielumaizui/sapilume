import { createServer as createTcpServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { openControlCenter } from '../main.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import {
  ControlCenterPortConflict,
  ControlCenterPortInvalid,
  startCore,
  type RunningCore,
} from './root.js';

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

async function bootstrapBrowserSession(dataDir: string): Promise<{
  canonicalUrl: string;
  cookie: string;
  csrf: string;
}> {
  const files = new ControlCenterRuntimeFiles(dataDir);
  const runtime = files.read();
  const credential = files.readBootstrapCredential();
  if (!runtime || !credential) {
    throw new Error('missing test runtime');
  }
  const canonical = new URL(runtime.canonicalUrl);
  const directBase = `http://127.0.0.1:${runtime.port}`;
  const ticketResponse = await http('POST', `${directBase}/api/v1/session/open-ticket`, {
    host: canonical.host,
    'x-sapilume-bootstrap': credential,
    'content-length': '0',
  });
  const openUrl = new URL((JSON.parse(ticketResponse.body) as { openUrl: string }).openUrl);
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
  const setCookie = bootstrap.headers['set-cookie'];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0] as string;
  return {
    canonicalUrl: runtime.canonicalUrl,
    cookie,
    csrf: (JSON.parse(bootstrap.body) as { csrfToken: string }).csrfToken,
  };
}

describe('core lifecycle', () => {
  it('auto-opens the Control Center exactly once and keeps the stable port across restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ dataDir, platform, port });
    running.push(first);
    expect(platform.openedUrls).toHaveLength(1);
    expect(new URL(platform.openedUrls[0] as string).origin).toBe(new URL(first.url).origin);
    expect(new URL(platform.openedUrls[0] as string).hash).toMatch(/^#sapilume-bootstrap=/);
    await first.close();
    running.pop();

    const second = await startCore({ dataDir, platform });
    running.push(second);
    expect(second.port).toBe(port);
    expect(platform.openedUrls).toHaveLength(1);
  });

  it('persists an explicitly changed canonical port for later restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const originalPort = await freePort();
    const changedPort = await freePort();

    const first = await startCore({ dataDir, platform, port: originalPort, autoOpen: false });
    await first.close();

    const changed = await startCore({ dataDir, platform, port: changedPort, autoOpen: false });
    expect(changed.port).toBe(changedPort);
    await changed.close();

    const restarted = await startCore({ dataDir, platform, autoOpen: false });
    running.push(restarted);
    expect(restarted.port).toBe(changedPort);
  });

  it('fails with a typed conflict when the persisted port is occupied', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ dataDir, platform, port });
    await first.close();

    const release = await occupyPort(port);
    await expect(startCore({ dataDir, platform })).rejects.toThrow(ControlCenterPortConflict);
    await release();
  });

  it('rejects a second core for the same data directory', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const firstPort = await freePort();
    const secondPort = await freePort();

    const first = await startCore({
      dataDir,
      platform,
      port: firstPort,
      autoOpen: false,
    });
    running.push(first);

    await expect(
      startCore({ dataDir, platform, port: secondPort, autoOpen: false }),
    ).rejects.toMatchObject({ code: 'CORE_ALREADY_RUNNING' });

    const live = await http('GET', `http://127.0.0.1:${firstPort}/health/live`);
    expect(live.status).toBe(200);
  });

  it('releases the instance lock when SQLite cannot be opened', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const databasePath = join(dataDir, 'sapilume.db');
    mkdirSync(databasePath);

    await expect(startCore({ dataDir, platform, autoOpen: false })).rejects.toThrow();
    rmSync(databasePath, { recursive: true, force: true });

    const recovered = await startCore({
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(recovered);
    expect(recovered.port).toBeGreaterThan(0);
  });

  it('reasserts owner-only permissions on the bootstrap credential', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const credentialPath = join(dataDir, 'control-center.bootstrap');

    const first = await startCore({
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    await first.close();
    chmodSync(credentialPath, 0o644);

    const restarted = await startCore({
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    running.push(restarted);
    expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
  });

  it('recovers browser session cookies and preferences across core restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ dataDir, platform, port });
    running.push(first);
    const base = `http://127.0.0.1:${port}`;
    const browserSession = await bootstrapBrowserSession(dataDir);
    const canonical = new URL(browserSession.canonicalUrl);

    const setLocale = await http(
      'POST',
      `${base}/api/v1/user-control/locale`,
      {
        host: canonical.host,
        origin: canonical.origin,
        cookie: browserSession.cookie,
        'content-type': 'application/json',
        'x-sapilume-csrf': browserSession.csrf,
      },
      JSON.stringify({ locale: 'en' }),
    );
    expect(setLocale.status).toBe(200);
    await first.close();
    running.pop();

    const second = await startCore({ dataDir, platform });
    running.push(second);

    const recovered = await http('GET', `${base}/api/v1/session`, {
      host: canonical.host,
      cookie: browserSession.cookie,
    });
    expect(recovered.status).toBe(200);
    const state = JSON.parse(recovered.body) as {
      preferences: { locale: string | null; onboardingCompleted: boolean };
    };
    expect(state.preferences.locale).toBe('en');
  });

  it('serves liveness without installation details', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const core = await startCore({ dataDir, platform, port });
    running.push(core);

    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    expect(JSON.parse(live.body)).toEqual({ status: 'ok' });
  });

  it('keeps the SQLite handle private to the core composition', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const core = await startCore({ dataDir, platform, port, autoOpen: false });
    running.push(core);

    expect(core).not.toHaveProperty('db');
  });

  it('opens the Control Center without opening SQLite in the launcher process', async () => {
    const dataDir = makeDataDir();
    const corePlatform = new FakePlatformAdapter(dataDir);
    const launcherPlatform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const core = await startCore({ dataDir, platform: corePlatform, port, autoOpen: false });
    running.push(core);

    renameSync(join(dataDir, 'sapilume.db'), join(dataDir, 'sapilume.db.held-by-core'));
    const opened = await openControlCenter({ dataDir }, launcherPlatform);

    expect(opened.canonicalUrl).toBe(core.url);
    expect(launcherPlatform.openedUrls).toEqual([opened.openUrl]);
    expect(new URL(opened.openUrl).hash).toMatch(/^#sapilume-bootstrap=/);
  });

  it('rejects invalid explicit ports instead of persisting them', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await expect(startCore({ dataDir, platform, port: 0 })).rejects.toThrow(
      ControlCenterPortInvalid,
    );
    await expect(startCore({ dataDir, platform, port: Number('abc') })).rejects.toThrow(
      ControlCenterPortInvalid,
    );
    await expect(startCore({ dataDir, platform, port: 70000 })).rejects.toThrow(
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

    const first = await startCore({ dataDir, platform: throwing, port });
    running.push(first);
    expect(throwing.openedUrls).toHaveLength(1);
    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    await first.close();
    running.pop();

    const healthy = new FakePlatformAdapter(dataDir);
    const second = await startCore({ dataDir, platform: healthy });
    running.push(second);
    expect(healthy.openedUrls).toHaveLength(1);
    expect(new URL(healthy.openedUrls[0] as string).origin).toBe(new URL(second.url).origin);
    expect(new URL(healthy.openedUrls[0] as string).hash).toMatch(/^#sapilume-bootstrap=/);
  });
});
