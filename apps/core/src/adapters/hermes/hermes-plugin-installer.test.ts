import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { hermesPluginEntrySource } from './hermes-plugin-definition.js';
import { HermesPluginInstaller, HermesPluginInstallFailed } from './hermes-plugin-installer.js';

const directories: string[] = [];
const expectation = {
  nodePath: '/opt/Sapilume/node',
  bridgeMainPath: '/opt/Sapilume/apps/hermes-connector/dist/main.js',
  dataDir: '/var/tmp/sapilume-data',
  installationIdPath: '/unused/.sapilume-installation-id',
  installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
};
function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-hermes-installer-'));
  directories.push(value);
  return value;
}
function runner(calls: string[]) {
  let enabled = false;
  return {
    run: async ({ args }: { readonly args: readonly string[] }) => {
      calls.push(args.join(' '));
      if (args[1] === 'list') {
        return {
          output: JSON.stringify(enabled ? [{ name: 'sapilume', status: 'enabled', version: '1.0.0', description: 'Sapilume', source: 'user' }] : []),
          error: null,
        };
      }
      if (args[1] === 'enable') enabled = true;
      if (args[1] === 'disable') enabled = false;
      return { output: 'ok', error: null };
    },
  };
}

class FailingIdentityHermesPluginInstaller extends HermesPluginInstaller {
  override applyInstallationIdentity(): void {
    super.applyInstallationIdentity();
    throw new Error('injected post-publication failure');
  }
}
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('HermesPluginInstaller', () => {
  it('writes, enables, verifies, disables, and removes only the exact native plugin files', async () => {
    const home = directory();
    const calls: string[] = [];
    const installer = new HermesPluginInstaller(
      home,
      { ...expectation, installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME) },
      { runner: runner(calls) },
    );
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    expect(readFileSync(installer.entryPath(), 'utf8')).toContain('ctx.register_hook("pre_llm_call", pre_llm_call)');
    writeFileSync(join(installer.pluginDir(), 'user-note.txt'), 'leave me');
    await installer.uninstall();
    expect(installer.residue()).toEqual([]);
    expect(existsSync(installer.entryPath())).toBe(false);
    expect(readFileSync(join(installer.pluginDir(), 'user-note.txt'), 'utf8')).toBe('leave me');
    expect(calls).toEqual(['plugins list --enabled --user --json', 'plugins enable sapilume --no-allow-tool-override', 'plugins disable sapilume']);
  });

  it('refuses a foreign plugin, invalid runtime path, or symlink without mutating another owner', async () => {
    const home = directory();
    const pluginDir = join(home, 'plugins', 'sapilume');
    mkdirSync(pluginDir, { recursive: true });
    const entry = join(pluginDir, '__init__.py');
    writeFileSync(entry, '# foreign plugin\n');
    const installer = new HermesPluginInstaller(
      home,
      { ...expectation, installationIdPath: join(pluginDir, HERMES_INSTALLATION_ID_FILENAME) },
      { runner: runner([]) },
    );
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(readFileSync(entry, 'utf8')).toBe('# foreign plugin\n');
    await expect(installer.uninstall()).rejects.toBeInstanceOf(HermesPluginInstallFailed);

    const invalidHome = join(directory(), 'missing');
    await expect(
      new HermesPluginInstaller(
        invalidHome,
        {
          ...expectation,
          nodePath: 'relative-node',
          installationIdPath: join(invalidHome, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
        },
        { runner: runner([]) },
      ).installOrRepair(),
    ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(existsSync(invalidHome)).toBe(false);

    if (process.platform !== 'win32') {
      const linkedHome = directory();
      const linkedDir = join(linkedHome, 'plugins', 'sapilume');
      mkdirSync(linkedDir, { recursive: true });
      const outside = join(linkedHome, 'outside.py');
      writeFileSync(outside, 'outside');
      symlinkSync(outside, join(linkedDir, '__init__.py'));
      await expect(
        new HermesPluginInstaller(
          linkedHome,
          { ...expectation, installationIdPath: join(linkedDir, HERMES_INSTALLATION_ID_FILENAME) },
          { runner: runner([]) },
        ).installOrRepair(),
      ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
      expect(readFileSync(outside, 'utf8')).toBe('outside');
    }
  });

  it('does not create a profile while inspecting or removing an absent plugin', async () => {
    const home = join(directory(), 'missing-hermes-home');
    const installer = new HermesPluginInstaller(
      home,
      { ...expectation, installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME) },
      { runner: runner([]) },
    );
    expect(installer.residue()).toEqual([]);
    await installer.uninstall();
    expect(existsSync(home)).toBe(false);
    expect(
      hermesPluginEntrySource({
        ...expectation,
        installationIdPath: join(home, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
      }),
    ).toContain('BRIDGE_MAIN_PATH');
  });

  it('preflights a foreign identity before enabling and rolls back only files and enablement created by the failed operation', async () => {
    const foreignHome = directory();
    const foreignPluginDir = join(foreignHome, 'plugins', 'sapilume');
    mkdirSync(foreignPluginDir, { recursive: true });
    const foreignIdentity = join(foreignPluginDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(foreignIdentity, '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    const foreignCalls: string[] = [];
    await expect(
      new HermesPluginInstaller(foreignHome, { ...expectation, installationIdPath: foreignIdentity }, { runner: runner(foreignCalls) }).installOrRepair(),
    ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(foreignCalls).toEqual([]);
    expect(existsSync(join(foreignPluginDir, '__init__.py'))).toBe(false);

    const failedHome = directory();
    const failedIdentity = join(failedHome, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME);
    const failedCalls: string[] = [];
    const failing = new FailingIdentityHermesPluginInstaller(
      failedHome,
      { ...expectation, installationIdPath: failedIdentity },
      { runner: runner(failedCalls) },
    );
    await expect(failing.installOrRepair()).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(failedCalls).toEqual(['plugins list --enabled --user --json', 'plugins enable sapilume --no-allow-tool-override', 'plugins disable sapilume']);
    expect(existsSync(failing.entryPath())).toBe(false);
    expect(existsSync(failing.manifestPath())).toBe(false);
    expect(existsSync(failing.installationIdPath())).toBe(false);

    const retainedHome = directory();
    const retainedIdentity = join(retainedHome, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME);
    const retainedCalls: string[] = [];
    const retainedRunner = runner(retainedCalls);
    const retained = new HermesPluginInstaller(retainedHome, { ...expectation, installationIdPath: retainedIdentity }, { runner: retainedRunner });
    await retained.installOrRepair();
    retained.removeInstallationIdentity();
    const retainedEntry = readFileSync(retained.entryPath(), 'utf8');
    const beforeRetryCalls = retainedCalls.length;
    await expect(
      new FailingIdentityHermesPluginInstaller(
        retainedHome,
        { ...expectation, installationIdPath: retainedIdentity },
        { runner: retainedRunner },
      ).installOrRepair(),
    ).rejects.toBeInstanceOf(HermesPluginInstallFailed);
    expect(readFileSync(retained.entryPath(), 'utf8')).toBe(retainedEntry);
    expect(existsSync(retainedIdentity)).toBe(false);
    expect(retainedCalls.slice(beforeRetryCalls)).not.toContain('plugins disable sapilume');
  });
});
