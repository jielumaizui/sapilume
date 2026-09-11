import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLINE_PLUGIN_FILENAME, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME, clineInstallationIdForDataDir } from './cline-plugin-definition.js';
import { ClinePluginInstaller, ClinePluginInstallFailed } from './cline-plugin-installer.js';
import { FileClinePluginProbe } from './cline-plugin-probe.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run('Agent fixture cleanup failed', [
    () => {
      if (process.platform === 'win32') vi.restoreAllMocks();
    },
    ...roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  ]);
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
    const { root, installer } = make();
    await expect(installer.installOrRepair()).resolves.toMatch(/^[0-9a-f-]+$/u);
    expect(installer.residue()).toEqual([CLINE_PLUGIN_FILENAME, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME, '.sapilume-installation-id']);
    expect(readFileSync(join(root, '.cline', 'hooks', CLINE_SESSION_SHUTDOWN_HOOK_FILENAME), 'utf8')).toContain(
      'if (outcome !== "SESSION_ENDED") process.exitCode = 1;',
    );
    installer.uninstall();
    expect(installer.residue()).toEqual([]);
  });
  it('returns a bounded non-zero hook status for a typed shutdown gap', async () => {
    const { root, installer } = make();
    const runtime = join(root, 'runtime');
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      join(runtime, 'plugin.js'),
      [
        'export const CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES = 65536;',
        'export async function handleClineSessionShutdownPayload(raw) {',
        '  return raw === "valid" ? "SESSION_ENDED" : "GAP_RECORDED";',
        '}',
      ].join('\n'),
    );
    await installer.installOrRepair();
    const hookPath = join(root, '.cline', 'hooks', CLINE_SESSION_SHUTDOWN_HOOK_FILENAME);
    const run = (input: string) => spawnSync(process.execPath, [hookPath], { input, encoding: 'utf8', timeout: 5_000 });

    const invalid = run('null');
    expect(invalid.error).toBeUndefined();
    expect(invalid.signal).toBeNull();
    expect(invalid.status).toBe(1);
    const valid = run('valid');
    expect(valid.error).toBeUndefined();
    expect(valid.signal).toBeNull();
    expect(valid.status).toBe(0);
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
