import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as safeFiles from '@sapilume/agent-connector-bridge/safe-files';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../../composition/paths.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { type CodexCliRunner, ProcessCodexCliRunner } from './codex-cli-process.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CodexPluginInstaller, marketplaceRenderArtifactPaths } from './codex-plugin-installer.js';
import type { CodexPluginLayout } from './codex-plugin-template.js';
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
      templatesDir: layout.templatesDir,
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

    await retired.removePlugin(codexHome);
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
  it.skipIf(process.platform !== 'win32').each(['applyMarketplace', 'removeMarketplace', 'removeRetiredMarketplace', 'install', 'uninstall'] as const)(
    'preserves an unexpected CLI-managed Windows snapshot before %s',
    async (operation) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-snapshot-conflict-'));
      try {
        const home = join(root, 'home');
        const marketplace = join(root, 'marketplace');
        const snapshot = join(home, '.tmp', 'marketplaces', 'sapilume-local');
        mkdirSync(snapshot, { recursive: true });
        writeFileSync(join(snapshot, 'foreign.txt'), 'preserve snapshot');
        const config = `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(marketplace)}\n`;
        writeFileSync(join(home, 'config.toml'), config);
        const run = vi.fn(async () => '');
        const installer = new CodexPluginInstaller(
          {
            templatesDir: codexPluginTemplatesDir,
            nodePath: process.execPath,
            bridgeMainPath: defaultCodexBridgeMainPath,
          },
          { run },
          createCodexPlatformPolicy('win32'),
        );
        const action = operation === 'uninstall' ? installer.uninstall(home) : installer[operation](home, marketplace);
        await expect(action).rejects.toThrow('UNEXPECTED_LOCAL_MARKETPLACE_SNAPSHOT');
        expect(run).not.toHaveBeenCalled();
        expect(readFileSync(join(snapshot, 'foreign.txt'), 'utf8')).toBe('preserve snapshot');
        expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(config);
        expect(existsSync(marketplace)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it
    .skipIf(process.platform !== 'win32')
    .each(['', '.rendering', '.previous'].flatMap((suffix) => Array.from({ length: 16 }, (_, mask) => [suffix, mask] as const)))(
    'classifies and removes an unregistered Windows marketplace%s file subset %i',
    async (suffix, mask) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-marketplace-subset-'));
      try {
        const installer = new CodexPluginInstaller(
          {
            templatesDir: codexPluginTemplatesDir,
            nodePath: process.execPath,
            bridgeMainPath: defaultCodexBridgeMainPath,
          },
          {
            run: async () => {
              throw new Error('unregistered marketplace cleanup must not invoke the CLI');
            },
          },
          createCodexPlatformPolicy('win32'),
        );
        const home = join(root, 'home');
        const marketplace = join(root, 'marketplace');
        expect(await installer.queryMarketplaceCleanupState(home, marketplace)).toBe('ABSENT');
        const artifact = `${marketplace}${suffix}`;
        mkdirSync(artifact);
        const files = installer.marketplaceDefinition(artifact).files;
        for (const [index, file] of files.entries()) {
          if ((mask & (1 << index)) === 0) continue;
          mkdirSync(dirname(file.path), { recursive: true });
          writeFileSync(file.path, file.content);
        }
        expect(await installer.queryMarketplaceCleanupState(home, marketplace)).toBe('PARTIAL_CONFLICT');
        const beforeState = await installer.captureMarketplaceState(home, marketplace);
        installer.renderMarketplace(marketplace);
        await expect(installer.restoreMarketplaceState(home, marketplace, beforeState)).resolves.toBeUndefined();
        expect(await installer.captureMarketplaceState(home, marketplace)).toBe(beforeState);
        await expect(installer.restoreMarketplaceState(home, marketplace, beforeState)).resolves.toBeUndefined();
        for (const [index, file] of files.entries()) {
          expect(existsSync(file.path)).toBe((mask & (1 << index)) !== 0);
          if (existsSync(file.path)) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
        }
        await installer.removeMarketplace(home, marketplace);
        for (const artifactSuffix of ['', '.rendering', '.previous']) expect(existsSync(`${marketplace}${artifactSuffix}`)).toBe(false);
        expect(await installer.queryMarketplaceCleanupState(home, marketplace)).toBe('ABSENT');
        await installer.removeMarketplace(home, marketplace);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'win32')('rejects malformed Windows marketplace prestates before changing any tree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-invalid-prestate-'));
    try {
      const run = vi.fn(async () => '');
      const installer = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
        { run },
        createCodexPlatformPolicy('win32'),
      );
      const marketplace = join(root, 'marketplace');
      const home = join(root, 'home');
      installer.renderMarketplace(marketplace);
      const before = await installer.captureMarketplaceState(home, marketplace);
      for (const state of [
        '',
        'CODEX_MARKETPLACE_STATE_V2:0:0,0:0,0:0,0',
        'CODEX_MARKETPLACE_STATE_V1:0:128,0:0,0:0,0',
        'CODEX_MARKETPLACE_STATE_V1:0:127,16:0,0:0,0',
        'CODEX_MARKETPLACE_STATE_V1:0:2,0:0,0:0,0',
        'CODEX_MARKETPLACE_STATE_V1:0:1,1:0,0:0,0',
        'CODEX_MARKETPLACE_STATE_V1:1:0,0:0,0:0,0',
        'CODEX_MARKETPLACE_STATE_V1:0:001,0:0,0:0,0',
        'CODEX_MARKETPLACE_STATE_V1:0:-1,0:0,0:0,0',
        `${before}:extra`,
      ]) {
        await expect(installer.restoreMarketplaceState(home, marketplace, state)).rejects.toThrow();
        expect(await installer.captureMarketplaceState(home, marketplace)).toBe(before);
        for (const file of installer.marketplaceDefinition(marketplace).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
      }
      expect(run).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32').each(['file', 'directory', 'registration-source', 'registration-missing'] as const)(
    'preserves Windows marketplace state when restoration encounters foreign %s',
    async (conflict) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-restore-foreign-'));
      try {
        const run = vi.fn(async () => '');
        const installer = new CodexPluginInstaller(
          { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
          { run },
          createCodexPlatformPolicy('win32'),
        );
        const marketplace = join(root, 'marketplace');
        const home = join(root, 'home');
        installer.renderMarketplace(marketplace);
        mkdirSync(home);
        const configPath = join(home, 'config.toml');
        const config = `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(marketplace)}\n`;
        writeFileSync(configPath, config);
        const before = await installer.captureMarketplaceState(home, marketplace);
        const foreign = join(`${marketplace}.previous`, 'foreign');
        if (conflict === 'file' || conflict === 'directory') {
          mkdirSync(`${marketplace}.previous`);
          if (conflict === 'file') writeFileSync(foreign, 'preserve');
          else mkdirSync(foreign);
        } else if (conflict === 'registration-source') {
          mkdirSync(join(root, 'other'));
          writeFileSync(configPath, config.replace(JSON.stringify(marketplace), JSON.stringify(join(root, 'other'))));
        } else writeFileSync(configPath, 'user_setting = "preserve"\n');
        const currentConfig = readFileSync(configPath, 'utf8');
        await expect(installer.restoreMarketplaceState(home, marketplace, before)).rejects.toThrow();
        expect(run).not.toHaveBeenCalled();
        expect(readFileSync(configPath, 'utf8')).toBe(currentConfig);
        for (const file of installer.marketplaceDefinition(marketplace).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
        if (conflict === 'file') expect(readFileSync(foreign, 'utf8')).toBe('preserve');
        if (conflict === 'directory') expect(readdirSync(foreign)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'win32').each(['applyMarketplace', 'install', 'removeMarketplace'] as const)(
    'rejects a foreign Windows marketplace before %s renders or invokes the CLI',
    async (operation) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-foreign-marketplace-'));
      try {
        const run = vi.fn(async () => '');
        const installer = new CodexPluginInstaller(
          {
            templatesDir: codexPluginTemplatesDir,
            nodePath: process.execPath,
            bridgeMainPath: defaultCodexBridgeMainPath,
          },
          { run },
          createCodexPlatformPolicy('win32'),
        );
        const marketplace = join(root, 'marketplace');
        const foreign = join(root, 'foreign');
        const home = join(root, 'home');
        for (const path of [marketplace, foreign, home]) mkdirSync(path);
        const config = `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(foreign)}\n`;
        writeFileSync(join(home, 'config.toml'), config);
        const render = vi.spyOn(installer, 'renderMarketplace');
        await expect(installer[operation](home, marketplace)).rejects.toThrow('registered from another root');
        expect(render).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(config);
        expect(readdirSync(marketplace)).toEqual([]);
        expect(readdirSync(foreign)).toEqual([]);
        render.mockRestore();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'win32')('preserves an existing same-root Windows marketplace registration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-preserve-marketplace-'));
    try {
      const run = vi.fn(async () => '');
      const installer = new CodexPluginInstaller(
        {
          templatesDir: codexPluginTemplatesDir,
          nodePath: process.execPath,
          bridgeMainPath: defaultCodexBridgeMainPath,
        },
        { run },
        createCodexPlatformPolicy('win32'),
      );
      const marketplace = join(root, 'marketplace');
      const home = join(root, 'home');
      installer.renderMarketplace(marketplace);
      mkdirSync(home);
      const config = `[marketplaces.sapilume-local]\nsource_type = "local"\nsource = ${JSON.stringify(marketplace)}\nlast_updated = "2026-08-04T14:12:25Z"\n`;
      writeFileSync(join(home, 'config.toml'), config);
      const missingFile = installer.marketplaceDefinition(marketplace).files[0]!.path;
      rmSync(missingFile);
      const emptyDirectory = join(`${marketplace}.previous`, 'plugins', 'sapilume', 'hooks');
      mkdirSync(emptyDirectory, { recursive: true });
      const beforeState = await installer.captureMarketplaceState(home, marketplace);
      await installer.applyMarketplace(home, marketplace);
      expect(run).not.toHaveBeenCalled();
      expect(await installer.queryMarketplaceCleanupState(home, marketplace)).toBe('EXACT');
      for (const file of installer.marketplaceDefinition(marketplace).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
      const interruption = new Error('interrupted before rebuilding marketplace directories');
      const ensure = vi.spyOn(safeFiles, 'ensureNonSymlinkDirectory').mockImplementationOnce(() => {
        throw interruption;
      });
      try {
        await expect(installer.restoreMarketplaceState(home, marketplace, beforeState)).rejects.toThrow(interruption);
        expect(existsSync(marketplace)).toBe(true);
        expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(config);
      } finally {
        ensure.mockRestore();
      }
      const recovered = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
        { run },
        createCodexPlatformPolicy('win32'),
      );
      await expect(recovered.restoreMarketplaceState(home, marketplace, beforeState)).resolves.toBeUndefined();
      expect(await installer.captureMarketplaceState(home, marketplace)).toBe(beforeState);
      expect(existsSync(missingFile)).toBe(false);
      expect(readdirSync(emptyDirectory)).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(config);
      for (const file of installer.marketplaceDefinition(marketplace).files) {
        if (file.path !== missingFile) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32').each(['unregistered', 'disabled', 'older'] as const)(
    'routes a verified Windows %s cache to the original CLI cleanup owner',
    async (state) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-owned-cache-'));
      try {
        const run = vi.fn(async () => '');
        const layout = {
          templatesDir: codexPluginTemplatesDir,
          nodePath: process.execPath,
          bridgeMainPath: defaultCodexBridgeMainPath,
          pluginVersion: '0.1.0',
        };
        const version = state === 'older' ? '0.0.9' : '0.1.0';
        const renderer = new CodexPluginInstaller({ ...layout, pluginVersion: version }, { run }, createCodexPlatformPolicy('win32'));
        const marketplace = join(root, 'marketplace');
        renderer.renderMarketplace(marketplace);
        const home = join(root, 'home');
        const cache = join(home, 'plugins', 'cache', 'sapilume-local', 'sapilume', version);
        cpSync(join(marketplace, 'plugins', 'sapilume'), cache, { recursive: true });
        const config = state === 'unregistered' ? '' : `[plugins."sapilume@sapilume-local"]\nenabled = ${state !== 'disabled'}\n`;
        writeFileSync(join(home, 'config.toml'), config);
        const installer = new CodexPluginInstaller(layout, { run }, createCodexPlatformPolicy('win32'));
        await expect(installer.queryPlugin(home)).resolves.toBe(false);
        await expect(installer.queryPluginCleanupState(home)).resolves.toBe('PARTIAL_CONFLICT');
        expect(JSON.parse(await installer.capturePluginState(home))).toEqual({
          schema: 'CODEX_PLUGIN_STATE_V1',
          state: {
            configuration: state === 'unregistered' ? null : { enabled: state !== 'disabled' },
            cachePresent: true,
            versions: [
              {
                version,
                manifest: readFileSync(join(cache, '.codex-plugin', 'plugin.json'), 'utf8'),
                hooks: readFileSync(join(cache, 'hooks', 'hooks.json'), 'utf8'),
                mcp: readFileSync(join(cache, '.mcp.json'), 'utf8'),
              },
            ],
          },
        });
        await installer.removePlugin(home);
        expect(run.mock.calls).toEqual([[['plugin', 'remove', 'sapilume@sapilume-local'], home]]);
        expect(existsSync(cache)).toBe(true);
        expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(config);
        run.mockClear();
        const installFailure = new Error('official plugin add failed before publication');
        run.mockRejectedValueOnce(installFailure);
        await expect(installer.applyPlugin(home)).rejects.toThrow(installFailure);
        expect(run.mock.calls).toEqual([[['plugin', 'add', 'sapilume@sapilume-local'], home]]);
        expect(existsSync(cache)).toBe(true);
        expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(config);
        const beforeState = await installer.capturePluginState(home);
        const updatedMarketplace = join(root, 'updated-marketplace');
        installer.renderMarketplace(updatedMarketplace);
        const cacheRoot = join(home, 'plugins', 'cache', 'sapilume-local', 'sapilume');
        rmSync(cacheRoot, { recursive: true });
        cpSync(join(updatedMarketplace, 'plugins', 'sapilume'), join(cacheRoot, '0.1.0'), { recursive: true });
        writeFileSync(join(home, 'config.toml'), '[plugins."sapilume@sapilume-local"]\nenabled = true\n');
        const restorePluginConfiguration = vi.fn(async (_home: string, value: { enabled?: boolean } | null) => {
          writeFileSync(
            join(home, 'config.toml'),
            value === null ? '' : `[plugins."sapilume@sapilume-local"]\n${value.enabled === undefined ? '' : `enabled = ${value.enabled}\n`}`,
          );
        });
        const restoreOwner = () => new CodexPluginInstaller(layout, { run }, createCodexPlatformPolicy('win32'), restorePluginConfiguration);
        const createFile = safeFiles.createUtf8RegularFileIfMissingOrExact;
        const interruption = new Error('interrupted during plugin cache restoration');
        let writes = 0;
        const interruptedCreate = vi.spyOn(safeFiles, 'createUtf8RegularFileIfMissingOrExact').mockImplementation((path, content) => {
          if (++writes === 2) throw interruption;
          return createFile(path, content);
        });
        try {
          await expect(restoreOwner().restorePluginState(home, beforeState)).rejects.toThrow(interruption);
        } finally {
          interruptedCreate.mockRestore();
        }
        await expect(restoreOwner().restorePluginState(home, beforeState)).resolves.toBeUndefined();
        expect(await installer.capturePluginState(home)).toBe(beforeState);
        expect(restorePluginConfiguration).toHaveBeenCalledTimes(state === 'older' ? 0 : 1);
        await expect(restoreOwner().restorePluginState(home, beforeState)).resolves.toBeUndefined();
        expect(restorePluginConfiguration).toHaveBeenCalledTimes(state === 'older' ? 0 : 1);
        writeFileSync(join(cache, '.mcp.json'), '{}');
        await expect(restoreOwner().restorePluginState(home, beforeState)).rejects.toThrow();
        expect(readFileSync(join(cache, '.mcp.json'), 'utf8')).toBe('{}');
        expect(restorePluginConfiguration).toHaveBeenCalledTimes(state === 'older' ? 0 : 1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'win32').each(['removePlugin', 'applyPlugin', 'uninstall'] as const)(
    'rejects foreign Windows cache manifest before %s invokes the CLI',
    async (operation) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-foreign-manifest-'));
      try {
        const run = vi.fn(async () => '');
        const installer = new CodexPluginInstaller(
          {
            templatesDir: codexPluginTemplatesDir,
            nodePath: process.execPath,
            bridgeMainPath: defaultCodexBridgeMainPath,
            pluginVersion: '0.1.0',
          },
          { run },
          createCodexPlatformPolicy('win32'),
        );
        const marketplace = join(root, 'marketplace');
        installer.renderMarketplace(marketplace);
        const home = join(root, 'home');
        const cache = join(home, 'plugins', 'cache', 'sapilume-local', 'sapilume', '0.1.0');
        cpSync(join(marketplace, 'plugins', 'sapilume'), cache, { recursive: true });
        const config = '[plugins."sapilume@sapilume-local"]\nenabled = true\n';
        writeFileSync(join(home, 'config.toml'), config);
        const manifestPath = join(cache, '.codex-plugin', 'plugin.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        manifest['description'] = 'Foreign publisher data';
        const content = JSON.stringify(manifest);
        writeFileSync(manifestPath, content);
        await expect(installer[operation](home)).rejects.toThrow('INVALID_PLUGIN_CACHE_DEFINITION');
        expect(run).not.toHaveBeenCalled();
        expect(readFileSync(manifestPath, 'utf8')).toBe(content);
        expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(config);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it.skipIf(process.platform !== 'win32')('preserves identical files in a replaced Windows cleanup parent', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-parent-cleanup-'));
    const target = join(scratch, 'marketplace');
    const previous = `${target}.previous`;
    const installer = new CodexPluginInstaller(
      { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
      {
        run: async () => {
          throw new Error('render must not invoke CLI');
        },
      },
      createCodexPlatformPolicy('win32'),
    );
    let cleanup: { mockRestore(): void } | undefined;
    try {
      installer.renderMarketplace(target);
      const first = installer.marketplaceDefinition(previous).files[0]!;
      const retained = join(scratch, 'retained-parent');
      const remove = safeFiles.removeUtf8RegularFileIfMissingOrExact;
      cleanup = vi.spyOn(safeFiles, 'removeUtf8RegularFileIfMissingOrExact').mockImplementation((path, content, expectedParent) => {
        if (path === first.path) {
          const parent = join(path, '..');
          renameSync(parent, retained);
          mkdirSync(parent);
          writeFileSync(path, content);
        }
        remove(path, content, expectedParent);
      });
      expect(() => installer.renderMarketplace(target)).toThrow('marketplace render cleanup failed');
      expect(existsSync(first.path)).toBe(true);
      expect(readFileSync(first.path, 'utf8')).toBe(first.content);
      expect(readFileSync(join(retained, 'marketplace.json'), 'utf8')).toBe(first.content);
      for (const file of installer.marketplaceDefinition(target).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
    } finally {
      cleanup?.mockRestore();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('preserves a late foreign file during Windows previous-tree cleanup', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-late-cleanup-'));
    const target = join(scratch, 'marketplace');
    const previous = `${target}.previous`;
    const installer = new CodexPluginInstaller(
      { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
      {
        run: async () => {
          throw new Error('render must not invoke CLI');
        },
      },
      createCodexPlatformPolicy('win32'),
    );
    let cleanup: { mockRestore(): void } | undefined;
    try {
      installer.renderMarketplace(target);
      const firstPath = installer.marketplaceDefinition(previous).files[0]!.path;
      const remove = safeFiles.removeUtf8RegularFileIfMissingOrExact;
      cleanup = vi.spyOn(safeFiles, 'removeUtf8RegularFileIfMissingOrExact').mockImplementation((path, content, expectedParent) => {
        if (path === firstPath) writeFileSync(join(previous, 'foreign.txt'), 'keep');
        remove(path, content, expectedParent);
      });
      expect(() => installer.renderMarketplace(target)).toThrow('marketplace render cleanup failed');
      expect(readFileSync(join(previous, 'foreign.txt'), 'utf8')).toBe('keep');
      for (const file of installer.marketplaceDefinition(target).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
    } finally {
      cleanup?.mockRestore();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('preserves an external directory when a Windows render parent becomes a junction before write', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-render-junction-'));
    const target = join(scratch, 'marketplace');
    const outside = join(scratch, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const create = safeFiles.createUtf8RegularFileIfMissingOrExact;
    let injected = false;
    const publication = vi.spyOn(safeFiles, 'createUtf8RegularFileIfMissingOrExact').mockImplementation((path, content) => {
      if (!injected) {
        injected = true;
        const parent = join(path, '..');
        renameSync(parent, `${parent}.displaced`);
        symlinkSync(outside, parent, 'junction');
      }
      return create(path, content);
    });
    try {
      const installer = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
        {
          run: async () => {
            throw new Error('render must not invoke CLI');
          },
        },
        createCodexPlatformPolicy('win32'),
      );
      let failure: unknown;
      try {
        installer.renderMarketplace(target);
      } catch (error) {
        failure = error;
      }
      expect(injected).toBe(true);
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toHaveLength(2);
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
      expect(readdirSync(outside)).toEqual(['keep.txt']);
      expect(existsSync(`${target}.rendering`)).toBe(true);
      expect(existsSync(target)).toBe(false);
    } finally {
      publication.mockRestore();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32').each(Array.from({ length: 16 }, (_value, mask) => mask))('recovers Windows owned partial render mask %i', (mask) => {
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-owned-render-'));
    try {
      const target = join(scratch, 'marketplace');
      const installer = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
        {
          run: async () => {
            throw new Error('render must not invoke CLI');
          },
        },
        createCodexPlatformPolicy('win32'),
      );
      const previous = `${target}.previous`;
      mkdirSync(previous);
      for (const [index, file] of installer.marketplaceDefinition(previous).files.entries()) {
        if ((mask & (1 << index)) !== 0) {
          mkdirSync(join(file.path, '..'), { recursive: true });
          writeFileSync(file.path, file.content);
        }
      }
      mkdirSync(`${target}.rendering`);
      installer.renderMarketplace(target);
      for (const file of installer.marketplaceDefinition(target).files) expect(readFileSync(file.path, 'utf8')).toBe(file.content);
      expect(existsSync(previous)).toBe(false);
      expect(existsSync(`${target}.rendering`)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.each(['', '.rendering', '.previous'].flatMap((suffix) => ['file', 'directory', 'changed-definition'].map((foreignKind) => ({ suffix, foreignKind }))))(
    'preserves Windows foreign render content at $suffix ($foreignKind) before recovery and removal',
    async ({ suffix, foreignKind }) => {
      const scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-foreign-render-'));
      try {
        const target = join(scratch, 'marketplace');
        const run = vi.fn(async () => {
          throw new Error('foreign render content must prevent CLI mutation');
        });
        const installer = new CodexPluginInstaller(
          { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
          { run },
          createCodexPlatformPolicy('win32'),
        );
        for (const root of marketplaceRenderArtifactPaths(target)) {
          mkdirSync(root);
          for (const file of installer.marketplaceDefinition(root).files) {
            mkdirSync(join(file.path, '..'), { recursive: true });
            writeFileSync(file.path, file.content);
          }
        }
        const changedRoot = `${target}${suffix}`;
        const foreignPath = foreignKind === 'changed-definition' ? installer.marketplaceDefinition(changedRoot).files[0]!.path : join(changedRoot, 'foreign');
        if (foreignKind === 'directory') mkdirSync(foreignPath);
        else writeFileSync(foreignPath, 'keep');
        expect(() => installer.renderMarketplace(target)).toThrow();
        if (process.platform === 'win32') await expect(installer.removeMarketplace(join(scratch, 'home'), target)).rejects.toThrow();
        expect(run).not.toHaveBeenCalled();
        expect(existsSync(foreignPath)).toBe(true);
        if (foreignKind !== 'directory') expect(readFileSync(foreignPath, 'utf8')).toBe('keep');
        for (const root of marketplaceRenderArtifactPaths(target)) {
          for (const file of installer.marketplaceDefinition(root).files) {
            expect(existsSync(file.path)).toBe(true);
            expect(readFileSync(file.path, 'utf8')).toBe(file.path === foreignPath ? 'keep' : file.content);
          }
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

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
        const installer = new CodexPluginInstaller(layout, new ProcessCodexCliRunner(30_000), createCodexPlatformPolicy(platform));
        if (platform === 'win32' && process.platform !== 'win32') {
          const hooks = installer.marketplaceDefinition(target).files.find(({ path }) => path === join(target, 'plugins', 'sapilume', 'hooks', 'hooks.json'));
          if (hooks === undefined) throw new Error('Windows hooks definition is absent');
          return hooks.content;
        }
        installer.renderMarketplace(target);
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
