import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeExpectedHook } from '../adapters/claude-code/claude-code-hook-definition.js';
import { FileClaudeCodeHookProbe } from '../adapters/claude-code/claude-code-hook-probe.js';
import { FileClinePluginProbe } from '../adapters/cline/cline-plugin-probe.js';
import type { CodexCliRunner } from '../adapters/codex/codex-cli-process.js';
import { CodexPluginInstaller } from '../adapters/codex/codex-plugin-installer.js';
import { FileCodexPluginProbe } from '../adapters/codex/codex-plugin-probe.js';
import type { HermesCliRunner } from '../adapters/hermes/hermes-cli.js';
import { FileHermesPluginProbe } from '../adapters/hermes/hermes-plugin-probe.js';
import type { OpenClawCommandRunner } from '../adapters/openclaw/openclaw-cli.js';
import { createOpenClawPlatformComposition } from '../adapters/openclaw/openclaw-platform-composition.js';
import { OPENCLAW_PLUGIN_ID } from '../adapters/openclaw/openclaw-plugin-definition.js';
import { FileOpenCodePluginProbe } from '../adapters/opencode/opencode-plugin-probe.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { managedAgentPaths, resolveInstallLayout, resolveWindowsInstallLayout } from './install-layout.js';
import { LIFECYCLE_EXTERNAL_EFFECT_KINDS } from './lifecycle-external-effects.js';
import { codexPluginTemplatesDir } from './paths.js';
import { createProductionLifecycleExternalEffects } from './production-lifecycle-external-effects.js';

const unusedCodexRunner: CodexCliRunner = {
  run: () => Promise.reject(new Error('plan must not invoke Codex CLI')),
};
const roots: string[] = [];
afterEach(() => {
  runAllCleanups(
    'production lifecycle external effects fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

describe('production lifecycle external effects', () => {
  it.runIf(process.platform === 'darwin')('writes the native Hermes entry against the managed identity published by the installer', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-macos-hermes-identity-'));
    roots.push(root);
    const home = join(root, 'home');
    const layout = resolveInstallLayout({ HOME: home, HERMES_HOME: join(home, '.hermes') }, join(root, 'installation'));
    const paths = managedAgentPaths(layout);
    const context = { installationId: randomUUID() };
    let enabled = false;
    const hermesRunner: HermesCliRunner = {
      async run({ args }) {
        if (args[1] === 'enable') enabled = true;
        const plugins = enabled ? [{ name: 'sapilume', status: 'enabled', source: 'user', version: '1.0.0', description: 'Sapilume' }] : [];
        return { output: JSON.stringify(plugins), error: null };
      },
    };
    const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, hermesRunner, cliTimeoutMs: 1_000 });
    const planned = await registry.planSubset(['hermes-plugin', 'hermes-installation-identity'], context);
    await registry.applySubset(planned, context);
    expect(readFileSync(paths.hermesInstallationIdPath, 'utf8')).toBe(`${context.installationId}\n`);
    const probe = new FileHermesPluginProbe(
      paths.hermesPluginDir,
      {
        nodePath: paths.nodePath,
        bridgeMainPath: paths.assets['hermes-connector/main.js'],
        dataDir: paths.dataDir,
        installationIdPath: paths.hermesInstallationIdPath,
        installationId: context.installationId,
      },
      { hermesHome: layout.hermesHome, runner: hermesRunner },
    );
    await expect(probe.probeHermesPlugin()).resolves.toMatchObject({ configured: true, damaged: false, error: null });
  });

  if (process.platform === 'win32') {
    it.each([false, true])('restores a disabled Codex plugin through the persisted production plan (cache: %s)', async (cachePresent) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-plugin-prestate-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'));
      const paths = managedAgentPaths(layout);
      cpSync(codexPluginTemplatesDir, paths.assets['codex-marketplace'], { recursive: true });
      const installer = new CodexPluginInstaller(
        { templatesDir: paths.assets['codex-marketplace'], nodePath: paths.nodePath, bridgeMainPath: paths.assets['codex-connector/main.js'] },
        unusedCodexRunner,
      );
      installer.renderMarketplace(paths.codexMarketplace);
      mkdirSync(layout.codexHome, { recursive: true });
      const cacheRoot = join(layout.codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume');
      const cache = join(cacheRoot, '0.1.0');
      if (cachePresent) cpSync(join(paths.codexMarketplace, 'plugins', 'sapilume'), cache, { recursive: true });
      const foreignConfig = '[plugins."foreign@other"]\nenabled = true\n';
      const config = `${foreignConfig}[plugins."sapilume@sapilume-local"]\nenabled = false\n`;
      writeFileSync(join(layout.codexHome, 'config.toml'), config);
      const runner: CodexCliRunner = {
        run: async (args) => {
          expect(args).toEqual(['plugin', 'add', 'sapilume@sapilume-local']);
          cpSync(join(paths.codexMarketplace, 'plugins', 'sapilume'), cache, { recursive: true });
          writeFileSync(join(layout.codexHome, 'config.toml'), `${foreignConfig}[plugins."sapilume@sapilume-local"]\nenabled = true\n`);
          return '';
        },
      };
      const restorePluginConfiguration = async (_home: string, value: { readonly enabled?: boolean } | null): Promise<void> => {
        expect(value).toEqual({ enabled: false });
        writeFileSync(join(layout.codexHome, 'config.toml'), config);
      };
      const registry = () =>
        createProductionLifecycleExternalEffects({
          layout,
          codexRunner: runner,
          codexPluginConfigurationRestorer: restorePluginConfiguration,
          cliTimeoutMs: 1_000,
        });
      const context = { installationId: randomUUID() };
      const planned = await registry().planSubset(['codex-plugin'], context);
      const prepared = await registry().prepareApplySubset(planned, context);
      expect(prepared[0]).toMatchObject({ disposition: 'REPLACE' });
      await registry().applySubset(planned, context);
      await expect(registry().rollbackPreparedPlan(JSON.parse(JSON.stringify(prepared)), context)).resolves.toBeUndefined();
      expect(existsSync(cacheRoot)).toBe(cachePresent);
      expect(readFileSync(join(layout.codexHome, 'config.toml'), 'utf8')).toBe(config);
      await expect(registry().rollbackPreparedPlan(prepared, context)).resolves.toBeUndefined();
    });

    it('does not report orphaned Windows Codex cache cleanup complete when the CLI leaves it behind', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-orphan-cleanup-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'));
      const paths = managedAgentPaths(layout);
      cpSync(codexPluginTemplatesDir, paths.assets['codex-marketplace'], { recursive: true });
      const installer = new CodexPluginInstaller(
        { templatesDir: paths.assets['codex-marketplace'], nodePath: paths.nodePath, bridgeMainPath: paths.assets['codex-connector/main.js'] },
        unusedCodexRunner,
      );
      installer.renderMarketplace(paths.codexMarketplace);
      const cache = join(layout.codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', '0.1.0');
      cpSync(join(paths.codexMarketplace, 'plugins', 'sapilume'), cache, { recursive: true });
      writeFileSync(join(layout.codexHome, 'config.toml'), '');
      const calls: Array<{ args: readonly string[]; home: string }> = [];
      const runner: CodexCliRunner = {
        run: async (args, codexHome) => {
          calls.push({ args, home: codexHome });
          return '';
        },
      };
      const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: runner, cliTimeoutMs: 1_000 });
      const context = { installationId: randomUUID() };
      const planned = await registry.planSubset(['codex-plugin'], context);
      await expect(registry.remove(planned, context)).rejects.toThrow('LIFECYCLE_EXTERNAL_EFFECT_CLEANUP_FAILED');
      expect(calls).toEqual([{ args: ['plugin', 'remove', 'sapilume@sapilume-local'], home: layout.codexHome }]);
      expect(existsSync(cache)).toBe(true);
    });

    it('blocks the production Codex registry until an uncertain CLI mutation reaches its exact close event', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-unsettled-mutation-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'));
      const paths = managedAgentPaths(layout);
      cpSync(codexPluginTemplatesDir, paths.assets['codex-marketplace'], { recursive: true });
      const installer = new CodexPluginInstaller(
        {
          templatesDir: paths.assets['codex-marketplace'],
          nodePath: paths.nodePath,
          bridgeMainPath: paths.assets['codex-connector/main.js'],
        },
        unusedCodexRunner,
      );
      installer.renderMarketplace(paths.codexMarketplace);
      let releaseSettlement!: () => void;
      const processSettlement = new Promise<void>((resolve) => {
        releaseSettlement = resolve;
      });
      let calls = 0;
      const runner: CodexCliRunner = {
        run: async (args, codexHome) => {
          calls += 1;
          expect(args).toEqual(['plugin', 'add', 'sapilume@sapilume-local']);
          const source = join(paths.codexMarketplace, 'plugins', 'sapilume');
          const cache = join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', '0.1.0');
          cpSync(source, cache, { recursive: true });
          mkdirSync(codexHome, { recursive: true });
          writeFileSync(join(codexHome, 'config.toml'), '[plugins."sapilume@sapilume-local"]\nenabled = true\n');
          throw Object.assign(new Error('AGENT_CLI_PROCESS_CLOSE_TIMEOUT'), { processSettlement });
        },
      };
      const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: runner, cliTimeoutMs: 1_000 });
      const context = { installationId: randomUUID() };
      const planned = await registry.planSubset(['codex-plugin'], context);
      const prepared = await registry.prepareApplySubset(planned, context);

      await expect(registry.applySubset(planned, context)).rejects.toMatchObject({
        primaryError: expect.objectContaining({ processSettlement }),
        createdEffects: [],
        cleanupFailures: [],
      });
      await expect(registry.querySubset(planned, context)).rejects.toThrow('native CLI mutation has not settled');
      await expect(registry.rollbackPreparedPlan(prepared, context)).rejects.toThrow('native CLI mutation has not settled');

      releaseSettlement();
      await processSettlement;
      await expect(registry.applySubset(planned, context)).resolves.toEqual(planned);
      await expect(registry.querySubset(planned, context)).resolves.toBe(true);
      expect(calls).toBe(1);
    });

    it('persists and restores an unregistered existing Codex marketplace through the production registry', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-marketplace-prestate-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'));
      const paths = managedAgentPaths(layout);
      cpSync(codexPluginTemplatesDir, paths.assets['codex-marketplace'], { recursive: true });
      const installer = new CodexPluginInstaller(
        {
          templatesDir: paths.assets['codex-marketplace'],
          nodePath: paths.nodePath,
          bridgeMainPath: paths.assets['codex-connector/main.js'],
        },
        unusedCodexRunner,
      );
      installer.renderMarketplace(paths.codexMarketplace);
      const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
      const context = { installationId: randomUUID() };
      const planned = await registry.planSubset(['codex-marketplace'], context);
      const prepared = await registry.prepareApplySubset(planned, context);
      expect(prepared[0]).toMatchObject({ disposition: 'REPLACE' });
      rmSync(installer.marketplaceDefinition(paths.codexMarketplace).files[0]!.path);
      const recovered = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
      await expect(recovered.rollbackPreparedPlan(JSON.parse(JSON.stringify(prepared)), context)).resolves.toBeUndefined();
      for (const file of installer.marketplaceDefinition(paths.codexMarketplace).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
    });

    it.each([0, 1, 2, 3, 4, 5, 6, 7])('restores the original OpenClaw file subset through the production registry (%i)', async (mask) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-native-prestate-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'));
      const paths = managedAgentPaths(layout);
      const context = { installationId: randomUUID() };
      const openClawRunner: OpenClawCommandRunner = {
        run: async () => {
          throw new Error('file effect must not invoke the registration CLI');
        },
      };
      const native = createOpenClawPlatformComposition({
        bridgePluginPath: paths.assets['openclaw-connector/plugin.js'],
        dataDir: paths.dataDir,
        pluginRoot: paths.openClawPluginRoot,
        installationId: context.installationId,
        timeoutMs: 1_000,
        runner: openClawRunner,
      }).lifecycle;
      const files = native.pluginRootDefinition().files;
      mkdirSync(paths.openClawPluginRoot, { recursive: true });
      for (const [index, file] of files.entries()) if ((mask & (1 << index)) !== 0) writeFileSync(file.path, file.content);
      native.applyInstallationIdentity();
      const identity = native.installationIdentityDefinition();
      const before = files.map(({ path }) => (existsSync(path) ? readFileSync(path, 'utf8') : null));
      const registry = () => createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, openClawRunner, cliTimeoutMs: 1_000 });
      const initial = registry();
      const planned = await initial.planSubset(['openclaw-plugin-root'], context);
      const prepared = await initial.prepareApplySubset(planned, context);
      expect(prepared[0]?.disposition).toBe(mask === 0 ? 'REGISTER' : mask === 7 ? 'PRESERVE' : 'REPLACE');
      await initial.applySubset(planned, context);
      expect(files.map(({ path }) => readFileSync(path, 'utf8'))).toEqual(files.map(({ content }) => content));
      await expect(registry().rollbackPreparedPlan(prepared, context)).resolves.toBeUndefined();
      expect(files.map(({ path }) => (existsSync(path) ? readFileSync(path, 'utf8') : null))).toEqual(before);
      expect(readFileSync(identity.path, 'utf8')).toBe(identity.content);
    });

    it('observes registry-rendered Codex cache bytes with stable runtime expectations', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-managed-codex-files-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = {
        ...resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation')),
        templatesDir: join(root, 'unavailable-source-templates'),
      };
      const paths = managedAgentPaths(layout);
      cpSync(codexPluginTemplatesDir, paths.assets['codex-marketplace'], { recursive: true });
      let marketplace: string | null = null;
      let pluginEnabled = false;
      const runner: CodexCliRunner = {
        async run(args, codexHome) {
          expect(codexHome).toBe(layout.codexHome);
          if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') marketplace = args[3]!;
          else if (args.join(' ') === 'plugin add sapilume@sapilume-local') {
            if (marketplace === null) throw new Error('isolated marketplace not registered');
            const source = join(marketplace, 'plugins', 'sapilume');
            const manifest = JSON.parse(readFileSync(join(source, '.codex-plugin', 'plugin.json'), 'utf8')) as { version: string };
            cpSync(source, join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', manifest.version), { recursive: true });
            pluginEnabled = true;
          } else throw new Error(`unexpected isolated Codex command: ${args.join(' ')}`);
          mkdirSync(codexHome, { recursive: true });
          writeFileSync(
            join(codexHome, 'config.toml'),
            `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(marketplace)}\n` +
              (pluginEnabled ? '\n[plugins."sapilume@sapilume-local"]\nenabled = true\n' : ''),
          );
          return '';
        },
      };
      const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: runner, cliTimeoutMs: 1_000 });
      const context = { installationId: randomUUID() };
      const planned = await registry.planSubset(['codex-marketplace', 'codex-plugin'], context);
      await registry.applySubset(planned, context);
      expect(
        await new FileCodexPluginProbe(layout.codexHome, {
          nodePath: paths.nodePath,
          bridgeMainPath: paths.assets['codex-connector/main.js'],
          templatesDir: paths.assets['codex-marketplace'],
        }).probeCodexPlugin(),
      ).toMatchObject({ pluginInstalled: true, pluginEnabled: true, mcpServerConfigured: true, error: null });
      expect(
        await new FileCodexPluginProbe(layout.codexHome, {
          nodePath: layout.nodePath,
          bridgeMainPath: layout.bridgeMainPath,
          templatesDir: layout.templatesDir,
        }).probeCodexPlugin(),
      ).toMatchObject({ mcpServerConfigured: false });
    });

    it('observes registry-created OpenClaw files and rejects a foreign public registration root', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-managed-openclaw-files-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'));
      const paths = managedAgentPaths(layout);
      let registeredRoot: string | null = null;
      let hooks: Record<string, boolean> | null = null;
      const runner: OpenClawCommandRunner = {
        async run({ args, environment }) {
          expect(environment?.['OPENCLAW_STATE_DIR']).toBe(layout.openClawStateDir);
          expect(environment?.['OPENCLAW_CONFIG_PATH']).toBe(layout.openClawConfigPath);
          if (args[0] === 'plugins' && args[1] === 'registry')
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                state: 'fresh',
                persisted: {
                  installRecords:
                    registeredRoot === null
                      ? {}
                      : {
                          [OPENCLAW_PLUGIN_ID]: { source: 'path', sourcePath: registeredRoot, installPath: registeredRoot },
                        },
                },
              }),
            };
          if (args[0] === 'plugins' && args[1] === 'inspect')
            return registeredRoot === null
              ? { exitCode: 1, stdout: '', stderr: 'Plugin not found: sapilume-openclaw' }
              : {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    plugin: { id: OPENCLAW_PLUGIN_ID, rootDir: registeredRoot, enabled: true },
                    install: { installPath: registeredRoot },
                  }),
                  stderr: '',
                };
          if (args[0] === 'plugins' && args[1] === 'install') {
            expect(args).toContain(paths.openClawPluginRoot);
            registeredRoot = paths.openClawPluginRoot;
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (args[0] === 'config' && args[1] === 'set') {
            hooks ??= {};
            hooks[args[2]!.split('.').at(-1)!] = JSON.parse(args[3]!) as boolean;
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (args[0] === 'config' && args[1] === 'get') {
            if (registeredRoot === null && hooks === null) return { exitCode: 1, stdout: '', stderr: 'Config path not found' };
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                args[2] === 'plugins'
                  ? {
                      load: { paths: registeredRoot === null ? [] : [registeredRoot] },
                      entries: { [OPENCLAW_PLUGIN_ID]: { enabled: registeredRoot !== null, ...(hooks === null ? {} : { hooks }) } },
                    }
                  : hooks,
              ),
              stderr: '',
            };
          }
          throw new Error(`unexpected isolated OpenClaw command: ${args.join(' ')}`);
        },
      };
      const context = { installationId: randomUUID() };
      const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, openClawRunner: runner, cliTimeoutMs: 1_000 });
      const planned = await registry.planSubset(['openclaw-plugin-root', 'openclaw-plugin-registration', 'openclaw-installation-identity'], context);
      await registry.applySubset(planned, context);
      expect(registeredRoot).toBe(paths.openClawPluginRoot);
      expect(hooks).toEqual({ allowConversationAccess: true, allowPromptInjection: true });
      const probe = createOpenClawPlatformComposition({
        bridgePluginPath: paths.assets['openclaw-connector/plugin.js'],
        dataDir: paths.dataDir,
        pluginRoot: paths.openClawPluginRoot,
        installationId: context.installationId,
        timeoutMs: 1_000,
        environment: { OPENCLAW_STATE_DIR: layout.openClawStateDir, OPENCLAW_CONFIG_PATH: layout.openClawConfigPath },
        runner,
      }).probes.plugin;
      expect(await probe.probeOpenClawPlugin()).toMatchObject({ configured: true, error: null });
      registeredRoot = join(root, 'foreign-plugin');
      expect(await probe.probeOpenClawPlugin()).toMatchObject({ configured: false });
    });

    it('observes real managed Claude, OpenCode, Cline and Hermes files using the shared installation paths', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-managed-probe-files-'));
      roots.push(root);
      const home = join(root, 'home');
      const layout = resolveWindowsInstallLayout(
        { USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local'), CLINE_HOME: join(home, '.cline') },
        join(root, 'installation'),
      );
      const paths = managedAgentPaths(layout);
      const context = { installationId: randomUUID() };
      let hermesEnabled = false;
      const hermesCalls: string[] = [];
      const hermesRunner: HermesCliRunner = {
        async run(input) {
          expect(input.hermesHome).toBe(layout.hermesHome);
          hermesCalls.push(input.args.join(' '));
          if (input.args[1] === 'list')
            return {
              output: JSON.stringify(hermesEnabled ? [{ name: 'sapilume', status: 'enabled', source: 'user', version: '1.0.0', description: 'Sapilume' }] : []),
              error: null,
            };
          if (input.args[1] === 'enable') hermesEnabled = true;
          else if (input.args[1] === 'disable') hermesEnabled = false;
          else throw new Error('unexpected isolated Hermes command');
          return { output: 'ok', error: null };
        },
      };
      const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, hermesRunner, cliTimeoutMs: 1_000 });
      const planned = await registry.planSubset(
        [
          'claude-code-hooks',
          'claude-code-installation-identity',
          'opencode-plugin',
          'opencode-installation-identity',
          'cline-plugin',
          'cline-session-shutdown-hook',
          'cline-installation-identity',
          'hermes-plugin',
          'hermes-installation-identity',
        ],
        context,
      );
      await registry.applySubset(planned, context);
      const claude = new FileClaudeCodeHookProbe(layout.claudeCodeHome, {
        nodePath: paths.nodePath,
        bridgeMainPath: paths.assets['claude-code-connector/main.js'],
      });
      const openCodeExpectation = {
        bridgePluginPath: paths.assets['opencode-connector/plugin.js'],
        dataDir: paths.dataDir,
        installationIdPath: paths.openCodeInstallationIdPath,
        installationId: context.installationId,
      };
      const clineExpectation = {
        bridgePluginPath: paths.assets['cline-connector/plugin.js'],
        dataDir: paths.dataDir,
        installationIdPath: paths.clineInstallationIdPath,
        installationId: context.installationId,
      };
      expect(await claude.probeClaudeCodeHooks()).toMatchObject({ configured: true, error: null });
      expect(await new FileOpenCodePluginProbe(paths.openCodePluginDir, openCodeExpectation).probeOpenCodePlugin()).toMatchObject({
        configured: true,
        error: null,
      });
      expect(await new FileClinePluginProbe(paths.clinePluginDir, clineExpectation).probeClinePlugin()).toMatchObject({ configured: true, error: null });
      const hermesExpectation = {
        nodePath: paths.nodePath,
        bridgeMainPath: paths.assets['hermes-connector/main.js'],
        dataDir: paths.dataDir,
        installationIdPath: paths.hermesInstallationIdPath,
        installationId: context.installationId,
      };
      const hermes = new FileHermesPluginProbe(paths.hermesPluginDir, hermesExpectation, { hermesHome: layout.hermesHome, runner: hermesRunner });
      expect(await hermes.probeHermesPlugin()).toMatchObject({ configured: true, damaged: false, error: null });
      const callsBeforeDamagedProbe = hermesCalls.length;
      writeFileSync(join(paths.hermesPluginDir, '__init__.py'), '# isolated foreign plugin\n');
      expect(await hermes.probeHermesPlugin()).toMatchObject({ configured: false, damaged: true });
      expect(hermesCalls).toHaveLength(callsBeforeDamagedProbe);
      expect(
        await new FileOpenCodePluginProbe(paths.openCodePluginDir, { ...openCodeExpectation, installationId: randomUUID() }).probeOpenCodePlugin(),
      ).toMatchObject({ configured: false });
      expect(await new FileClinePluginProbe(paths.clinePluginDir, { ...clineExpectation, dataDir: layout.dataDir }).probeClinePlugin()).toMatchObject({
        configured: false,
      });
      expect(
        await new FileClaudeCodeHookProbe(layout.claudeCodeHome, {
          nodePath: layout.nodePath,
          bridgeMainPath: layout.claudeCodeBridgeMainPath,
        }).probeClaudeCodeHooks(),
      ).toMatchObject({ configured: false });
    });
  }

  it('plans the complete frozen denominator from control assets and installation-scoped identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    const templates = join(layout.externalAssetsRoot, 'codex-marketplace');
    mkdirSync(templates, { recursive: true });
    for (const name of ['marketplace.json', 'plugin.json', 'mcp.json', 'hooks.json']) {
      const content =
        name === 'hooks.json'
          ? JSON.stringify({
              hooks: {
                SessionStart: [
                  {
                    hooks: [{ type: 'command', command: '__SAPILUME_HOOK_COMMAND__' }],
                  },
                ],
              },
            })
          : `${name}:__SAPILUME_NODE__:__SAPILUME_BRIDGE_MAIN__:__SAPILUME_PLUGIN_VERSION__\n`;
      writeFileSync(join(templates, name), content);
    }
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    const registry = createProductionLifecycleExternalEffects({
      layout,
      codexRunner: unusedCodexRunner,
      cliTimeoutMs: 1_000,
    });
    const first = await registry.plan({ installationId: payload.launcherControl.installationId });
    expect(first.map(({ kind }) => kind)).toEqual(
      LIFECYCLE_EXTERNAL_EFFECT_KINDS.filter((kind) => process.platform === 'darwin' || process.platform === 'win32' || !kind.startsWith('workbuddy-')),
    );
    expect(first).toHaveLength(process.platform === 'darwin' || process.platform === 'win32' ? 17 : 14);
    expect(first.every(({ definitionDigest }) => /^sha256:[0-9a-f]{64}$/u.test(definitionDigest))).toBe(true);
    expect(first.find(({ kind }) => kind === 'codex-marketplace')?.objectRef).toBe(join(layout.controlRoot, 'codex-marketplace'));
    expect(first.find(({ kind }) => kind === 'openclaw-plugin-root')?.objectRef.startsWith(layout.controlRoot)).toBe(true);

    const second = await registry.plan({ installationId: randomUUID() });
    const identityKinds = new Set(LIFECYCLE_EXTERNAL_EFFECT_KINDS.filter((kind) => kind.endsWith('installation-identity')));
    for (let index = 0; index < first.length; index += 1) {
      expect(second[index]!.objectRef).toBe(first[index]!.objectRef);
      if (identityKinds.has(first[index]!.kind)) {
        expect(second[index]!.definitionDigest).not.toBe(first[index]!.definitionDigest);
      }
    }
  });

  it('routes owned partial Claude hooks through exact cleanup and preserves foreign entries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-partial-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    const context = { installationId: payload.launcherControl.installationId };
    const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
    const planned = await registry.planSubset(['claude-code-hooks'], context);
    const expectation = {
      nodePath: layout.stableRuntimeEntrypointPath,
      bridgeMainPath: join(layout.externalAssetsRoot, 'claude-code-connector', 'main.js'),
    };
    mkdirSync(layout.claudeCodeHome, { recursive: true });
    const settingsPath = join(layout.claudeCodeHome, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [claudeCodeExpectedHook(expectation, 'SessionStart')],
          SessionEnd: [{ hooks: [{ type: 'command', command: 'foreign-hook' }] }],
        },
      }),
    );

    if (process.platform === 'win32') {
      const original = JSON.parse(readFileSync(settingsPath, 'utf8'));
      const prepared = await registry.prepareApplySubset(planned, context);
      expect(prepared).toEqual([expect.objectContaining({ disposition: 'REPLACE', beforeState: expect.any(String) })]);
      await registry.applySubset(planned, context);
      expect(await registry.querySubset(planned, context)).toBe(true);
      const recovered = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
      await expect(recovered.rollbackPreparedPlan(JSON.parse(JSON.stringify(prepared)), context)).resolves.toBeUndefined();
      expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual(original);
    }
    await registry.remove(planned, context);

    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({
      hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'foreign-hook' }] }] },
    });
  });

  it.runIf(process.platform === 'win32')('rolls back newly registered Windows Claude hooks while preserving shared profile content', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-claude-register-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    const context = { installationId: payload.launcherControl.installationId };
    const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
    const planned = await registry.planSubset(['claude-code-hooks'], context);
    expect(existsSync(layout.claudeCodeHome)).toBe(false);
    const preparing = registry.prepareApplySubset(planned, context);
    await expect(preparing).resolves.toEqual([expect.objectContaining({ disposition: 'REGISTER' })]);
    const prepared = await preparing;
    expect(existsSync(layout.claudeCodeHome)).toBe(false);
    await registry.applySubset(planned, context);
    const settingsPath = join(layout.claudeCodeHome, 'settings.json');
    const installed = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, unknown[]> };
    const foreign = { hooks: [{ type: 'command', command: 'user-command-created-during-install' }] };
    installed.hooks['SessionStart']!.push(foreign);
    writeFileSync(settingsPath, JSON.stringify({ ...installed, userPreference: 'keep' }));
    const recovered = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
    await expect(recovered.rollbackPreparedPlan(JSON.parse(JSON.stringify(prepared)), context)).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ userPreference: 'keep', hooks: { SessionStart: [foreign] } });
    expect(await recovered.querySubset(planned, context)).toBe(false);
    const retainedBytes = readFileSync(settingsPath, 'utf8');
    await expect(recovered.rollbackPreparedPlan(prepared, context)).resolves.toBeUndefined();
    expect(readFileSync(settingsPath, 'utf8')).toBe(retainedBytes);
  });

  it('preflights every Cline effect before publishing into a profile with a foreign identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-production-effects-cline-preflight-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home'), CLINE_HOME: join(root, 'cline-profile') }, join(root, 'installation'));
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    const context = { installationId: payload.launcherControl.installationId };
    const registry = createProductionLifecycleExternalEffects({ layout, codexRunner: unusedCodexRunner, cliTimeoutMs: 1_000 });
    const planned = await registry.planSubset(['cline-plugin', 'cline-session-shutdown-hook', 'cline-installation-identity'], context);
    const pluginPath = join(layout.clineHome, 'plugins', 'sapilume.js');
    const hookPath = join(layout.clineHome, 'hooks', 'SessionShutdown.js');
    const identityPath = join(layout.clineHome, 'plugins', CLINE_INSTALLATION_ID_FILENAME);
    mkdirSync(join(layout.clineHome, 'plugins'), { recursive: true });
    writeFileSync(identityPath, 'foreign-cline-installation\n');

    await expect(registry.prepareApplySubset(planned, context)).rejects.toThrow(/refusing to overwrite|not Sapilume-owned|file is not Sapilume-owned/u);

    expect(existsSync(pluginPath)).toBe(false);
    expect(existsSync(hookPath)).toBe(false);
    expect(readFileSync(identityPath, 'utf8')).toBe('foreign-cline-installation\n');
  });
});
