import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultClinePluginDir, defaultClineSessionDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInstallLayout, resolveWindowsInstallLayout } from '../../composition/install-layout.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { ClineNativeHistorySource } from './cline-native-history-source.js';
import { ClinePluginInstaller } from './cline-plugin-installer.js';
import { FileClinePluginProbe } from './cline-plugin-probe.js';
import { ClineInstallationProbe } from './platform/cline-probe.js';

const INSTALLATION_ID = 'a10a6f37-0934-51fb-8d68-a66eb20f6148';
const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'Agent fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

describe('Cline profile override', () => {
  it('routes layout, install, probes and history only through explicit CLINE_HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-cline-profile-'));
    roots.push(root);
    const clineHome = join(root, 'profile-a');
    const decoyHome = join(root, 'profile-b');
    const dataDir = join(root, 'sapilume-data');
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      CLINE_HOME: clineHome,
      HOME: decoyHome,
      USERPROFILE: decoyHome,
    };
    const pluginDir = defaultClinePluginDir(environment);
    const sessionsDir = defaultClineSessionDir(environment);
    const decoyPluginDir = join(decoyHome, '.cline', 'plugins');
    const decoyIdentityPath = join(decoyPluginDir, CLINE_INSTALLATION_ID_FILENAME);
    const decoySessionsPath = join(decoyHome, '.cline', 'data', 'sessions');
    mkdirSync(decoyPluginDir, { recursive: true });
    mkdirSync(dirname(decoySessionsPath), { recursive: true });
    writeFileSync(decoyIdentityPath, 'foreign-profile-b\n');
    writeFileSync(decoySessionsPath, 'profile B must never be opened');

    const layout = process.platform === 'win32' ? resolveWindowsInstallLayout(environment, dataDir) : resolveInstallLayout(environment, dataDir);
    expect(layout.clineHome).toBe(clineHome);

    const sessionDir = join(sessionsDir, 'session-a');
    const messagesPath = join(sessionDir, 'session-a.messages.json');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'session-a.json'),
      JSON.stringify({ session_id: 'session-a', started_at: '1970-01-01T00:00:01.000Z', ended_at: '1970-01-01T00:00:02.000Z', messages_path: messagesPath }),
    );
    writeFileSync(messagesPath, JSON.stringify({ sessionId: 'session-a', messages: [] }));

    const expectation = {
      bridgePluginPath: join(root, 'runtime', 'cline-connector', 'plugin.js'),
      dataDir,
      installationIdPath: join(pluginDir, CLINE_INSTALLATION_ID_FILENAME),
      installationId: INSTALLATION_ID,
    };
    const installer = new ClinePluginInstaller(pluginDir, expectation);
    await expect(installer.installOrRepair()).resolves.toBe(INSTALLATION_ID);
    await expect(
      new ClineInstallationProbe(1_000, {
        environment,
        versionRunner: () => Promise.resolve({ output: 'cline 3.0.61', error: null }),
      }).probeCline(),
    ).resolves.toMatchObject({
      cli: { version: '3.0.61', error: null },
      installationId: INSTALLATION_ID,
      installationIdError: null,
    });
    await expect(new FileClinePluginProbe(undefined, expectation, undefined, environment).probeClinePlugin()).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });
    await expect(
      new ClineNativeHistorySource({ environment }).listSessions({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 }),
    ).resolves.toEqual([{ nativeSessionId: 'session-a', updatedAtMs: 2_000 }]);

    expect(readFileSync(decoyIdentityPath, 'utf8')).toBe('foreign-profile-b\n');
    expect(readFileSync(decoySessionsPath, 'utf8')).toBe('profile B must never be opened');
    installer.uninstall();
    expect(installer.residue()).toEqual([]);
  });
});
