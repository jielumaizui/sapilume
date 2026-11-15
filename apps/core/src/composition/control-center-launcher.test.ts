import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakePlatformAdapter, type SecureCredentialStore } from '../platform/platform-adapter.js';
import { openControlCenter } from './control-center-launcher.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';

class CountingCredentialStore implements SecureCredentialStore {
  readCount = 0;

  read(): Promise<string | null> {
    this.readCount += 1;
    return Promise.resolve('credential-that-must-not-leave-keychain');
  }

  create(): Promise<void> {
    return Promise.resolve();
  }

  delete(): Promise<void> {
    return Promise.resolve();
  }
}

async function withControlCenterTestServer(
  prefix: string,
  handle: (request: IncomingMessage, response: ServerResponse) => void,
  body: (fixture: { dataDir: string; server: Server; port: number }) => Promise<void>,
): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  const server = createServer(handle);
  let listening = false;
  let primaryFailure: unknown;
  let primaryFailed = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        listening = true;
        resolve();
      });
    });
    await body({ dataDir, server, port: (server.address() as AddressInfo).port });
  } catch (error) {
    primaryFailed = true;
    primaryFailure = error;
  } finally {
    const cleanupFailures: unknown[] = [];
    try {
      server.closeAllConnections();
    } catch (error) {
      cleanupFailures.push(error);
    }
    if (listening) {
      try {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }
    if (primaryFailed) {
      if (cleanupFailures.length > 0) throw new AggregateError([primaryFailure, ...cleanupFailures], 'Control Center test server cleanup failed');
      throw primaryFailure;
    }
    if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures, 'Control Center test server cleanup failed');
  }
}

describe('Control Center launcher runtime identity', () => {
  it.each([false, true])('binds the open ticket to its health socket (health closes: %s)', async (closeHealth) => {
    const requests: { path: string; socket: unknown; credential: string | string[] | undefined }[] = [];
    let canonicalUrl = '';
    await withControlCenterTestServer(
      'sapilume-open-socket-',
      (request, response) => {
        request.resume();
        requests.push({ path: request.url!, socket: request.socket, credential: request.headers['x-sapilume-bootstrap'] });
        response.writeHead(200, { 'content-type': 'application/json', ...(closeHealth ? { connection: 'close' } : {}) });
        response.end(
          JSON.stringify(
            request.url === '/health/live'
              ? { status: 'ok', runtimeId: 'descriptor-runtime' }
              : { openUrl: `${canonicalUrl}#sapilume-bootstrap=isolated-ticket` },
          ),
        );
      },
      async ({ dataDir, port, server }) => {
        let connections = 0;
        server.on('connection', () => {
          connections += 1;
        });
        canonicalUrl = `http://sapilume-installation-1-${port}.localhost:${port}/`;
        new ControlCenterRuntimeFiles(dataDir).publish({
          runtimeId: 'descriptor-runtime',
          installationId: 'installation-1',
          bootstrapCredentialAccount: 'bootstrap-account-1',
          pid: process.pid,
          port,
          canonicalUrl,
          startedAtMs: Date.now(),
        });
        const credentials = new CountingCredentialStore();
        const platform = new FakePlatformAdapter(dataDir, credentials);
        if (closeHealth) {
          await expect(openControlCenter({ runtimeRoot: dataDir }, platform)).rejects.toBeInstanceOf(Error);
          expect(requests.map(({ path }) => path)).toEqual(['/health/live']);
          expect(platform.openedUrls).toEqual([]);
          expect(credentials.readCount).toBe(0);
        } else {
          await expect(openControlCenter({ runtimeRoot: dataDir }, platform)).resolves.toEqual({
            canonicalUrl,
            openUrl: `${canonicalUrl}#sapilume-bootstrap=isolated-ticket`,
          });
          expect(requests.map(({ path }) => path)).toEqual(['/health/live', '/api/v1/session/open-ticket']);
          expect(requests[0]!.socket).toBe(requests[1]!.socket);
          expect(requests[1]!.credential).toBe('credential-that-must-not-leave-keychain');
          expect(credentials.readCount).toBe(1);
          expect(platform.openedUrls).toEqual([`${canonicalUrl}#sapilume-bootstrap=isolated-ticket`]);
        }
        expect(requests[0]!.credential).toBeUndefined();
        expect(connections).toBe(1);
      },
    );
  });

  it('does not read or send the bearer to a process that reused a stale port', async () => {
    const receivedBootstrapHeaders: Array<string | string[] | undefined> = [];
    await withControlCenterTestServer(
      'sapilume-open-identity-',
      (request, response) => {
        receivedBootstrapHeaders.push(request.headers['x-sapilume-bootstrap']);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: 'unrelated-runtime' }));
      },
      async ({ dataDir, port }) => {
        new ControlCenterRuntimeFiles(dataDir).publish({
          runtimeId: 'descriptor-runtime',
          installationId: 'installation-1',
          bootstrapCredentialAccount: 'bootstrap-account-1',
          pid: process.pid,
          port,
          canonicalUrl: `http://sapilume-installation-1-${port}.localhost:${port}/`,
          startedAtMs: Date.now(),
        });
        const credentials = new CountingCredentialStore();
        const platform = new FakePlatformAdapter(dataDir, credentials);

        await expect(openControlCenter({ runtimeRoot: dataDir }, platform)).rejects.toMatchObject({
          code: 'CONTROL_CENTER_RUNTIME_IDENTITY_MISMATCH',
        });
        expect(credentials.readCount).toBe(0);
        expect(receivedBootstrapHeaders).toEqual([undefined]);
        expect(platform.openedUrls).toEqual([]);
      },
    );
  });

  it.each([
    { slowPath: '/health/live', expectedCredentialReads: 0 },
    { slowPath: '/api/v1/session/open-ticket', expectedCredentialReads: 1 },
  ])(
    'enforces a wall-clock deadline while $slowPath keeps dribbling bytes',
    async ({ slowPath, expectedCredentialReads }) => {
      await withControlCenterTestServer(
        'sapilume-open-deadline-',
        (request, response) => {
          if (request.url === slowPath) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.write('{"incomplete":');
            const keepAlive = setInterval(() => response.write(' '), 100);
            response.on('close', () => clearInterval(keepAlive));
            return;
          }
          if (request.url === '/health/live') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ status: 'ok', runtimeId: 'descriptor-runtime' }));
            return;
          }
          response.writeHead(404).end();
        },
        async ({ dataDir, port }) => {
          new ControlCenterRuntimeFiles(dataDir).publish({
            runtimeId: 'descriptor-runtime',
            installationId: 'installation-1',
            bootstrapCredentialAccount: 'bootstrap-account-1',
            pid: process.pid,
            port,
            canonicalUrl: `http://sapilume-installation-1-${port}.localhost:${port}/`,
            startedAtMs: Date.now(),
          });
          const credentials = new CountingCredentialStore();
          const platform = new FakePlatformAdapter(dataDir, credentials);

          await expect(openControlCenter({ runtimeRoot: dataDir }, platform)).rejects.toMatchObject({
            code: 'CONTROL_CENTER_CORE_UNAVAILABLE',
          });
          expect(credentials.readCount).toBe(expectedCredentialReads);
          expect(platform.openedUrls).toEqual([]);
        },
      );
    },
    6_000,
  );
});

it.each([-1, 0, 1])('retains the exact 16KiB launcher response limit (%i byte offset)', async (offset) => {
  let canonicalUrl = '';
  await withControlCenterTestServer(
    'sapilume-open-limit-',
    (request, response) => {
      request.resume();
      const body =
        request.url === '/health/live'
          ? JSON.stringify({ status: 'ok', runtimeId: 'limit-runtime' })
          : JSON.stringify({ openUrl: `${canonicalUrl}#sapilume-bootstrap=synthetic-ticket` }).padEnd(16 * 1024 + offset, ' ');
      response.end(body);
    },
    async ({ dataDir, port }) => {
      canonicalUrl = `http://sapilume-installation-1-${port}.localhost:${port}/`;
      new ControlCenterRuntimeFiles(dataDir).publish({
        runtimeId: 'limit-runtime',
        installationId: 'installation-1',
        bootstrapCredentialAccount: 'synthetic-account',
        pid: process.pid,
        port,
        canonicalUrl,
        startedAtMs: Date.now(),
      });
      const credentials = new CountingCredentialStore();
      const platform = new FakePlatformAdapter(dataDir, credentials);
      if (offset > 0) {
        await expect(openControlCenter({ runtimeRoot: dataDir }, platform)).rejects.toMatchObject({ code: 'CONTROL_CENTER_OPEN_TICKET_RESPONSE_INVALID' });
        expect(platform.openedUrls).toEqual([]);
      } else {
        await expect(openControlCenter({ runtimeRoot: dataDir }, platform)).resolves.toMatchObject({
          openUrl: `${canonicalUrl}#sapilume-bootstrap=synthetic-ticket`,
        });
        expect(platform.openedUrls).toHaveLength(1);
      }
      expect(credentials.readCount).toBe(1);
    },
  );
});
