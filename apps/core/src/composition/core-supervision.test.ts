import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { RuntimeFileCoreSupervision } from './installer.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-core-supervision-'));
  tempDirs.push(dir);
  return dir;
}

describe('RuntimeFileCoreSupervision', () => {
  it('does not mistake an arbitrary local HTTP 200 for the managed Core', async () => {
    const dir = makeDir();
    let payload: unknown = { status: 'ok', service: 'unrelated' };
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const port = (server.address() as AddressInfo).port;
      new ControlCenterRuntimeFiles(dir).publish({
        runtimeId: 'runtime-reused-port',
        installationId: 'installation-reused-port',
        bootstrapCredentialAccount: 'bootstrap-account-reused-port',
        pid: process.pid,
        port,
        canonicalUrl: `http://sapilume-installation-reused-port-${port}.localhost:${port}/`,
        startedAtMs: Date.now(),
      });
      const supervision = new RuntimeFileCoreSupervision(dir);

      await expect(supervision.healthyCorePid()).resolves.toBeNull();
      payload = { status: 'ok', runtimeId: 'unrelated-runtime' };
      await expect(supervision.healthyCorePid()).resolves.toBeNull();
      payload = { status: 'ok', runtimeId: 'runtime-reused-port' };
      await expect(supervision.healthyCorePid()).resolves.toBe(process.pid);
    } finally {
      await new Promise<void>((resolveClose, rejectClose) =>
        server.close((error) => (error ? rejectClose(error) : resolveClose())),
      );
    }
  });

  it('treats a descriptor with a dead pid as down and clears the stale file', async () => {
    const dir = makeDir();
    const files = new ControlCenterRuntimeFiles(dir);
    files.publish({
      runtimeId: 'runtime-dead',
      installationId: 'installation-dead',
      bootstrapCredentialAccount: 'bootstrap-account-dead',
      pid: 16_777_200,
      port: 1,
      canonicalUrl: 'http://sapilume-installation-dead-1.localhost:1/',
      startedAtMs: Date.now(),
    });
    const supervision = new RuntimeFileCoreSupervision(dir);
    await supervision.waitUntilDown(16_777_200);
    expect(files.read()).toBeNull();
  });

  it('does not call a live but unhealthy pid down', async () => {
    const dir = makeDir();
    const files = new ControlCenterRuntimeFiles(dir);
    files.publish({
      runtimeId: 'runtime-hung',
      installationId: 'installation-hung',
      bootstrapCredentialAccount: 'bootstrap-account-hung',
      pid: process.pid,
      port: 1,
      canonicalUrl: 'http://sapilume-installation-hung-1.localhost:1/',
      startedAtMs: Date.now(),
    });
    const supervision = new RuntimeFileCoreSupervision(dir, {
      startTimeoutMs: 50,
      stopTimeoutMs: 50,
      pollIntervalMs: 5,
    });
    await expect(supervision.liveRuntime()).resolves.toMatchObject({ pid: process.pid });
    await expect(supervision.healthyRuntime()).resolves.toBeNull();
    await expect(supervision.waitUntilDown(process.pid)).rejects.toThrow(/did not stop/);
    expect(files.read()).not.toBeNull();
  });
});
