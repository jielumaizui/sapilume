import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { buildControlCenterServer, NonLoopbackBindRejected } from './server.js';
import type { ControlCenterServerOptions } from './server-dependencies.js';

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
  while (tempDirectories.length > 0) {
    rmSync(tempDirectories.pop()!, { recursive: true, force: true });
  }
});

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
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
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    if (input.body !== undefined) request.write(input.body);
    request.end();
  });
}

function expectBrowserIsolationHeaders(result: HttpResult): void {
  expect(result.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(result.headers['content-security-policy']).toContain("script-src 'self'");
  expect(result.headers['x-content-type-options']).toBe('nosniff');
  expect(result.headers['referrer-policy']).toBe('no-referrer');
  expect(result.headers['x-frame-options']).toBe('DENY');
}

function makeFixture(): { dataDir: string; uiDir: string; platform: FakePlatformAdapter } {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-http-security-'));
  tempDirectories.push(dataDir);
  const uiDir = join(dataDir, 'ui');
  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  writeFileSync(join(uiDir, 'assets', 'app.js'), 'globalThis.sapilume = true;');
  const outside = join(dataDir, 'outside.txt');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(uiDir, 'assets', 'outside.txt'));
  return { dataDir, uiDir, platform: new FakePlatformAdapter(dataDir) };
}

async function bootstrapSession(input: {
  dataDir: string;
  platform: FakePlatformAdapter;
  port: number;
  canonicalHost: string;
  canonicalOrigin: string;
}): Promise<{ sessionToken: string; csrfToken: string }> {
  const opened = await openControlCenter({ dataDir: input.dataDir }, input.platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
  const response = await http({
    port: input.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: {
      host: input.canonicalHost,
      origin: input.canonicalOrigin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ticket }),
  });
  expect(response.status).toBe(200);
  return JSON.parse(response.body) as { sessionToken: string; csrfToken: string };
}

describe('Control Center loopback HTTP boundary', () => {
  it('rejects a non-loopback bind before constructing transport state', () => {
    expect(() => buildControlCenterServer({
      host: '0.0.0.0',
    } as ControlCenterServerOptions)).toThrow(NonLoopbackBindRejected);
  });

  it('enforces Host, static containment, browser isolation and immutable asset policy', async () => {
    const fixture = makeFixture();
    const core = await startCore({
      dataDir: fixture.dataDir,
      uiDir: fixture.uiDir,
      platform: fixture.platform,
      port: await freePort(),
      autoOpen: false,
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
    });
    runningCores.push(core);
    const canonical = new URL(core.url);

    const rejectedHost = await http({
      port: core.port,
      path: '/',
      headers: { host: `attacker.invalid:${core.port}`, accept: 'text/html' },
    });
    expect(rejectedHost.status).toBe(403);
    expect(JSON.parse(rejectedHost.body)).toEqual({ error: { code: 'HOST_NOT_ALLOWED' } });
    expectBrowserIsolationHeaders(rejectedHost);

    const document = await http({
      port: core.port,
      path: '/',
      headers: { host: canonical.host, accept: 'text/html' },
    });
    expect(document.status).toBe(200);
    expect(document.body).toContain('<title>Sapilume</title>');
    expectBrowserIsolationHeaders(document);

    const asset = await http({
      port: core.port,
      path: '/assets/app.js',
      headers: { host: canonical.host },
    });
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expectBrowserIsolationHeaders(asset);

    for (const path of [
      '/assets/outside.txt',
      '/assets/%252e%252e%252foutside.txt',
      '/api/not-a-page',
    ]) {
      const result = await http({
        port: core.port,
        path,
        headers: { host: canonical.host, accept: 'text/html' },
      });
      expect(result.status, path).toBe(404);
      expect(result.body, path).not.toContain('outside');
      expect(result.body, path).not.toContain('<title>Sapilume</title>');
      expectBrowserIsolationHeaders(result);
    }
  });

  it('requires exact Origin, session and CSRF and rejects legacy Project fields at the HTTP seam', async () => {
    const fixture = makeFixture();
    const core = await startCore({
      dataDir: fixture.dataDir,
      uiDir: fixture.uiDir,
      platform: fixture.platform,
      port: await freePort(),
      autoOpen: false,
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
    });
    runningCores.push(core);
    const canonical = new URL(core.url);
    const jsonHeaders = { host: canonical.host, 'content-type': 'application/json' };
    const localeBody = JSON.stringify({ locale: 'zh' });

    const noOrigin = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: jsonHeaders,
      body: localeBody,
    });
    expect(noOrigin.status).toBe(403);
    expect(JSON.parse(noOrigin.body)).toEqual({ error: { code: 'ORIGIN_NOT_ALLOWED' } });

    const noSession = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: { ...jsonHeaders, origin: canonical.origin },
      body: localeBody,
    });
    expect(noSession.status).toBe(401);
    expect(JSON.parse(noSession.body)).toEqual({ error: { code: 'WEB_SESSION_INVALID' } });

    const session = await bootstrapSession({
      dataDir: fixture.dataDir,
      platform: fixture.platform,
      port: core.port,
      canonicalHost: canonical.host,
      canonicalOrigin: canonical.origin,
    });
    const sessionHeaders = {
      ...jsonHeaders,
      origin: canonical.origin,
      'x-sapilume-web-session': session.sessionToken,
    };
    const noCsrf = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: sessionHeaders,
      body: localeBody,
    });
    expect(noCsrf.status).toBe(403);
    expect(JSON.parse(noCsrf.body)).toEqual({ error: { code: 'CSRF_TOKEN_MISMATCH' } });

    const authorizedHeaders = { ...sessionHeaders, 'x-sapilume-csrf': session.csrfToken };
    const changed = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: authorizedHeaders,
      body: localeBody,
    });
    expect(changed.status).toBe(200);
    expect(JSON.parse(changed.body)).toMatchObject({ userControl: { locale: 'zh' } });

    const legacyProjectCommand = await http({
      port: core.port,
      path: '/api/v1/data-use-grants',
      method: 'POST',
      headers: authorizedHeaders,
      body: JSON.stringify({
        useKind: 'CONTEXT_DELIVERY',
        agentRegistrationId: null,
        projectId: 'legacy-project',
      }),
    });
    expect(legacyProjectCommand.status).toBe(400);
    expect(JSON.parse(legacyProjectCommand.body)).toEqual({
      error: { code: 'DATA_USE_COMMAND_INVALID' },
    });
    expectBrowserIsolationHeaders(legacyProjectCommand);
  });
});
