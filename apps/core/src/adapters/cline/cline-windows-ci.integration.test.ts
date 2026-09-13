import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultClinePluginDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultClineBridgePluginPath } from '../../composition/paths.js';
import { windowsAgentCellCommand } from '../../test-support/windows-agent-cell.js';
import { clineInstallationIdForDataDir } from './cline-plugin-definition.js';
import { ClinePluginInstaller } from './cline-plugin-installer.js';
import { FileClinePluginProbe } from './cline-plugin-probe.js';
import { ClineInstallationProbe } from './platform/cline-probe.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
// The pinned cline CLI is installed only in the Cline agent CI cell; in the other
// agents' coverage cells it is absent by design, so this suite skips there.
const cellCommand = windowsAgentCellCommand('cline');

describe.skipIf(!nativeWindowsCi || cellCommand === null)('Cline Windows remote-CI integration', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-cline-windows-ci-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('probes the official npm shim and owns one isolated plugin and shutdown hook', async () => {
    const clineHome = join(root, 'cline-home');
    const environment = { ...process.env, CLINE_HOME: clineHome };
    const pluginDir = defaultClinePluginDir(environment);
    const dataDir = join(root, 'sapilume-data');
    const initial = await new ClineInstallationProbe(60_000, {
      executable: cellCommand!.executable,
      environment,
    }).probeCline();
    expect(initial.cli).toEqual({ version: '3.0.61', error: null });
    expect(initial.installationId).toBeNull();

    const expectation = {
      bridgePluginPath: defaultClineBridgePluginPath,
      dataDir,
      installationIdPath: join(pluginDir, '.sapilume-installation-id'),
      installationId: clineInstallationIdForDataDir(dataDir),
    };
    const installer = new ClinePluginInstaller(pluginDir, expectation);
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(new FileClinePluginProbe(undefined, expectation, undefined, environment).probeClinePlugin()).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });
    installer.uninstall();
    expect(installer.residue()).toEqual([]);
  }, 120_000);
});
