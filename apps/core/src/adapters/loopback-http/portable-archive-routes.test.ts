import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

const temporaryDirectories: string[] = [];
const runningCores: RunningCore[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of runningCores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of temporaryDirectories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'portable archive HTTP fixture cleanup failed');
});

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-portable-http-'));
  temporaryDirectories.push(dataDir);
  const uiDir = join(dataDir, 'ui');
  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  runningCores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
  const bootstrapped = await http({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: {
      host: canonical.host,
      origin: canonical.origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ticket }),
  });
  expect(bootstrapped.status).toBe(200);
  const session = JSON.parse(bootstrapped.body) as { sessionToken: string; csrfToken: string };
  const readHeaders = {
    host: canonical.host,
    origin: canonical.origin,
    'x-sapilume-web-session': session.sessionToken,
  };
  const destinationDir = mkdtempSync(join(tmpdir(), 'sapilume-portable-destination-'));
  temporaryDirectories.push(destinationDir);
  return {
    core,
    readHeaders,
    commandHeaders: {
      ...readHeaders,
      'content-type': 'application/json',
      'x-sapilume-csrf': session.csrfToken,
    },
    destinationPath: join(destinationDir, 'archive.sappa'),
  };
}

async function postJson(
  core: RunningCore,
  headers: Record<string, string>,
  path: string,
  body: unknown = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await http({
    port: core.port,
    path,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, json: JSON.parse(response.body) };
}

async function terminalStatus(core: RunningCore, headers: Record<string, string>, operationId: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await http({
      port: core.port,
      path: `/api/v1/portable-archives/${operationId}`,
      headers,
    });
    const status = (JSON.parse(response.body) as { status: Record<string, unknown> }).status;
    if (!['ENCRYPTING', 'VERIFYING', 'PUBLISH_INTENT', 'PUBLISHING', 'CLEANUP_PENDING'].includes(String(status.state))) {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('portable archive did not reach a terminal state');
}

describe('portable archive routes', () => {
  it('reads the authenticated current receipt without creating a preview or restarting an operation', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const read = () => http({ port: core.port, path: '/api/v1/portable-archives/current', headers: readHeaders });
    const anonymous = await http({ port: core.port, path: '/api/v1/portable-archives/current', headers: { host: new URL(core.url).host } });
    expect(anonymous.status).toBe(401);
    const empty = await read();
    expect(empty.status).toBe(200);
    expect(JSON.parse(empty.body)).toEqual({ status: null });
    const other = await fixture();
    const wrongSession = await http({
      port: core.port,
      path: '/api/v1/portable-archives/current',
      headers: { ...readHeaders, 'x-sapilume-web-session': other.readHeaders['x-sapilume-web-session'] },
    });
    expect(wrongSession.status).toBe(401);
    const preview = await postJson(core, commandHeaders, '/api/v1/portable-archives/preview');
    expect(preview.status).toBe(200);
    const cut = preview.json.preview as { operationId: string; cutDigest: string; totalItems: number; totalBytes: number };
    const current = await read();
    expect(current.status).toBe(200);
    expect(JSON.parse(current.body)).toMatchObject({
      status: { operationId: cut.operationId, cutDigest: cut.cutDigest, totalItems: cut.totalItems, totalBytes: cut.totalBytes, state: 'CUT_READY' },
    });
    const byId = await http({ port: core.port, path: `/api/v1/portable-archives/${cut.operationId}`, headers: readHeaders });
    expect(current.body).toBe(byId.body);
    expect((await read()).body).toBe(current.body);
    const isolated = await http({ port: other.core.port, path: '/api/v1/portable-archives/current', headers: other.readHeaders });
    expect(isolated.status).toBe(200);
    expect(JSON.parse(isolated.body)).toEqual({ status: null });
    const injected = await http({ port: core.port, path: '/api/v1/portable-archives/current?userId=foreign-user', headers: readHeaders });
    expect(injected.body).toBe(current.body);
    const cancelled = await postJson(core, commandHeaders, `/api/v1/portable-archives/${cut.operationId}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(JSON.parse((await read()).body)).toMatchObject({ status: { operationId: cut.operationId, state: 'CANCELLED' } });
    const next = await postJson(core, commandHeaders, '/api/v1/portable-archives/preview');
    expect(next.status).toBe(200);
    const nextCut = next.json.preview as { operationId: string };
    expect(nextCut.operationId).not.toBe(cut.operationId);
    expect(JSON.parse((await read()).body)).toMatchObject({ status: { operationId: nextCut.operationId, state: 'CUT_READY' } });
  });

  it('binds preview, confirmation, progress and receipt to one durable operation', async () => {
    const { core, readHeaders, commandHeaders, destinationPath } = await fixture();
    const anonymous = await http({
      port: core.port,
      path: '/api/v1/portable-archives/da6b3888-10ec-429e-8587-da9184ca26e1',
      headers: { host: new URL(core.url).host },
    });
    expect(anonymous.status).toBe(401);

    const noCsrf = Object.fromEntries(Object.entries(commandHeaders).filter(([name]) => name !== 'x-sapilume-csrf'));
    expect((await postJson(core, noCsrf, '/api/v1/portable-archives/preview')).status).toBe(403);

    const preview = await postJson(core, commandHeaders, '/api/v1/portable-archives/preview');
    expect(preview.status).toBe(200);
    expect(preview.json.preview).toMatchObject({
      format: 'SAPPA01',
      formatVersion: 1,
      totalItems: 2,
      owners: [
        { ownerId: 'user-control', recordCount: 1 },
        { ownerId: 'data-lifecycle', recordCount: 1 },
        { ownerId: 'source-evidence', recordCount: 0 },
        { ownerId: 'cognition', recordCount: 0 },
      ],
      exclusions: { credentials: 'EXCLUDED', derivedState: 'REBUILD' },
    });
    const operationId = (preview.json.preview as { operationId: string }).operationId;

    const started = await postJson(core, commandHeaders, `/api/v1/portable-archives/${operationId}/start`, {
      passphrase: 'a valid portable passphrase',
      destinationPath,
    });
    expect(started.status).toBe(200);
    expect(started.json.status).toMatchObject({ operationId, state: 'ENCRYPTING' });

    const terminal = await terminalStatus(core, readHeaders, operationId);
    expect(terminal.failureCode).toBeNull();
    expect(terminal).toMatchObject({
      state: 'COMPLETED',
      archive: { bytes: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
      cleanupState: 'RELEASED',
    });
    expect(existsSync(destinationPath)).toBe(true);
    expect(readFileSync(destinationPath).subarray(0, 8).toString('ascii')).toBe('SAPPA01\0');

    const notCancellable = await postJson(core, commandHeaders, `/api/v1/portable-archives/${operationId}/cancel`);
    expect(notCancellable).toEqual({ status: 409, json: { error: { code: 'PORTABLE_ARCHIVE_NOT_CANCELLABLE' } } });
  });

  it('rejects an invalid passphrase before an operation can enter encryption or create a destination artifact', async () => {
    const { core, readHeaders, commandHeaders, destinationPath } = await fixture();
    const preview = await postJson(core, commandHeaders, '/api/v1/portable-archives/preview');
    const operationId = (preview.json.preview as { operationId: string }).operationId;

    expect(
      await postJson(core, commandHeaders, `/api/v1/portable-archives/${operationId}/start`, {
        passphrase: 'short',
        destinationPath,
      }),
    ).toEqual({ status: 400, json: { error: { code: 'PORTABLE_ARCHIVE_COMMAND_INVALID' } } });
    const status = await http({
      port: core.port,
      path: `/api/v1/portable-archives/${operationId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(status.body)).toMatchObject({
      status: { state: 'CUT_READY', cleanupState: 'PENDING', archive: null },
    });
    expect(existsSync(destinationPath)).toBe(false);
  });

  it('does not expose restore activation without the installation lifecycle owner', async () => {
    const { core, commandHeaders, destinationPath } = await fixture();
    expect(
      await postJson(core, commandHeaders, '/api/v1/portable-restores/preview', {
        archivePath: destinationPath,
        passphrase: 'a valid portable passphrase',
      }),
    ).toEqual({ status: 409, json: { error: { code: 'PORTABLE_RESTORE_LIFECYCLE_REQUIRED' } } });
  });
});
