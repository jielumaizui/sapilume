import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultHermesBridgeMainPath } from '../../composition/paths.js';
import { windowsAgentCellCommand } from '../../test-support/windows-agent-cell.js';
import { HERMES_INSTALLATION_ID_FILENAME } from './hermes-installation-identity.js';
import { HermesPluginInstaller } from './hermes-plugin-installer.js';
import { FileHermesPluginProbe } from './hermes-plugin-probe.js';
import { HermesInstallationProbe } from './platform/hermes-probe.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
// The pinned hermes CLI is installed only in the Hermes agent CI cell; in the other
// agents' coverage cells it is absent by design, so this suite skips there.
const cellCommand = windowsAgentCellCommand('hermes');

describe.skipIf(!nativeWindowsCi || cellCommand === null)('Hermes Windows remote-CI integration', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-hermes-windows-ci-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('probes the official CLI and owns only one isolated native plugin through repair and removal', async () => {
    const hermesHome = join(root, 'hermes-home');
    const pluginDir = join(hermesHome, 'plugins', 'sapilume');
    const initial = await new HermesInstallationProbe(30_000, { executable: cellCommand!.executable, hermesHome, pluginDir }).probeHermes();
    expect(initial.cli).toEqual({ version: '0.20.2', error: null });
    expect(initial.installationId).toBeNull();
    expect(initial.installationIdError).toBeNull();

    const expectation = {
      nodePath: process.execPath,
      bridgeMainPath: defaultHermesBridgeMainPath,
      dataDir: join(root, 'sapilume-data'),
      installationIdPath: join(pluginDir, HERMES_INSTALLATION_ID_FILENAME),
      installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
    };
    const installer = new HermesPluginInstaller(hermesHome, expectation, { executable: cellCommand!.executable, timeoutMs: 30_000 });

    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(
      new FileHermesPluginProbe(pluginDir, expectation, {
        executable: cellCommand!.executable,
        hermesHome,
        timeoutMs: 30_000,
      }).probeHermesPlugin(),
    ).resolves.toMatchObject({
      configured: true,
      damaged: false,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });

    await installer.uninstall();
    expect(installer.residue()).toEqual([]);
  }, 90_000);
});
