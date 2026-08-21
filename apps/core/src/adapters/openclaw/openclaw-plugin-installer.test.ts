import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ENTRY_FILENAME, OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstallFailed, OpenClawPluginInstaller } from './openclaw-plugin-installer.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-installer-'));
  roots.push(root);
  const pluginRoot = join(root, 'data', 'agent-extensions', 'openclaw');
  let installed = false;
  const calls: string[][] = [];
  const runner: OpenClawCommandRunner = {
    run: async ({ args }) => {
      calls.push([...args]);
      if (args[0] === 'plugins' && args[1] === 'inspect')
        return installed
          ? {
              exitCode: 0,
              stdout: JSON.stringify({
                plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: pluginRoot },
                install: { installPath: pluginRoot },
              }),
              stderr: '',
            }
          : { exitCode: 1, stdout: '', stderr: 'Plugin not found: sapilume-openclaw' };
      if (args[0] === 'plugins' && args[1] === 'install') {
        installed = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'plugins' && args[1] === 'uninstall') {
        installed = false;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  return {
    root,
    pluginRoot,
    calls,
    registerWithoutFiles: () => {
      installed = true;
    },
    installer: new OpenClawPluginInstaller(
      {
        bridgePluginPath: join(root, 'runtime', 'plugin.js'),
        dataDir: join(root, 'data'),
        installationIdPath: join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
        installationId: '3d788285-9e22-4c51-a87e-86a063d06e3b',
      },
      { runner, environment: {}, executable: 'openclaw-test' },
    ),
  };
}

describe('OpenClaw plugin installer', () => {
  it('uses the public linked install and removes its registration and exact owned file group together', async () => {
    const { installer, pluginRoot, calls } = fixture();
    await expect(installer.installOrRepair()).resolves.toBe('3d788285-9e22-4c51-a87e-86a063d06e3b');
    expect(calls).toContainEqual(['plugins', 'install', '--link', pluginRoot]);
    expect(calls).toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess', 'true', '--strict-json']);
    expect(installer.residue()).toHaveLength(4);
    await installer.uninstall();
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    expect(installer.residue()).toEqual([]);
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);
  });

  it('refuses a partial or foreign owned-file group instead of overwriting it or leaving a compatibility path', async () => {
    const { installer, pluginRoot } = fixture();
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME), 'foreign plugin');
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(OpenClawPluginInstallFailed);
  });

  it('removes an exact public registration even when a prior interrupted cleanup already removed its whole local file group', async () => {
    const { installer, calls, registerWithoutFiles } = fixture();
    registerWithoutFiles();
    await installer.uninstall();
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    expect(installer.residue()).toEqual([]);
  });
});
