import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ENTRY_FILENAME, OPENCLAW_PLUGIN_ID } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstaller, OpenClawPluginInstallFailed } from './openclaw-plugin-installer.js';
import { WindowsOpenClawPluginInstaller } from './windows-openclaw-plugin-installer.js';
import { queryWindowsOpenClawPluginState } from './windows-openclaw-plugin-observation.js';
import { WindowsOpenClawPluginProbe } from './windows-openclaw-plugin-probe.js';

const roots: string[] = [];

class FailingIdentityOpenClawPluginInstaller extends OpenClawPluginInstaller {
  override applyInstallationIdentity(): void {
    super.applyInstallationIdentity();
    throw new Error('injected post-publication failure');
  }
}

class FailingIdentityWindowsOpenClawPluginInstaller extends WindowsOpenClawPluginInstaller {
  override applyInstallationIdentity(): void {
    super.applyInstallationIdentity();
    throw new Error('injected post-publication failure');
  }
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-installer-'));
  roots.push(root);
  const pluginRoot = join(root, 'data', 'agent-extensions', 'openclaw');
  let installed = false;
  let registrationRoot = pluginRoot;
  let configuredRoots: string[] = [];
  let hooks: Record<string, unknown> | null = null;
  let persistConfigSets = true;
  let persistConfigUnsets = true;
  let beforeNextConfigMutation: (() => void) | null = null;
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
        configuredRoots = [pluginRoot];
        registrationRoot = pluginRoot;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'plugins' && args[1] === 'uninstall') {
        installed = false;
        configuredRoots = [];
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'config' && args[1] === 'set') {
        const mutation = beforeNextConfigMutation;
        beforeNextConfigMutation = null;
        mutation?.();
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
                  load: { paths: configuredRoots },
                  entries: { [OPENCLAW_PLUGIN_ID]: { enabled: installed, ...(hooks === null ? {} : { hooks }) } },
                }),
                stderr: '',
              }
            : { exitCode: 1, stdout: '', stderr: 'Config path not found' }
          : hooks !== null
            ? { exitCode: 0, stdout: JSON.stringify(hooks), stderr: '' }
            : { exitCode: 1, stdout: '', stderr: 'Config path not found' };
      if (args[0] === 'config' && args[1] === 'unset') {
        const mutation = beforeNextConfigMutation;
        beforeNextConfigMutation = null;
        mutation?.();
        if (persistConfigUnsets && hooks !== null) {
          delete hooks[args[2]!.split('.').at(-1)!];
          if (Object.keys(hooks).length === 0) hooks = null;
        }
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
      configuredRoots = [pluginRoot];
    },
    registerForeign: () => {
      installed = true;
      registrationRoot = join(root, 'foreign-openclaw');
      configuredRoots = [registrationRoot];
    },
    selectBeforeExpectedRoot: () => {
      installed = true;
      registrationRoot = join(root, 'old-same-id-openclaw');
      configuredRoots = [registrationRoot, pluginRoot];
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
    beforeNextConfigMutation: (mutation: () => void) => {
      beforeNextConfigMutation = mutation;
    },
    currentHooks: () => hooks,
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

  it('preflights baseline identity before publication and restores only baseline objects created by a failed operation', async () => {
    const foreign = fixture();
    mkdirSync(foreign.pluginRoot, { recursive: true });
    writeFileSync(foreign.expectation.installationIdPath, '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    await expect(new OpenClawPluginInstaller(foreign.expectation, foreign.options).installOrRepair()).rejects.toBeInstanceOf(OpenClawPluginInstallFailed);
    expect(foreign.calls).toEqual([]);
    expect(existsSync(join(foreign.pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);

    const failed = fixture();
    const installer = new FailingIdentityOpenClawPluginInstaller(failed.expectation, failed.options);
    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(OpenClawPluginInstallFailed);
    expect(installer.residue()).toEqual([]);
    expect(failed.calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess']);
    expect(failed.calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowPromptInjection']);
    expect(failed.calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
  });

  it('uses the public linked install and removes its registration and exact owned file group together', async () => {
    const { installer, pluginRoot, calls } = fixture();
    await expect(installer.installOrRepair()).resolves.toBe('3d788285-9e22-4c51-a87e-86a063d06e3b');
    expect(calls).toContainEqual(['plugins', 'install', '--link', pluginRoot]);
    expect(calls).toContainEqual(['config', 'set', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess', 'true', '--strict-json']);
    await expect(installer.residue()).resolves.toHaveLength(6);
    await installer.uninstall();
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess']);
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowPromptInjection']);
    expect(calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    await expect(installer.residue()).resolves.toEqual([]);
    expect(existsSync(join(pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);
  });

  it('preflights Windows identity before public effects and preserves pre-existing publication during rollback', async () => {
    const foreign = fixture();
    mkdirSync(foreign.pluginRoot, { recursive: true });
    writeFileSync(foreign.expectation.installationIdPath, '1c3a67e8-27f7-4e74-83dc-cb3c5dcb4d90\n');
    await expect(new WindowsOpenClawPluginInstaller(foreign.expectation, foreign.options).installOrRepair()).rejects.toBeInstanceOf(
      OpenClawPluginInstallFailed,
    );
    expect(foreign.calls).toEqual([]);
    expect(existsSync(join(foreign.pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(false);

    const failed = fixture();
    const failedInstaller = new FailingIdentityWindowsOpenClawPluginInstaller(failed.expectation, failed.options);
    await expect(failedInstaller.installOrRepair()).rejects.toBeInstanceOf(OpenClawPluginInstallFailed);
    expect(await failedInstaller.residue()).toEqual([]);
    expect(failed.calls).toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);

    const retained = fixture();
    await retained.installer.installOrRepair();
    retained.installer.removeInstallationIdentity();
    const beforeRetryCalls = retained.calls.length;
    await expect(new FailingIdentityWindowsOpenClawPluginInstaller(retained.expectation, retained.options).installOrRepair()).rejects.toBeInstanceOf(
      OpenClawPluginInstallFailed,
    );
    expect(existsSync(join(retained.pluginRoot, OPENCLAW_PLUGIN_ENTRY_FILENAME))).toBe(true);
    expect(await retained.installer.queryRegistration()).toBe(true);
    expect(retained.currentHooks()).toEqual({ allowConversationAccess: true, allowPromptInjection: true });
    expect(retained.calls.slice(beforeRetryCalls)).not.toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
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
    expect(calls.slice(firstRepairCalls)).toEqual([
      ['config', 'get', 'plugins', '--json'],
      ['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json'],
    ]);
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

  it('preserves a user hook key inserted after query and rejects the stale uninstall', async () => {
    const { installer, beforeNextConfigMutation, currentHooks } = fixture();
    await installer.installOrRepair();
    beforeNextConfigMutation(() => {
      currentHooks()!['userConcurrentSetting'] = 'preserve';
    });

    await expect(installer.uninstall()).rejects.toThrow('refusing to replace or remove foreign OpenClaw settings');
    expect(currentHooks()).toEqual({ userConcurrentSetting: 'preserve' });
  });

  it('removes owned hooks even when registration and local files are already absent', async () => {
    const { installer, calls, retainHooksWithoutRegistration } = fixture();
    retainHooksWithoutRegistration();
    await expect(installer.residue()).resolves.toEqual(['plugins.entries.sapilume-openclaw.hooks']);
    await installer.uninstall();
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowConversationAccess']);
    expect(calls).toContainEqual(['config', 'unset', 'plugins.entries.sapilume-openclaw.hooks.allowPromptInjection']);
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

  it('does not report ready or uninstall when an older same-ID root wins before the expected path', async () => {
    const { installer, calls, selectBeforeExpectedRoot } = fixture();
    selectBeforeExpectedRoot();

    await expect(installer.queryRegistration()).resolves.toBe(false);
    await expect(installer.uninstall()).rejects.toThrow('refusing to remove an unverified OpenClaw registration');
    expect(calls).not.toContainEqual(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
  });
});

describe('Windows OpenClaw selected-root observation', () => {
  function runnerFor(paths: readonly string[], selectedRoot: string | null): OpenClawCommandRunner {
    return {
      run: async ({ args }) => {
        if (args[0] === 'config')
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              load: { paths },
              entries: {
                [OPENCLAW_PLUGIN_ID]: {
                  enabled: true,
                  hooks: { allowConversationAccess: true, allowPromptInjection: true },
                },
              },
            }),
            stderr: '',
          };
        if (selectedRoot === null) return { exitCode: 1, stdout: '', stderr: `Plugin not found: ${OPENCLAW_PLUGIN_ID}` };
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: selectedRoot, enabled: true },
            install: { installPath: selectedRoot },
          }),
          stderr: '',
        };
      },
    };
  }

  it.each([
    { label: 'older same-ID root first', order: ['foreign', 'expected'], exact: false },
    { label: 'expected root first', order: ['expected', 'foreign'], exact: true },
    { label: 'only expected root', order: ['expected'], exact: true },
    { label: 'only foreign root', order: ['foreign'], exact: false },
  ])('matches the upstream first-config-rank selected root: $label', async ({ order, exact }) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-root-'));
    roots.push(root);
    const expectedRoot = join(root, 'expected');
    const foreignRoot = join(root, 'foreign');
    const paths = order.map((candidate) => (candidate === 'expected' ? expectedRoot : foreignRoot));

    const state = await queryWindowsOpenClawPluginState(expectedRoot, { runner: runnerFor(paths, paths[0]!) });

    expect(state.registered).toBe(true);
    expect(state.exactRegistration).toBe(exact);
  });

  it('compares the inspected selected root by realpath', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-realpath-'));
    roots.push(root);
    const expectedRoot = join(root, 'expected');
    const aliasRoot = join(root, 'expected-alias');
    mkdirSync(expectedRoot);
    symlinkSync(expectedRoot, aliasRoot, 'junction');

    await expect(queryWindowsOpenClawPluginState(expectedRoot, { runner: runnerFor([aliasRoot], aliasRoot) })).resolves.toMatchObject({
      registered: true,
      exactRegistration: true,
    });
  });

  it('does not trust the path list when inspect cannot select the plugin', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-missing-'));
    roots.push(root);

    await expect(queryWindowsOpenClawPluginState(root, { runner: runnerFor([root], null) })).resolves.toMatchObject({
      registered: false,
      exactRegistration: false,
      enabled: false,
    });
  });

  it('propagates inspect failures instead of inferring exactness from configured paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-error-'));
    roots.push(root);
    const runner = runnerFor([root], root);
    const failingRunner: OpenClawCommandRunner = {
      run: async (input) => (input.args[0] === 'config' ? runner.run(input) : { exitCode: 1, stdout: '', stderr: 'inspect timed out' }),
    };

    await expect(queryWindowsOpenClawPluginState(root, { runner: failingRunner })).rejects.toThrow('plugin inspect failed: inspect timed out');
  });

  it('propagates an inspect timeout instead of inferring exactness from configured paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-selected-timeout-'));
    roots.push(root);
    const runner = runnerFor([root], root);
    const timingOutRunner: OpenClawCommandRunner = {
      run: async (input) => {
        if (input.args[0] === 'config') return runner.run(input);
        throw new Error('inspect timed out');
      },
    };

    await expect(queryWindowsOpenClawPluginState(root, { runner: timingOutRunner })).rejects.toThrow('inspect timed out');
  });
});
