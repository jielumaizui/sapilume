import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ENTRY_FILENAME, OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstaller, OpenClawPluginInstallFailed } from './openclaw-plugin-installer.js';
import { WindowsOpenClawPluginInstaller } from './windows-openclaw-plugin-installer.js';
import { WindowsOpenClawPluginProbe } from './windows-openclaw-plugin-probe.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-installer-'));
  roots.push(root);
  const pluginRoot = join(root, 'data', 'agent-extensions', 'openclaw');
  let installed = false;
  let registrationRoot = pluginRoot;
  let hooks: Record<string, boolean> | null = null;
  let persistConfigSets = true;
  let persistConfigUnsets = true;
  const calls: string[][] = [];
  const runner: OpenClawCommandRunner = {
    run: async ({ args }) => {
      calls.push([...args]);
      if (args[0] === 'plugins' && args[1] === 'inspect')
        return installed
          ? {
              exitCode: 0,
              stdout: JSON.stringify({
                plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: registrationRoot, enabled: true },
                install: { installPath: registrationRoot },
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
      if (args[0] === 'config' && args[1] === 'set') {
        if (persistConfigSets) {
          hooks ??= {};
          hooks[args[2]!.split('.').at(-1)!] = JSON.parse(args[3]!) as boolean;
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'config' && args[1] === 'get')
        return args[2] === 'plugins'
          ? installed || hooks !== null
            ? {
                exitCode: 0,
                stdout: JSON.stringify({
                  load: { paths: installed ? [registrationRoot] : [] },
                  entries: { [OPENCLAW_PLUGIN_ID]: { enabled: installed, ...(hooks === null ? {} : { hooks }) } },
                }),
                stderr: '',
              }
            : { exitCode: 1, stdout: '', stderr: 'Config path not found' }
          : hooks !== null
            ? { exitCode: 0, stdout: JSON.stringify(hooks), stderr: '' }
            : { exitCode: 1, stdout: '', stderr: 'Config path not found' };
      if (args[0] === 'config' && args[1] === 'unset') {
        if (persistConfigUnsets) hooks = null;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const expectation = {
    bridgePluginPath: join(root, 'runtime', 'plugin.js'),
    dataDir: join(root, 'data'),
    installationIdPath: join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
    installationId: '3d788285-9e22-4c51-a87e-86a063d06e3b',
  } as const;
  const options = { runner, environment: {}, executable: 'openclaw-test', platform: 'win32' } as const;
  return {
    root,
    pluginRoot,
    expectation,
    options,
    calls,
    registerWithoutFiles: () => {
      installed = true;
    },
    registerForeign: () => {
      installed = true;
      registrationRoot = join(root, 'foreign-openclaw');
    },
    retainOnlyConversationHook: () => {
      hooks = { allowConversationAccess: true };
    },
    retainHooksWithoutRegistration: () => {
      installed = false;
      hooks = { allowConversationAccess: true, allowPromptInjection: true };
    },
    ignoreConfigSets: () => {
      persistConfigSets = false;
    },
    ignoreConfigUnsets: () => {
      persistConfigUnsets = false;
    },
    persistConfigUnsets: () => {
      persistConfigUnsets = true;
    },
    installer: new WindowsOpenClawPluginInstaller(expectation, options),
    probe: new WindowsOpenClawPluginProbe(expectation, options),
  };
}

describe('OpenClaw plugin installer', () => {
  it('keeps the documented baseline installer lifecycle independent of the Windows config owner', async () => {
    const { expectation, options } = fixture();
    const installer = new OpenClawPluginInstaller(expectation, options);
    await expect(installer.installOrRepair()).resolves.toBe(expectation.installationId);
    await installer.uninstall();
    expect(installer.residue()).toEqual([]);
  });

  it('uses the public linked install and removes its registration and exact owned file group together', async () => {
    const { installer, pluginRoot, calls } = fixture();
    await expect(installer.installOrRepair()).resolves.toBe('3d788285-9e22-4c51-a87e-86a063d06e3b');
    expect(calls).toContainEqual(['plugins', 'install', '--link', pluginRoot]);
    expect(calls).toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess', 'true', '--strict-json']);
    await expect(installer.residue()).resolves.toHaveLength(6);
    await installer.uninstall();
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks']);
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    await expect(installer.residue()).resolves.toEqual([]);
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);
  });

  it('refuses a partial or foreign owned-file group instead of overwriting it or leaving a compatibility path', async () => {
    const { installer, pluginRoot } = fixture();
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME), 'foreign plugin');
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(OpenClawPluginInstallFailed);
  });

  it('resumes an interrupted public hook registration without rewriting the completed hook', async () => {
    const { installer, calls, retainOnlyConversationHook } = fixture();
    retainOnlyConversationHook();
    await expect(installer.installOrRepair()).resolves.toBe('3d788285-9e22-4c51-a87e-86a063d06e3b');
    expect(calls).not.toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess', 'true', '--strict-json']);
    expect(calls).toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowPromptInjection', 'true', '--strict-json']);
  });

  it('reuses one complete public observation when an installation is already exact', async () => {
    const { installer, calls } = fixture();
    await installer.installOrRepair();
    const firstRepairCalls = calls.length;
    await installer.installOrRepair();
    expect(calls.slice(firstRepairCalls)).toEqual([['config', 'get', 'plugins', '--json']]);
  });

  it('rejects a successful config set that OpenClaw does not persist', async () => {
    const { installer, ignoreConfigSets } = fixture();
    ignoreConfigSets();
    await expect(installer.installOrRepair()).rejects.toThrow('required OpenClaw hooks are not enabled');
  });

  it('reports an installed plugin as unconfigured when a required hook is later removed', async () => {
    const { installer, probe, retainOnlyConversationHook } = fixture();
    await installer.installOrRepair();
    retainOnlyConversationHook();
    await expect(installer.queryRegistration()).resolves.toBe(false);
    await expect(probe.probeOpenClawPlugin()).resolves.toEqual({
      configured: false,
      definitionDigest: null,
      error: 'required OpenClaw hooks are not enabled',
    });
  });

  it('keeps owned files after an ignored config unset and converges when uninstall is retried', async () => {
    const { installer, pluginRoot, ignoreConfigUnsets, persistConfigUnsets } = fixture();
    await installer.installOrRepair();
    ignoreConfigUnsets();
    await expect(installer.uninstall()).rejects.toThrow('OpenClaw retained its Sapilume plugin registration or hooks');
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(true);
    expect(await installer.residue()).toHaveLength(5);

    persistConfigUnsets();
    await installer.uninstall();
    await expect(installer.residue()).resolves.toEqual([]);
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);
  });

  it('removes owned hooks even when registration and local files are already absent', async () => {
    const { installer, calls, retainHooksWithoutRegistration } = fixture();
    retainHooksWithoutRegistration();
    await expect(installer.residue()).resolves.toEqual(['plugins.entries.sapilume-openclaw.hooks']);
    await installer.uninstall();
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks']);
    expect(calls).not.toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    await expect(installer.residue()).resolves.toEqual([]);
  });

  it('removes an exact public registration even when a prior interrupted cleanup already removed its whole local file group', async () => {
    const { installer, calls, registerWithoutFiles } = fixture();
    registerWithoutFiles();
    await installer.uninstall();
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    await expect(installer.residue()).resolves.toEqual([]);
  });

  it('refuses a foreign registration instead of treating public hook settings as owned residue', async () => {
    const { installer, registerForeign } = fixture();
    registerForeign();
    await expect(installer.uninstall()).rejects.toThrow('refusing to remove an unverified OpenClaw registration');
  });
});
