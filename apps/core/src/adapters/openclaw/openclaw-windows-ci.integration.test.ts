import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { defaultOpenClawBridgePluginPath } from '../../composition/paths.js';
import { OpenClawPluginInstaller } from './openclaw-plugin-installer.js';
import { FileOpenClawPluginProbe } from './openclaw-plugin-probe.js';
import { OpenClawInstallationProbe } from './platform/openclaw-probe.js';
import { windowsAgentCellOwns } from '../../test-support/windows-agent-cell.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
// The pinned openclaw CLI is installed only in the OpenClaw agent CI cell; in the other
// agents' coverage cells it is absent by design, so this suite skips there.
const cellOwnsCli = windowsAgentCellOwns('openclaw');

describe.skipIf(!nativeWindowsCi || !cellOwnsCli)('OpenClaw Windows remote-CI integration', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-windows-ci-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function scenario() {
    const dataDir = join(root, 'sapilume-data');
    const pluginRoot = join(dataDir, 'agent-extensions', 'openclaw');
    const environment = {
      ...process.env,
      SAPILUME_DATA_DIR: dataDir,
      OPENCLAW_STATE_DIR: join(root, 'openclaw-state'),
      OPENCLAW_CONFIG_PATH: join(root, 'openclaw-state', 'openclaw.json'),
    };
    const expectation = {
      bridgePluginPath: defaultOpenClawBridgePluginPath,
      dataDir,
      installationIdPath: join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
      installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
    };
    const installer = new OpenClawPluginInstaller(expectation, { environment, timeoutMs: 30_000 });
    return { dataDir, pluginRoot, environment, expectation, installer };
  }

  it('probes the official shim and owns one isolated linked plugin through repair', async () => {
    const { dataDir, pluginRoot, environment, expectation, installer } = scenario();
    const initial = await new OpenClawInstallationProbe(30_000, { dataDir, pluginRoot, environment }).probeOpenClaw();
    expect(initial.cli).toEqual({ version: '2026.7.1-2', error: null });
    expect(initial.installationId).toBeNull();
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await expect(new FileOpenClawPluginProbe(expectation, { environment, timeoutMs: 30_000 }).probeOpenClawPlugin()).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });
  }, 90_000);

  it('removes one freshly installed linked plugin and every owned residue', async () => {
    const { expectation, installer } = scenario();
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await installer.uninstall();
    expect(installer.residue()).toEqual([]);
  }, 90_000);
});
