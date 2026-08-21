import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClinePluginInstaller, ClinePluginInstallFailed } from './cline-plugin-installer.js';
import { CLINE_PLUGIN_FILENAME, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME, clineInstallationIdForDataDir } from './cline-plugin-definition.js';
import { FileClinePluginProbe } from './cline-plugin-probe.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
function make(): { readonly root: string; readonly pluginDir: string; readonly installer: ClinePluginInstaller } {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-cline-installer-'));
  roots.push(root);
  const pluginDir = join(root, '.cline', 'plugins');
  const dataDir = join(root, 'data');
  const bridgePluginPath = join(root, 'runtime', 'plugin.js');
  const installer = new ClinePluginInstaller(pluginDir, {
    bridgePluginPath,
    dataDir,
    installationIdPath: join(pluginDir, '.sapilume-installation-id'),
    installationId: clineInstallationIdForDataDir(dataDir),
  });
  return { root, pluginDir, installer };
}
describe('ClinePluginInstaller', () => {
  it('owns the exact plugin, SessionShutdown hook and identity as one removable unit', async () => {
    const { installer } = make();
    await expect(installer.installOrRepair()).resolves.toMatch(/^[0-9a-f-]+$/u);
    expect(installer.residue()).toEqual([CLINE_PLUGIN_FILENAME, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME, '.sapilume-installation-id']);
    installer.uninstall();
    expect(installer.residue()).toEqual([]);
  });
  it('refuses to overwrite a foreign hook or to remove a partial owned set', async () => {
    const { root, installer } = make();
    const hooksDir = join(root, '.cline', 'hooks');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(hooksDir, { recursive: true }));
    writeFileSync(join(hooksDir, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME), 'foreign hook');
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(ClinePluginInstallFailed);
  });
  it('rolls back every newly written file when its post-write proof fails', async () => {
    const { installer } = make();
    const probe = vi
      .spyOn(FileClinePluginProbe.prototype, 'probeClinePlugin')
      .mockResolvedValue({ configured: false, definitionDigest: null, error: 'verification failed' });
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(ClinePluginInstallFailed);
    expect(installer.residue()).toEqual([]);
    probe.mockRestore();
  });
});
