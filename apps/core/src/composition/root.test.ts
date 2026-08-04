import { createServer as createTcpServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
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

describe('core lifecycle', () => {
  it('auto-opens the Control Center exactly once and keeps the stable port across restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ dataDir, platform, port });
    running.push(first);
    expect(platform.openedUrls).toEqual([`http://127.0.0.1:${port}/`]);
    await first.close();
    running.pop();

    const second = await startCore({ dataDir, platform });
    running.push(second);
    expect(second.port).toBe(port);
    expect(platform.openedUrls).toHaveLength(1);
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

  it('recovers browser session cookies and preferences across core restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({ dataDir, platform, port });
    running.push(first);
    const base = `http://127.0.0.1:${port}`;

    const bootstrap = await http('GET', `${base}/api/v1/session`);
    expect(bootstrap.status).toBe(200);
    const setCookie = bootstrap.headers['set-cookie'];
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0] as string;
    const csrf = (JSON.parse(bootstrap.body) as { csrfToken: string }).csrfToken;

    const setLocale = await http(
      'POST',
      `${base}/api/v1/user-control/locale`,
      { cookie, 'content-type': 'application/json', 'x-sapilume-csrf': csrf },
      JSON.stringify({ locale: 'en' }),
    );
    expect(setLocale.status).toBe(200);
    await first.close();
    running.pop();

    const second = await startCore({ dataDir, platform });
    running.push(second);

    const recovered = await http('GET', `${base}/api/v1/session`, { cookie });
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
    expect(healthy.openedUrls).toEqual([`http://127.0.0.1:${port}/`]);
  });
});
