import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { openCodePluginSource, OPENCODE_PLUGIN_FILENAME, SAPILUME_OPENCODE_PLUGIN_HEADER } from './opencode-plugin-definition.js';
import { FileOpenCodePluginProbe } from './opencode-plugin-probe.js';
import { OpenCodePluginInstallFailed, OpenCodePluginInstaller } from './opencode-plugin-installer.js';

const expectation = {
  // The fixture anchor must be an absolute host path: POSIX on macOS, drive-rooted on Windows.
  bridgePluginPath:
    process.platform === 'win32' ? 'C:\\opt\\Sapilume\\apps\\opencode-connector\\dist\\plugin.js' : '/opt/Sapilume/apps/opencode-connector/dist/plugin.js',
  installationIdPath: '/unused/installer-overwrites-this-path',
  installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
};
// The exact file:// URI the production definition writes for the fixture bridge path.
const bridgePluginFileUrl = pathToFileURL(expectation.bridgePluginPath).href;
const directories: string[] = [];

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-opencode-plugin-'));
  directories.push(value);
  return value;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('OpenCodePluginInstaller', () => {
  it('writes one documented global plugin entry, retains its identity through repair, and proves the exact definition', async () => {
    const configDir = directory();
    const installer = new OpenCodePluginInstaller(configDir, expectation);

    const first = await installer.installOrRepair();
    const second = await installer.installOrRepair();

    expect(second).toBe(first);
    const pluginDir = join(configDir, 'plugins');
    expect(readFileSync(join(pluginDir, OPENCODE_PLUGIN_FILENAME), 'utf8')).toContain(bridgePluginFileUrl);
    await expect(
      new FileOpenCodePluginProbe(pluginDir, {
        ...expectation,
        installationIdPath: join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME),
      }).probeOpenCodePlugin(),
    ).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      error: null,
    });
  });

  it('repairs only the owned entry and does not overwrite a user plugin at the reserved path', async () => {
    const configDir = directory();
    const plugins = join(configDir, 'plugins');
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, OPENCODE_PLUGIN_FILENAME), 'export default async () => ({})\n');

    await expect(new OpenCodePluginInstaller(configDir, expectation).installOrRepair()).rejects.toBeInstanceOf(OpenCodePluginInstallFailed);
    expect(readFileSync(join(plugins, OPENCODE_PLUGIN_FILENAME), 'utf8')).toBe('export default async () => ({})\n');
  });

  it('never treats a header-prefixed foreign plugin as owned during repair, uninstall, or residue checks', async () => {
    const configDir = directory();
    const plugins = join(configDir, 'plugins');
    mkdirSync(plugins, { recursive: true });
    const pluginPath = join(plugins, OPENCODE_PLUGIN_FILENAME);
    const identityPath = join(plugins, OPENCODE_INSTALLATION_ID_FILENAME);
    const foreignPlugin = `${SAPILUME_OPENCODE_PLUGIN_HEADER}\nexport default 'not Sapilume'\n`;
    writeFileSync(pluginPath, foreignPlugin);
    writeFileSync(identityPath, '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    const installer = new OpenCodePluginInstaller(configDir, expectation);

    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(OpenCodePluginInstallFailed);
    expect(() => installer.uninstall()).toThrow(OpenCodePluginInstallFailed);
    expect(() => installer.residue()).toThrow(OpenCodePluginInstallFailed);
    expect(readFileSync(pluginPath, 'utf8')).toBe(foreignPlugin);
    expect(readFileSync(identityPath, 'utf8')).toBe('8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
  });

  it('rejects an invalid runtime path before creating any OpenCode profile path', async () => {
    const configDir = directory();
    const installer = new OpenCodePluginInstaller(configDir, {
      ...expectation,
      bridgePluginPath: 'relative/plugin.js',
    });

    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(OpenCodePluginInstallFailed);
    expect(existsSync(join(configDir, 'plugins'))).toBe(false);
  });

  it('refuses a valid identity that belongs to another Sapilume data directory', async () => {
    const configDir = directory();
    const plugins = join(configDir, 'plugins');
    mkdirSync(plugins, { recursive: true });
    const identity = join(plugins, OPENCODE_INSTALLATION_ID_FILENAME);
    writeFileSync(identity, '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    const ownedPlugin = join(plugins, OPENCODE_PLUGIN_FILENAME);
    writeFileSync(
      ownedPlugin,
      openCodePluginSource({
        ...expectation,
        installationIdPath: identity,
      }),
    );
    const installer = new OpenCodePluginInstaller(configDir, expectation);

    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(OpenCodePluginInstallFailed);
    expect(readFileSync(identity, 'utf8')).toBe('1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    expect(() => installer.uninstall()).toThrow(OpenCodePluginInstallFailed);
    expect(() => installer.residue()).toThrow(OpenCodePluginInstallFailed);
    expect(readFileSync(identity, 'utf8')).toBe('1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    expect(readFileSync(ownedPlugin, 'utf8')).toContain(bridgePluginFileUrl);
  });

  it('uninstalls only owned files and leaves no Sapilume residue', async () => {
    const configDir = directory();
    const installer = new OpenCodePluginInstaller(configDir, expectation);
    await installer.installOrRepair();
    const pluginDir = installer.pluginDir();
    writeFileSync(join(pluginDir, 'user-plugin.ts'), 'export default async () => ({})\n');

    installer.uninstall();

    expect(installer.residue()).toEqual([]);
    expect(existsSync(join(pluginDir, OPENCODE_PLUGIN_FILENAME))).toBe(false);
    expect(existsSync(join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME))).toBe(false);
    expect(readFileSync(join(pluginDir, 'user-plugin.ts'), 'utf8')).toContain('export default');
  });

  it('does not create an OpenCode profile while checking or uninstalling an absent plugin', () => {
    const profileParent = directory();
    const configDir = join(profileParent, 'missing-opencode-config');
    const installer = new OpenCodePluginInstaller(configDir, expectation);

    expect(installer.residue()).toEqual([]);
    installer.uninstall();
    expect(existsSync(configDir)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a symlinked plugin entry without following another owner', async () => {
    const configDir = directory();
    const pluginDir = join(configDir, 'plugins');
    mkdirSync(pluginDir, { recursive: true });
    const outside = join(configDir, 'outside.ts');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, join(pluginDir, OPENCODE_PLUGIN_FILENAME));
    await expect(new OpenCodePluginInstaller(configDir, expectation).installOrRepair()).rejects.toBeInstanceOf(OpenCodePluginInstallFailed);
    expect(readFileSync(outside, 'utf8')).toBe('outside');
  });

  it('refuses a linked config root without following another owner', async () => {
    const configDir = directory();
    const parent = directory();
    const linkedConfig = join(parent, 'opencode-link');
    symlinkSync(configDir, linkedConfig, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(new OpenCodePluginInstaller(linkedConfig, expectation).installOrRepair()).rejects.toBeInstanceOf(OpenCodePluginInstallFailed);
  });
});
