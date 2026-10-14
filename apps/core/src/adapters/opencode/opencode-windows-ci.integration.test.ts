import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultOpenCodeBridgePluginPath } from '../../composition/paths.js';
import { windowsAgentCellCommand } from '../../test-support/windows-agent-cell.js';
import { OpenCodePluginInstaller } from './opencode-plugin-installer.js';
import { FileOpenCodePluginProbe } from './opencode-plugin-probe.js';
import { OpenCodeInstallationProbe } from './platform/opencode-probe.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
// The pinned opencode CLI is installed only in the OpenCode agent CI cell; in the other
// agents' coverage cells it is absent by design, so this suite skips there.
const cellCommand = windowsAgentCellCommand('opencode');

describe.skipIf(!nativeWindowsCi || cellCommand === null)('OpenCode Windows remote-CI integration', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-opencode-windows-ci-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('probes the official Windows CLI and installs, repairs, and removes only the isolated global plugin', async () => {
    const configDir = join(root, 'opencode-config');
    const pluginDir = join(configDir, 'plugins');
    const expectation = {
      dataDir: join(root, 'data'),
      bridgePluginPath: defaultOpenCodeBridgePluginPath,
      installationIdPath: join(pluginDir, '.sapilume-installation-id'),
      installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
    };
    const initial = await new OpenCodeInstallationProbe(30_000, { executable: cellCommand!.executable, pluginDir }).probeOpenCode();
    expect(initial.cli).toEqual({ version: '1.18.18', error: null });
    expect(initial.installationId).toBeNull();
    expect(initial.installationIdError).toBeNull();

    const installer = new OpenCodePluginInstaller(configDir, expectation);
    const firstIdentity = await installer.installOrRepair();
    expect(await installer.installOrRepair()).toBe(firstIdentity);
    await expect(new FileOpenCodePluginProbe(pluginDir, expectation).probeOpenCodePlugin()).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });

    installer.uninstall();
    expect(installer.residue()).toEqual([]);
  }, 90_000);
});
