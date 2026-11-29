import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKUP_KEY_SERVICE } from '../composition/backup-archive.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from '../composition/control-center-credential.js';
import { openControlCenter } from '../composition/control-center-launcher.js';
import { ControlCenterPortInvalid } from '../composition/control-center-port-selection.js';
import { ControlCenterRuntimeFiles } from '../composition/control-center-runtime.js';
import { type RunningCore, type StartCoreOptions, startCore as startProductionCore } from '../composition/root.js';
import type { AgentListEntry } from '../gateway/local-agent-gateway/agent-connection-contract.js';
import { SUPPORTED_AGENT_CATALOG } from '../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore, type SecureCredentialStore } from '../platform/platform-adapter.js';
import { freePort, loopbackUrlHttp as http, NOT_DETECTED_PROBE, PLUGIN_NOT_INSTALLED_PROBE, requireAgentProvider } from './core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from './isolated-agent-probes.mjs';

function startCore(options: StartCoreOptions = {}): Promise<RunningCore> {
  return startProductionCore({
    ...ISOLATED_AGENT_PROBES,
    ...options,
  });
}

const tempDirs: string[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of tempDirs.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'core lifecycle fixture cleanup failed');
  }
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-core-'));
  tempDirs.push(dir);
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(dir, true);
  return dir;
}

function trackCore(core: RunningCore): RunningCore {
  running.push(core);
  return core;
}

async function closeTrackedCore(core: RunningCore): Promise<void> {
  await core.close();
  const index = running.indexOf(core);
  if (index >= 0) running.splice(index, 1);
}

class PausableBackupCredentialStore implements SecureCredentialStore {
  private readonly memory = new InMemorySecureCredentialStore();
  private pausedRead: {
    started: () => void;
    release: Promise<void>;
  } | null = null;

  pauseNextBackupRead(): { started: Promise<void>; release: () => void } {
    let markStarted: () => void = () => {};
    let releaseRead: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    this.pausedRead = { started: markStarted, release };
    return { started, release: releaseRead };
  }

  async read(service: string, account: string): Promise<string | null> {
    if (service === BACKUP_KEY_SERVICE && this.pausedRead !== null) {
      const pause = this.pausedRead;
      this.pausedRead = null;
      pause.started();
      await pause.release;
    }
    return this.memory.read(service, account);
  }

  create(service: string, account: string, secret: string): Promise<void> {
    return this.memory.create(service, account, secret);
  }

  delete(service: string, account: string): Promise<void> {
    return this.memory.delete(service, account);
  }
}

async function bootstrapBrowserSession(
  dataDir: string,
  platform: FakePlatformAdapter,
): Promise<{
  canonicalUrl: string;
  sessionToken: string;
  csrf: string;
}> {
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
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
  if (bootstrap.status !== 200) {
    throw new Error(`browser bootstrap failed (${bootstrap.status}): ${bootstrap.body}`);
  }
  const bootstrapBody = JSON.parse(bootstrap.body) as {
    sessionToken: string;
    csrfToken: string;
  };
  return {
    canonicalUrl: opened.canonicalUrl,
    sessionToken: bootstrapBody.sessionToken,
    csrf: bootstrapBody.csrfToken,
  };
}

describe('core lifecycle credential and recovery', () => {
  it('stores the long-lived bootstrap credential only in SecureCredentialStore', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const credentialPath = join(dataDir, 'control-center.bootstrap');

    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(core);
    const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
    const runtime = runtimeFiles.read();

    expect(existsSync(credentialPath)).toBe(false);
    expect(runtime).toMatchObject({ installationId: expect.any(String) });
    expect(runtimeFiles.readInstallationIdentity()).toBe(runtime?.installationId);
    expect(runtimeFiles.listCredentialAccounts()).toEqual(
      expect.arrayContaining([
        {
          service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
          account: runtime?.bootstrapCredentialAccount,
        },
        {
          service: CONNECTOR_BOOTSTRAP_SERVICE,
          account: runtime?.bootstrapCredentialAccount,
        },
      ]),
    );
    expect(
      await platform.credentials.read(CONTROL_CENTER_BOOTSTRAP_SERVICE, (runtime as { bootstrapCredentialAccount: string }).bootstrapCredentialAccount),
    ).toEqual(expect.any(String));
  });

  it('attempts cleanup of every newly-created credential before reporting startup failure', async () => {
    const dataDir = makeDataDir();
    const memory = new InMemorySecureCredentialStore();
    const deleteAttempts: string[] = [];
    const credentials: SecureCredentialStore = {
      read: (service, account) => memory.read(service, account),
      create: (service, account, secret) => memory.create(service, account, secret),
      delete: (service) => {
        deleteAttempts.push(service);
        return Promise.reject(new Error(`delete failed: ${service}`));
      },
    };

    const result = startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: new FakePlatformAdapter(dataDir, credentials),
      port: 0,
      autoOpen: false,
    });

    await expect(result).rejects.toMatchObject({
      errors: [expect.any(ControlCenterPortInvalid), expect.any(Error), expect.any(Error)],
    });
    expect(deleteAttempts).toEqual([CONTROL_CENTER_BOOTSTRAP_SERVICE, CONNECTOR_BOOTSTRAP_SERVICE]);
  });

  it('holds new mutations outside the whole online restore, including staging', async () => {
    const dataDir = makeDataDir();
    const credentials = new PausableBackupCredentialStore();
    const platform = new FakePlatformAdapter(dataDir, credentials);
    const port = await freePort();
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(core);
    const browser = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browser.canonicalUrl);
    const base = `http://127.0.0.1:${port}`;
    const writeHeaders = {
      host: canonical.host,
      origin: canonical.origin,
      'x-sapilume-web-session': browser.sessionToken,
      'content-type': 'application/json',
      'x-sapilume-csrf': browser.csrf,
    };
    expect((await http('POST', `${base}/api/v1/user-control/locale`, writeHeaders, JSON.stringify({ locale: 'en' }))).status).toBe(200);
    const backupDestination = makeDataDir();
    const backupPath = join(backupDestination, 'before-online-restore.sapbk');
    const backup = await http('POST', `${base}/api/v1/backup/create`, writeHeaders, JSON.stringify({ destinationPath: backupPath }));
    expect(backup.status, backup.body).toBe(200);

    const pause = credentials.pauseNextBackupRead();
    const restoring = http('POST', `${base}/api/v1/backup/restore`, writeHeaders, JSON.stringify({ path: backupPath }));
    void restoring.catch(() => undefined);
    let lateMutation: ReturnType<typeof http> | undefined;
    try {
      await pause.started;

      let lateMutationSettled = false;
      lateMutation = http('POST', `${base}/api/v1/user-control/locale`, writeHeaders, JSON.stringify({ locale: 'zh' })).then((response) => {
        lateMutationSettled = true;
        return response;
      });
      void lateMutation.catch(() => undefined);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lateMutationSettled).toBe(false);

      pause.release();
      const restored = await restoring;
      expect(restored.status).toBe(200);
      // Publication rotates the browser authority. The queued request is
      // admitted only after restore and therefore cannot mutate with the stale
      // bearer/CSRF pair it presented before publication.
      expect((await lateMutation).status).toBe(401);
      const restoredSession = (
        JSON.parse(restored.body) as {
          session: { sessionToken: string; csrfToken: string };
        }
      ).session;
      const session = await http('GET', `${base}/api/v1/session`, {
        host: canonical.host,
        'x-sapilume-web-session': restoredSession.sessionToken,
      });
      expect(session.status).toBe(200);
      expect((JSON.parse(session.body) as { userControl: { locale: string } }).userControl.locale).toBe('en');
      const currentMutation = await http(
        'POST',
        `${base}/api/v1/user-control/locale`,
        {
          ...writeHeaders,
          'x-sapilume-web-session': restoredSession.sessionToken,
          'x-sapilume-csrf': restoredSession.csrfToken,
        },
        JSON.stringify({ locale: 'zh' }),
      );
      expect(currentMutation.status).toBe(200);
    } finally {
      pause.release();
      await Promise.allSettled(lateMutation === undefined ? [restoring] : [restoring, lateMutation]);
    }
  });

  it('recovers explicit browser sessions and UserControl state across core restarts', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
    });
    trackCore(first);
    const base = `http://127.0.0.1:${port}`;
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);

    const setLocale = await http(
      'POST',
      `${base}/api/v1/user-control/locale`,
      {
        host: canonical.host,
        origin: canonical.origin,
        'x-sapilume-web-session': browserSession.sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': browserSession.csrf,
      },
      JSON.stringify({ locale: 'en' }),
    );
    expect(setLocale.status).toBe(200);
    await closeTrackedCore(first);

    const second = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(second);

    const recovered = await http('GET', `${base}/api/v1/session`, {
      host: canonical.host,
      'x-sapilume-web-session': browserSession.sessionToken,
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
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
    });
    trackCore(core);

    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    expect(JSON.parse(live.body)).toMatchObject({ status: 'ok', runtimeId: expect.any(String) });
  });

  it('keeps the SQLite handle private to the core composition', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(core);

    expect(core).not.toHaveProperty('db');
  });

  it('opens the Control Center without opening SQLite in the launcher process', async () => {
    const dataDir = makeDataDir();
    const systemCredentials = new InMemorySecureCredentialStore();
    const corePlatform = new FakePlatformAdapter(dataDir, systemCredentials);
    const launcherPlatform = new FakePlatformAdapter(dataDir, systemCredentials);
    const port = await freePort();
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: corePlatform,
      port,
      autoOpen: false,
    });
    trackCore(core);

    if (process.platform === 'win32') {
      // Windows forbids renaming an open SQLite handle. The EBUSY attests the
      // handle is held by Core; the launcher must still open the Control Center
      // against the locked database path without opening SQLite itself.
      expect(() => renameSync(join(dataDir, 'sapilume.db'), join(dataDir, 'sapilume.db.held-by-core'))).toThrow(/^EBUSY/u);
    } else {
      renameSync(join(dataDir, 'sapilume.db'), join(dataDir, 'sapilume.db.held-by-core'));
    }
    const opened = await openControlCenter({ runtimeRoot: dataDir }, launcherPlatform);

    expect(opened.canonicalUrl).toBe(core.url);
    expect(launcherPlatform.openedUrls).toEqual([opened.openUrl]);
    expect(new URL(opened.openUrl).hash).toMatch(/^#sapilume-bootstrap=/);
  });

  it('reports a rejected Keychain credential instead of disguising it as an offline core', async () => {
    const dataDir = makeDataDir();
    const corePlatform = new FakePlatformAdapter(dataDir);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: corePlatform,
      port: await freePort(),
      autoOpen: false,
    });
    trackCore(core);
    const runtime = new ControlCenterRuntimeFiles(dataDir).read();
    if (!runtime) {
      throw new Error('missing runtime descriptor');
    }
    const wrongCredentials = new InMemorySecureCredentialStore();
    await wrongCredentials.create(CONTROL_CENTER_BOOTSTRAP_SERVICE, runtime.bootstrapCredentialAccount, 'wrong-credential-that-is-long-enough');
    const launcherPlatform = new FakePlatformAdapter(dataDir, wrongCredentials);

    await expect(openControlCenter({ runtimeRoot: dataDir }, launcherPlatform)).rejects.toMatchObject({
      code: 'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_REJECTED',
    });
  });

  it('rejects invalid explicit ports instead of persisting them', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: 0,
      }),
    ).rejects.toThrow(ControlCenterPortInvalid);
    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: Number('abc'),
      }),
    ).rejects.toThrow(ControlCenterPortInvalid);
    await expect(
      startCore({
        codexProbe: NOT_DETECTED_PROBE,
        codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
        dataDir,
        platform,
        port: 70000,
      }),
    ).rejects.toThrow(ControlCenterPortInvalid);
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

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: throwing,
      port,
    });
    trackCore(first);
    expect(throwing.openedUrls).toHaveLength(1);
    const live = await http('GET', `http://127.0.0.1:${port}/health/live`);
    expect(live.status).toBe(200);
    await closeTrackedCore(first);

    const healthy = new FakePlatformAdapter(dataDir);
    const second = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform: healthy,
    });
    trackCore(second);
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
        ideExtensionError: null,
        codexInstallationId: 'codex-installation-1',
        codexInstallationIdError: null,
      }),
  };
  async function fetchAgents(dataDir: string, platform: FakePlatformAdapter, port: number): Promise<AgentListEntry[]> {
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);
    const response = await http('GET', `http://127.0.0.1:${port}/api/v1/session`, {
      host: canonical.host,
      'x-sapilume-web-session': browserSession.sessionToken,
    });
    expect(response.status).toBe(200);
    return (JSON.parse(response.body) as { agents: AgentListEntry[] }).agents;
  }

  it('enables a detected compatible Codex only at the first deployment sync', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const core = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(core);

    const agents = await fetchAgents(dataDir, platform, port);
    expect(agents.map((agent) => agent.agentType).sort()).toEqual(
      SUPPORTED_AGENT_CATALOG.list()
        .map((agent) => agent.agentType)
        .sort(),
    );
    expect(requireAgentProvider(agents, 'codex')).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' } },
    });
    expect(requireAgentProvider(agents, 'workbuddy')).toMatchObject({ preference: 'disabled' });
  });

  it('keeps a later-detected Codex disabled across restarts until the user opts in', async () => {
    const dataDir = makeDataDir();
    const platform = new FakePlatformAdapter(dataDir);
    const port = await freePort();

    const first = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      port,
      autoOpen: false,
    });
    trackCore(first);
    expect(requireAgentProvider(await fetchAgents(dataDir, platform, port), 'codex')).toMatchObject({
      preference: 'disabled',
      observed: { state: 'WAITING_FOR_AGENT' },
    });
    await closeTrackedCore(first);

    // Codex appears after the first deployment: detection is reported, but
    // the preference stays disabled.
    const second = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(second);
    expect(requireAgentProvider(await fetchAgents(dataDir, platform, second.port), 'codex')).toMatchObject({
      preference: 'disabled',
      observed: { state: 'CONNECTING', reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' } },
    });
    await closeTrackedCore(second);

    // The user enables it once; later restarts keep the choice.
    const third = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(third);
    const browserSession = await bootstrapBrowserSession(dataDir, platform);
    const canonical = new URL(browserSession.canonicalUrl);
    const directBase = `http://127.0.0.1:${third.port}`;
    const agentsBefore = await fetchAgents(dataDir, platform, third.port);
    const registrationId = requireAgentProvider(agentsBefore, 'codex').agentRegistrationId;
    const toggle = await http(
      'POST',
      `${directBase}/api/v1/user-control/agents/preference`,
      {
        host: canonical.host,
        origin: canonical.origin,
        'x-sapilume-web-session': browserSession.sessionToken,
        'content-type': 'application/json',
        'x-sapilume-csrf': browserSession.csrf,
      },
      JSON.stringify({ agentRegistrationId: registrationId, preference: 'enabled' }),
    );
    expect(toggle.status).toBe(200);
    await closeTrackedCore(third);

    const fourth = await startCore({
      codexProbe: DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
    });
    trackCore(fourth);
    expect(requireAgentProvider(await fetchAgents(dataDir, platform, fourth.port), 'codex')).toMatchObject({
      preference: 'enabled',
    });
  });
});
