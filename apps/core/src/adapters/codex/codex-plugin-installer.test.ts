import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../../composition/paths.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { type CodexCliRunner, ProcessCodexCliRunner } from './codex-cli-process.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CodexPluginInstaller, type CodexPluginLayout, marketplaceRenderArtifactPaths } from './codex-plugin-installer.js';
import { FileCodexPluginProbe } from './codex-plugin-probe.js';

const describeMacosRealCodex = process.platform === 'darwin' ? describe : describe.skip;

/**
 * Integration tests drive the real Codex CLI against an isolated CODEX_HOME.
 * The real user profile is never touched.
 */
describeMacosRealCodex('CodexPluginInstaller (macOS real Codex CLI, isolated CODEX_HOME)', () => {
  let scratch: string;
  let codexHome: string;
  let marketplaceDir: string;
  let installer: CodexPluginInstaller;
  let resources: TestProcessResourceOwner;

  const layout: CodexPluginLayout = {
    templatesDir: codexPluginTemplatesDir,
    nodePath: process.execPath,
    bridgeMainPath: defaultCodexBridgeMainPath,
    pluginVersion: '0.1.0',
  };

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'sapilume-installer-'));
    codexHome = join(scratch, 'codex-home');
    marketplaceDir = join(scratch, 'marketplace');
    installer = new CodexPluginInstaller(layout, new ProcessCodexCliRunner(30_000));
    resources = new TestProcessResourceOwner();
  });

  afterEach(async () => {
    await resources.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  async function status() {
    return new FileCodexPluginProbe(codexHome, {
      nodePath: layout.nodePath,
      bridgeMainPath: layout.bridgeMainPath,
    }).probeCodexPlugin();
  }

  function writeRegisteredConfig(source: string = marketplaceDir): void {
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      join(codexHome, 'config.toml'),
      `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = "${source}"\n\n[plugins."sapilume@sapilume-local"]\nenabled = true\n`,
    );
  }

  it('installs marketplace and plugin through the official command surface', { timeout: 60_000 }, async () => {
    const after = await installer.install(codexHome, marketplaceDir);

    expect(after).toMatchObject({
      marketplaceRegistered: true,
      marketplaceSource: realpathSync(marketplaceDir),
      pluginRegistered: true,
      cachePresent: true,
      pluginInstalled: true,
      pluginEnabled: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
      error: null,
    });
    expect(after.definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);

    // The rendered hook commands point at the absolute bridge entry.
    const cachedHooks = readFileSync(join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', '0.1.0', 'hooks', 'hooks.json'), 'utf8');
    expect(cachedHooks).toContain(defaultCodexBridgeMainPath);
    expect(cachedHooks).toContain(process.execPath);
  });

  it('keeps the previous marketplace tree when rendering the replacement fails', () => {
    mkdirSync(marketplaceDir, { recursive: true });
    writeFileSync(join(marketplaceDir, 'keep.txt'), 'previous-tree');
    const broken = new CodexPluginInstaller({ ...layout, templatesDir: join(scratch, 'missing-templates') }, new ProcessCodexCliRunner(30_000));

    expect(() => broken.renderMarketplace(marketplaceDir)).toThrow();
    expect(readFileSync(join(marketplaceDir, 'keep.txt'), 'utf8')).toBe('previous-tree');
    expect(readdirSync(scratch).some((name) => name.includes('.render-'))).toBe(false);
  });

  it('recovers the current interrupted render state before a retry', () => {
    const broken = new CodexPluginInstaller({ ...layout, templatesDir: join(scratch, 'missing-templates') }, new ProcessCodexCliRunner(30_000));
    const fixedPrevious = `${marketplaceDir}.previous`;
    mkdirSync(fixedPrevious, { recursive: true });
    writeFileSync(join(fixedPrevious, 'keep.txt'), 'fixed-previous');
    mkdirSync(`${marketplaceDir}.rendering`, { recursive: true });

    expect(() => broken.renderMarketplace(marketplaceDir)).toThrow();
    expect(readFileSync(join(marketplaceDir, 'keep.txt'), 'utf8')).toBe('fixed-previous');
    expect(
      marketplaceRenderArtifactPaths(marketplaceDir)
        .filter((artifact) => artifact !== marketplaceDir)
        .some((artifact) => existsSync(artifact)),
    ).toBe(false);
  });

  it('is idempotent across repeated installs', { timeout: 90_000 }, async () => {
    await installer.install(codexHome, marketplaceDir);
    const second = await installer.install(codexHome, marketplaceDir);

    expect(second).toMatchObject({ pluginInstalled: true, installedVersion: '0.1.0' });
  });

  it('replaces a same-name marketplace that points at the wrong render tree', {
    timeout: 90_000,
  }, async () => {
    const wrongMarketplaceDir = join(scratch, 'wrong-marketplace');
    mkdirSync(codexHome, { recursive: true });
    installer.renderMarketplace(wrongMarketplaceDir);
    const runner = new ProcessCodexCliRunner(30_000);
    await runner.run(['plugin', 'marketplace', 'add', wrongMarketplaceDir], codexHome);
    await runner.run(['plugin', 'add', 'sapilume@sapilume-local'], codexHome);

    await installer.install(codexHome, marketplaceDir);

    const config = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    expect(config).toContain(`source = "${realpathSync(marketplaceDir)}"`);
    expect(config).not.toContain(`source = "${realpathSync(wrongMarketplaceDir)}"`);
    expect(await status()).toMatchObject({ pluginInstalled: true, error: null });
  });

  it('rejects a successful CLI exit when the registered marketplace source did not change', async () => {
    const wrongMarketplaceDir = join(scratch, 'wrong-marketplace');
    installer.renderMarketplace(wrongMarketplaceDir);
    writeRegisteredConfig(wrongMarketplaceDir);
    const cacheDir = join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', '0.1.0');
    mkdirSync(cacheDir, { recursive: true });
    cpSync(join(wrongMarketplaceDir, 'plugins', 'sapilume'), cacheDir, {
      recursive: true,
    });
    const calls: string[][] = [];
    const lyingRunner: CodexCliRunner = {
      run: (args) => {
        calls.push(args);
        return Promise.resolve('success without mutation');
      },
    };

    await expect(new CodexPluginInstaller(layout, lyingRunner).install(codexHome, marketplaceDir)).rejects.toThrow(/marketplace source mismatch/);
    expect(calls).toEqual([
      ['plugin', 'remove', 'sapilume@sapilume-local'],
      ['plugin', 'marketplace', 'remove', 'sapilume-local'],
      ['plugin', 'marketplace', 'add', marketplaceDir],
      ['plugin', 'add', 'sapilume@sapilume-local'],
    ]);
  });

  it('repairs a damaged cache copy by reinstalling', { timeout: 90_000 }, async () => {
    await installer.install(codexHome, marketplaceDir);
    rmSync(join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume'), { recursive: true, force: true });
    expect((await status()).pluginInstalled).toBe(false);

    const repaired = await installer.install(codexHome, marketplaceDir);
    expect(repaired).toMatchObject({ pluginInstalled: true, installedVersion: '0.1.0' });
  });

  it('upgrades the plugin to a newly rendered version', { timeout: 90_000 }, async () => {
    await installer.install(codexHome, marketplaceDir);

    const upgraded = new CodexPluginInstaller({ ...layout, pluginVersion: '0.2.0' }, new ProcessCodexCliRunner(30_000));
    const after = await upgraded.install(codexHome, marketplaceDir);
    expect(after.installedVersion).toBe('0.2.0');
  });

  it('uninstalls plugin and marketplace completely', { timeout: 90_000 }, async () => {
    await installer.install(codexHome, marketplaceDir);
    await installer.uninstall(codexHome);

    const after = await status();
    expect(after.pluginInstalled).toBe(false);
    expect(after.marketplaceRegistered).toBe(false);
  });

  it('stops repair at the original plugin-remove failure instead of adding around it', async () => {
    writeRegisteredConfig();
    const calls: string[][] = [];
    const runner: CodexCliRunner = {
      run: (args) => {
        calls.push(args);
        return Promise.reject(new Error('official remove failed'));
      },
    };
    const failing = new CodexPluginInstaller(layout, runner);

    await expect(failing.install(codexHome, marketplaceDir)).rejects.toThrow('official remove failed');
    expect(calls).toEqual([['plugin', 'remove', 'sapilume@sapilume-local']]);
  });

  it('stops uninstall when the registered plugin cannot be removed', async () => {
    writeRegisteredConfig();
    const calls: string[][] = [];
    const runner: CodexCliRunner = {
      run: (args) => {
        calls.push(args);
        return Promise.reject(new Error('official remove failed'));
      },
    };
    const failing = new CodexPluginInstaller(layout, runner);

    await expect(failing.uninstall(codexHome)).rejects.toThrow('official remove failed');
    expect(calls).toEqual([['plugin', 'remove', 'sapilume@sapilume-local']]);
  });

  it('removes a journaled retired plugin and marketplace without rewriting its historical render', async () => {
    writeRegisteredConfig();
    mkdirSync(marketplaceDir, { recursive: true });
    writeFileSync(join(marketplaceDir, 'historical.txt'), 'retired marketplace bytes');
    const calls: string[][] = [];
    const retired = new CodexPluginInstaller(layout, {
      run: (args) => {
        calls.push(args);
        return Promise.resolve('');
      },
    });

    await retired.removeRetiredPlugin(codexHome);
    await retired.removeRetiredMarketplace(codexHome, marketplaceDir);

    expect(calls).toEqual([
      ['plugin', 'remove', 'sapilume@sapilume-local'],
      ['plugin', 'marketplace', 'remove', 'sapilume-local'],
    ]);
    expect(readFileSync(join(marketplaceDir, 'historical.txt'), 'utf8')).toBe('retired marketplace bytes');
  });

  it('refuses retired marketplace cleanup when the registered source is another root', async () => {
    const foreign = join(scratch, 'foreign-marketplace');
    writeRegisteredConfig(foreign);
    const calls: string[][] = [];
    const retired = new CodexPluginInstaller(layout, {
      run: (args) => {
        calls.push(args);
        return Promise.resolve('');
      },
    });

    await expect(retired.removeRetiredMarketplace(codexHome, marketplaceDir)).rejects.toThrow(
      'refusing to remove a retired marketplace registered from another root',
    );
    expect(calls).toEqual([]);
  });

  it('fails closed before uninstall when the profile cannot be probed', async () => {
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(codexHome, 'config.toml'));
    const calls: string[][] = [];
    const failing = new CodexPluginInstaller(layout, {
      run: (args) => {
        calls.push(args);
        return Promise.resolve('');
      },
    });

    await expect(failing.uninstall(codexHome)).rejects.toThrow(/cannot prove the pre-uninstall plugin state/);
    expect(calls).toEqual([]);
  });

  it('fails uninstall when a malformed cache directory remains', async () => {
    mkdirSync(join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume'), { recursive: true });
    const calls: string[][] = [];
    const failing = new CodexPluginInstaller(layout, {
      run: (args) => {
        calls.push(args);
        return Promise.resolve('');
      },
    });

    await expect(failing.uninstall(codexHome)).rejects.toThrow(/cache or marketplace still present/);
    expect(calls).toEqual([]);
  });

  it('fails closed when post-uninstall verification itself becomes unreadable', async () => {
    writeRegisteredConfig();
    const calls: string[][] = [];
    const failing = new CodexPluginInstaller(layout, {
      run: (args) => {
        calls.push(args);
        if (args[1] === 'marketplace') {
          rmSync(join(codexHome, 'config.toml'));
          mkdirSync(join(codexHome, 'config.toml'));
        }
        return Promise.resolve('');
      },
    });

    await expect(failing.uninstall(codexHome)).rejects.toThrow(/cannot verify plugin removal/);
    expect(calls).toEqual([
      ['plugin', 'remove', 'sapilume@sapilume-local'],
      ['plugin', 'marketplace', 'remove', 'sapilume-local'],
    ]);
  });

  it('runs the packaged bridge through a real Hook without starting an unmanaged core', {
    timeout: 90_000,
  }, async () => {
    await installer.install(codexHome, marketplaceDir);

    // With the documented one-off trust bypass, Codex invokes the packaged
    // bridge command (absolute node + dist/main.js --hook). No LaunchAgent is
    // installed in this isolated HOME, so the fail-open Hook must complete
    // without using the removed bare-process fallback.
    const workDir = join(scratch, 'work');
    mkdirSync(workDir, { recursive: true });
    // The packaged bridge runs with a fully isolated environment; if it
    // kickstarts a core, that core lives only inside the scratch dir and is
    // collected below.
    const bridgeDataDir = join(scratch, 'bridge-data');
    resources.trackRuntime(bridgeDataDir);
    const evidence = await new Promise<{ completed: boolean; log: string }>((resolveRun, rejectRun) => {
      const child = resources.trackChild(
        spawn('codex', ['exec', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', 'hi'], {
          env: {
            ...process.env,
            HOME: scratch,
            CODEX_HOME: codexHome,
            SAPILUME_DATA_DIR: bridgeDataDir,
          },
          cwd: workDir,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
        true,
      );
      const output: Buffer[] = [];
      child.stderr.on('data', (chunk: Buffer) => output.push(chunk));
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      const startedAt = Date.now();
      let finishing = false;
      const finish = async (completed: boolean): Promise<void> => {
        if (finishing) return;
        finishing = true;
        clearInterval(poll);
        await resources.stopChild(child);
        resolveRun({ completed, log: Buffer.concat(output).toString('utf8') });
      };
      const poll = setInterval(() => {
        const log = Buffer.concat(output).toString('utf8');
        const completed = log.includes('hook: SessionStart Completed');
        if (completed || Date.now() - startedAt > 30_000) {
          void finish(completed).catch(rejectRun);
        }
      }, 250);
      child.once('close', () => {
        void finish(Buffer.concat(output).toString('utf8').includes('hook: SessionStart Completed')).catch(rejectRun);
      });
    });

    await resources.stopRuntime(bridgeDataDir);

    expect(evidence.completed).toBe(true);
    expect(evidence.log).not.toContain('hook: SessionStart Failed');
    expect(existsSync(join(bridgeDataDir, RUNTIME_DESCRIPTOR_FILENAME))).toBe(false);
  });
});

/**
 * Hook trust behavior through real Codex runs. A marker plugin (not the
 * product plugin) proves the trust gate: untrusted hooks never run; the
 * documented one-off bypass runs them. SessionStart fires before the model
 * call, so no working model credentials are needed.
 */
describeMacosRealCodex('Codex hook trust gate (macOS real Codex CLI, isolated CODEX_HOME)', () => {
  let scratch: string;
  let codexHome: string;
  let markerFile: string;
  let resources: TestProcessResourceOwner;

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'sapilume-trust-'));
    codexHome = join(scratch, 'codex-home');
    markerFile = join(scratch, 'hook-ran.marker');
    resources = new TestProcessResourceOwner();
    mkdirSync(codexHome, { recursive: true });

    // A minimal marker marketplace: one plugin whose SessionStart hook
    // writes a marker file when it actually runs.
    const marketplace = join(scratch, 'marker-marketplace');
    mkdirSync(join(marketplace, '.agents', 'plugins'), { recursive: true });
    mkdirSync(join(marketplace, 'plugins', 'marker', '.codex-plugin'), { recursive: true });
    mkdirSync(join(marketplace, 'plugins', 'marker', 'hooks'), { recursive: true });
    writeFileSync(
      join(marketplace, '.agents', 'plugins', 'marketplace.json'),
      JSON.stringify({
        name: 'marker-marketplace',
        plugins: [
          {
            name: 'marker',
            source: { source: 'local', path: './plugins/marker' },
            policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
            category: 'Productivity',
          },
        ],
      }),
    );
    writeFileSync(
      join(marketplace, 'plugins', 'marker', '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'marker', version: '0.0.1', description: 'trust probe' }),
    );
    writeFileSync(
      join(marketplace, 'plugins', 'marker', 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: `/bin/sh -c 'echo ran >> "${markerFile}"'`,
                },
              ],
            },
          ],
        },
      }),
    );

    const runner = new ProcessCodexCliRunner(30_000);
    await runner.run(['plugin', 'marketplace', 'add', marketplace], codexHome);
    await runner.run(['plugin', 'add', 'marker@marker-marketplace'], codexHome);
  });

  afterEach(async () => {
    await resources.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  function runExec(extraArgs: string[]): Promise<{ markerWritten: boolean; log: string }> {
    return new Promise((resolveRun, rejectRun) => {
      const workDir = join(scratch, 'work');
      mkdirSync(workDir, { recursive: true });
      const child = resources.trackChild(
        spawn('codex', ['exec', '--skip-git-repo-check', ...extraArgs, 'hi'], {
          env: { ...process.env, CODEX_HOME: codexHome },
          cwd: workDir,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
        true,
      );
      const stderr: Buffer[] = [];
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      const startedAt = Date.now();
      let settled = false;
      const finish = async (): Promise<void> => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        await resources.stopChild(child);
        resolveRun({
          markerWritten: existsSync(markerFile),
          log: Buffer.concat(stderr).toString('utf8'),
        });
      };
      const poll = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (existsSync(markerFile) || elapsed > 20_000) {
          void finish().catch(rejectRun);
        }
      }, 250);
      // A completed process is authoritative: it cannot run another Hook.
      // Resolving on close avoids an unconditional 20-second wait and keeps
      // the real-CLI proof bounded when the full suite is under load.
      child.once('close', () => void finish().catch(rejectRun));
      child.once('error', () => void finish().catch(rejectRun));
    });
  }

  it('skips untrusted plugin hooks and runs them only with the documented bypass', {
    timeout: 90_000,
  }, async () => {
    const untrusted = await runExec([]);
    expect(untrusted.markerWritten).toBe(false);
    expect(untrusted.log).not.toContain('hook: SessionStart');

    const bypassed = await runExec(['--dangerously-bypass-hook-trust']);
    expect(bypassed.markerWritten).toBe(true);
  });
});

describe('CodexPluginInstaller marketplace render (platform-neutral)', () => {
  it('keeps the macOS hooks template byte-exact and renders the exact Windows command override', () => {
    // Windows node/bridge paths contain backslashes; raw substitution used to
    // corrupt hooks.json ("Bad escaped character"). JSON.parse must accept the
    // render on every host and the command must still carry the exact paths.
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-render-'));
    try {
      const layout: CodexPluginLayout = {
        templatesDir: codexPluginTemplatesDir,
        nodePath: process.execPath,
        bridgeMainPath: defaultCodexBridgeMainPath,
        pluginVersion: '0.1.0',
      };
      const render = (platform: 'darwin' | 'win32') => {
        const target = join(scratch, platform);
        new CodexPluginInstaller(layout, new ProcessCodexCliRunner(30_000), createCodexPlatformPolicy(platform)).renderMarketplace(target);
        return readFileSync(join(target, 'plugins', 'sapilume', 'hooks', 'hooks.json'), 'utf8');
      };
      const darwinContent = render('darwin');
      const windowsContent = render('win32');
      const expectedDarwinContent = readFileSync(join(codexPluginTemplatesDir, 'hooks.json'), 'utf8')
        .replaceAll('__SAPILUME_NODE__', JSON.stringify(layout.nodePath).slice(1, -1))
        .replaceAll('__SAPILUME_BRIDGE_MAIN__', JSON.stringify(layout.bridgeMainPath).slice(1, -1));
      const windows = JSON.parse(windowsContent) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string; commandWindows?: string }> }>>;
      };

      expect(darwinContent).toBe(expectedDarwinContent);
      expect(darwinContent).not.toContain('commandWindows');
      const windowsHooks = Object.values(windows.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks));
      expect(windowsHooks).toHaveLength(4);
      for (const hook of windowsHooks) {
        expect(hook.command).toContain(process.execPath);
        expect(hook.command).toContain(defaultCodexBridgeMainPath);
        expect(hook.commandWindows).toBe(`& ${hook.command}`);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
