import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultOpenClawBridgePluginPath } from '../../composition/paths.js';
import { windowsAgentCellCommand } from '../../test-support/windows-agent-cell.js';
import { OpenClawInstallationProbe } from './platform/openclaw-probe.js';
import { OpenClawPublicConfigPluginInstaller } from './openclaw-public-config-plugin-installer.js';
import { OpenClawPublicConfigPluginProbe } from './openclaw-public-config-plugin-probe.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
// The pinned openclaw CLI is installed only in the OpenClaw agent CI cell; in the other
// agents' coverage cells it is absent by design, so this suite skips there.
const cellCommand = windowsAgentCellCommand('openclaw');

describe.skipIf(!nativeWindowsCi || cellCommand === null)('OpenClaw Windows remote-CI integration', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-windows-ci-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  function scenario() {
    const dataDir = join(root, 'sapilume-data');
    const pluginRoot = join(dataDir, 'agent-extensions', 'openclaw');
    const environment = {
      ...process.env,
      SAPILUME_DATA_DIR: dataDir,
      HOME: join(root, 'openclaw-home'),
      OPENCLAW_STATE_DIR: join(root, 'openclaw-state'),
      OPENCLAW_CONFIG_PATH: join(root, 'openclaw-state', 'openclaw.json'),
    };
    const expectation = {
      bridgePluginPath: defaultOpenClawBridgePluginPath,
      dataDir,
      installationIdPath: join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
      installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
    };
    const installer = new OpenClawPublicConfigPluginInstaller(expectation, { executable: cellCommand!.executable, environment, timeoutMs: 30_000 });
    return { dataDir, pluginRoot, environment, expectation, installer };
  }

  it('probes the official shim and owns one isolated linked plugin through repair', async () => {
    const { dataDir, pluginRoot, environment, expectation, installer } = scenario();
    const initial = await new OpenClawInstallationProbe(30_000, { executable: cellCommand!.executable, dataDir, pluginRoot, environment }).probeOpenClaw();
    expect(initial.cli).toEqual({ version: '2026.11.8', error: null });
    expect(initial.installationId).toBeNull();
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(
      new OpenClawPublicConfigPluginProbe(expectation, { executable: cellCommand!.executable, environment, timeoutMs: 30_000 }).probeOpenClawPlugin(),
    ).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });
  }, 90_000);

  it('removes one freshly installed linked plugin and every owned residue', async () => {
    const { expectation, installer } = scenario();
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await installer.uninstall();
    await expect(installer.residue()).resolves.toEqual([]);
  }, 150_000);
});
