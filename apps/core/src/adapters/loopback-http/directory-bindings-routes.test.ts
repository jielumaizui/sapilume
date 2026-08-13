import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';

const NOT_DETECTED_PROBE = {
  probeCodex: () => Promise.resolve({
    cli: { version: null, error: null },
    desktop: { version: null, error: null },
    ideExtensionDetected: false,
    ideExtensionError: null,
    codexInstallationId: null,
    codexInstallationIdError: null,
  }),
};

const PLUGIN_NOT_INSTALLED_PROBE = {
  probeCodexPlugin: () => Promise.resolve({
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

const tempDirectories: string[] = [];
const runningCores: RunningCore[] = [];

afterEach(async () => {
  while (runningCores.length > 0) await runningCores.pop()?.close();
  while (tempDirectories.length > 0) rmSync(tempDirectories.pop()!, { recursive: true, force: true });
});

interface HttpResult {
  status: number;
  body: string;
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

function http(input: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port: input.port,
      path: input.path,
      method: input.method ?? 'GET',
      headers: input.headers,
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    if (input.body !== undefined) request.write(input.body);
    request.end();
  });
}

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-directory-http-'));
  tempDirectories.push(dataDir);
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
    codexProbe: NOT_DETECTED_PROBE,
    codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
  });
  runningCores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ dataDir }, platform);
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
  const commandHeaders = {
    ...readHeaders,
    'content-type': 'application/json',
    'x-sapilume-csrf': session.csrfToken,
  };
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-directory-root-')));
  tempDirectories.push(root);
  return { core, readHeaders, commandHeaders, root };
}

describe('directory binding routes', () => {
  it('runs preview → bind → list → detail → scan → retire over the typed contract', async () => {
    const { core, readHeaders, commandHeaders, root } = await fixture();
    writeFileSync(join(root, 'a.md'), '# alpha\n');
    writeFileSync(join(root, 'notes.exe'), 'MZ synthetic');

    const unauthorized = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      headers: { host: new URL(core.url).host },
    });
    expect(unauthorized.status).toBe(401);
    expect(JSON.parse(unauthorized.body)).toEqual({ error: { code: 'WEB_SESSION_INVALID' } });

    const preview = await http({
      port: core.port,
      path: '/api/v1/directory-bindings/preview',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ rootPath: root }),
    });
    expect(preview.status).toBe(200);
    expect(JSON.parse(preview.body)).toMatchObject({
      rootPath: root,
      identityAvailable: true,
      existingBindingId: null,
      totalFiles: 2,
      supportedFiles: 1,
      unsupportedFiles: 1,
      oversizeFiles: 0,
      truncated: false,
    });
    // Preview is read-only: no binding exists afterwards.
    const emptyList = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      headers: readHeaders,
    });
    expect(JSON.parse(emptyList.body)).toEqual({ bindings: [] });

    const missing = await http({
      port: core.port,
      path: '/api/v1/directory-bindings/preview',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ rootPath: join(root, 'missing') }),
    });
    expect(missing.status).toBe(400);
    expect(JSON.parse(missing.body)).toEqual({ error: { code: 'DIRECTORY_BINDING_INVALID' } });

    const created = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ rootPath: root, confirm: true }),
    });
    expect(created.status).toBe(200);
    const createdBody = JSON.parse(created.body);
    expect(createdBody.binding).toMatchObject({
      rootPath: root,
      state: 'ACTIVE',
      scanGeneration: 1,
    });
    expect(createdBody.binding.grantPermissionId).toEqual(expect.any(String));
    expect(createdBody.scan).toMatchObject({ scanGeneration: 1, state: 'PENDING' });
    expect(
      createdBody.dataUses.find((overview: { useKind: string }) => overview.useKind === 'DIRECTORY_SYNC')
        .grants,
    ).toHaveLength(1);
    const bindingId = createdBody.binding.bindingId as string;

    // The MAINTENANCE lane drains the first scan; the read model reports it.
    let listed: { bindings: Array<{ latestScan: { state: string } | null }> } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await http({
        port: core.port,
        path: '/api/v1/directory-bindings',
        headers: readHeaders,
      });
      listed = JSON.parse(response.body);
      if (listed!.bindings[0]?.latestScan?.state === 'COMPLETED') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(listed!.bindings[0]).toMatchObject({
      rootPath: root,
      state: 'ACTIVE',
      latestScan: {
        state: 'COMPLETED',
        counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 1, gap: 0 },
      },
    });

    const detail = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}?limit=1`,
      headers: readHeaders,
    });
    const detailBody = JSON.parse(detail.body);
    expect(detailBody.binding.bindingId).toBe(bindingId);
    expect(detailBody.binding.activeSourceCount).toBe(1);
    expect(detailBody.totalEntries).toBe(2);
    expect(detailBody.entries).toHaveLength(1);
    expect(detailBody.nextCursor).toEqual(expect.any(String));
    const secondPage = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}?limit=1&cursor=${encodeURIComponent(detailBody.nextCursor)}`,
      headers: readHeaders,
    });
    const secondPageBody = JSON.parse(secondPage.body);
    expect(secondPageBody.entries).toHaveLength(1);
    expect(secondPageBody.totalEntries).toBe(2);
    expect(secondPageBody.nextCursor).toBeNull();
    const outcomes = [detailBody.entries[0].lastOutcome, secondPageBody.entries[0].lastOutcome].sort();
    expect(outcomes).toEqual(['NEW_COMMITTED', 'TERMINAL_UNSUPPORTED']);

    // GETs are pure reads: the observable owner facts stay byte-identical.
    const observedBefore = JSON.parse((await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}`,
      headers: readHeaders,
    })).body).binding;
    await http({ port: core.port, path: '/api/v1/directory-bindings', headers: readHeaders });
    await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}`,
      headers: readHeaders,
    });
    const observedAfter = JSON.parse((await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}`,
      headers: readHeaders,
    })).body).binding;
    expect(observedAfter).toEqual(observedBefore);

    const scanned = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/scans`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(scanned.status).toBe(200);
    expect(JSON.parse(scanned.body).scan).toMatchObject({ scanGeneration: 2, state: 'PENDING' });

    const retirePreview = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/retire`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: false }),
    });
    expect(JSON.parse(retirePreview.body)).toMatchObject({ executed: false, drainSourceCount: 1 });

    // The drain denominator moved since the preview: a new file was committed
    // by scan generation 3, so a confirm carrying the stale expectation is
    // rejected with the current count.
    writeFileSync(join(root, 'late.md'), '# late\n');
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await http({
        port: core.port,
        path: `/api/v1/directory-bindings/${bindingId}/scans`,
        method: 'POST',
        headers: commandHeaders,
        body: JSON.stringify({ confirm: true }),
      });
      expect(response.status).toBe(200);
      const current = JSON.parse((await http({
        port: core.port,
        path: `/api/v1/directory-bindings/${bindingId}`,
        headers: readHeaders,
      })).body).binding;
      if (
        current.latestScan !== null && current.latestScan.scanGeneration >= 3 &&
        current.latestScan.state === 'COMPLETED'
      ) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const drifted = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/retire`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true, expectedDrainSourceCount: 1 }),
    });
    expect(drifted.status).toBe(409);
    expect(JSON.parse(drifted.body)).toEqual({
      error: { code: 'DIRECTORY_RETIRE_DRIFT', details: { actualDrainSourceCount: 2 } },
    });

    // A running scan blocks retire until it settles.
    let retired: { executed: boolean; drainSourceCount: number } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await http({
        port: core.port,
        path: `/api/v1/directory-bindings/${bindingId}/retire`,
        method: 'POST',
        headers: commandHeaders,
        body: JSON.stringify({ confirm: true }),
      });
      retired = JSON.parse(response.body);
      if (retired!.executed) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(retired).toMatchObject({ executed: true, drainSourceCount: 2 });

    const finalList = await http({
      port: core.port,
      path: '/api/v1/directory-bindings',
      headers: readHeaders,
    });
    expect(JSON.parse(finalList.body).bindings[0]).toMatchObject({ state: 'RETIRED' });

    // Retire drained the Source through the deletion chain (owner truth).
    const sources = await http({
      port: core.port,
      path: '/api/v1/sources',
      headers: readHeaders,
    });
    const sourceRows = JSON.parse(sources.body).rows as Array<{
      sourceId: string;
      displayName: string | null;
      lifecycleState: string;
    }>;
    expect(sourceRows).toHaveLength(2);
    const alpha = sourceRows.find((row) => row.displayName === 'a.md')!;
    const sourceDetail = await http({
      port: core.port,
      path: `/api/v1/sources/${alpha.sourceId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(sourceDetail.body)).toMatchObject({ lifecycleState: 'CONTENT_REMOVED' });
    // The library projection follows within one maintenance pass.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const projected = await http({
      port: core.port,
      path: '/api/v1/sources',
      headers: readHeaders,
    });
    expect(
      (JSON.parse(projected.body).rows as Array<{ lifecycleState: string }>)
        .map((row) => row.lifecycleState),
    ).toEqual(['CONTENT_REMOVED', 'CONTENT_REMOVED']);

    const rejectedScan = await http({
      port: core.port,
      path: `/api/v1/directory-bindings/${bindingId}/scans`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(rejectedScan.status).toBe(409);
    expect(JSON.parse(rejectedScan.body)).toEqual({ error: { code: 'DIRECTORY_BINDING_SUSPENDED' } });

    const unknown = await http({
      port: core.port,
      path: '/api/v1/directory-bindings/binding-missing',
      headers: readHeaders,
    });
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.body)).toEqual({ error: { code: 'DIRECTORY_BINDING_UNKNOWN' } });
  }, 20_000);
});
