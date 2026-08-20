import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FakePlatformAdapter,
  type SecureCredentialStore,
} from '../platform/platform-adapter.js';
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

describe('Control Center launcher runtime identity', () => {
  it('does not read or send the bearer to a process that reused a stale port', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-open-identity-'));
    const receivedBootstrapHeaders: Array<string | string[] | undefined> = [];
    const server = createServer((request, response) => {
      receivedBootstrapHeaders.push(request.headers['x-sapilume-bootstrap']);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', runtimeId: 'unrelated-runtime' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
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
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { slowPath: '/health/live', expectedCredentialReads: 0 },
    { slowPath: '/api/v1/session/open-ticket', expectedCredentialReads: 1 },
  ])(
    'enforces a wall-clock deadline while $slowPath keeps dribbling bytes',
    async ({ slowPath, expectedCredentialReads }) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-open-deadline-'));
      let port = 0;
      const server = createServer((request, response) => {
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
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        port = (server.address() as AddressInfo).port;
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
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
    6_000,
  );
});
