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
import {
  FakePlatformAdapter,
  InMemorySecureCredentialStore,
  type SecureCredentialStore,
} from '../platform/platform-adapter.js';
import { executeOpenCommand } from '../main.js';
import { CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { openControlCenter } from './control-center-launcher.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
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
      codexInstallationId: null,
    }),
};

const PLUGIN_NOT_INSTALLED_PROBE = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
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

async function bootstrapBrowserSession(
  dataDir: string,
  platform: FakePlatformAdapter,
): Promise<{
  canonicalUrl: string;
  cookie: string;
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
  const setCookie = bootstrap.headers['set-cookie'];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0] as string;
  return {
    canonicalUrl: opened.canonicalUrl,
    cookie,
    csrf: (JSON.parse(bootstrap.body) as { csrfToken: string }).csrfToken,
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
    let reads = 0;
    const credentials: SecureCredentialStore = {
      read: () => {
        reads += 1;
        return Promise.resolve(reads === 1 ? 'A'.repeat(43) : 'B'.repeat(43));
      },
      create: () => Promise.reject(new Error('unexpected create')),
      delete: () => Promise.resolve(),
    };
    const platform = new FakePlatformAdapter(dataDir, credentials);

    await expect(
      startCore({ codexProbe: NOT_DETECTED_PROBE, codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE, dataDir, platform, port: await freePort() }),
    ).rejects.toMatchObject({ code: 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_REJECTED' });
    expect(reads).toBe(3);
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
    const runtime = new ControlCenterRuntimeFiles(dataDir).read();

    expect(existsSync(credentialPath)).toBe(false);
    expect(runtime).toMatchObject({ installationId: expect.any(String) });
    expect(
      await platform.credentials.read(
        CONTROL_CENTER_BOOTSTRAP_SERVICE,
        (runtime as { installationId: string }).installationId,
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
        (runtime as { installationId: string }).installationId,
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

  it('recovers browser session cookies and UserControl state across core restarts', async () => {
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
        cookie: browserSession.cookie,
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
      cookie: browserSession.cookie,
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
    expect(JSON.parse(live.body)).toEqual({ status: 'ok' });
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
      runtime.installationId,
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
        codexInstallationId: 'codex-installation-1',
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
      cookie: browserSession.cookie,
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
        cookie: browserSession.cookie,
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
