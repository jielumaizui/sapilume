import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  codexPluginTemplatesDir,
  defaultCodexBridgeMainPath,
} from '../../composition/paths.js';
import { MacosCodexPluginProbe } from '../../platform/macos-codex-plugin-probe.js';
import {
  CodexPluginInstaller,
  ProcessCodexCliRunner,
  type CodexPluginLayout,
} from './codex-plugin-installer.js';

/**
 * Integration tests drive the real Codex CLI against an isolated CODEX_HOME.
 * The real user profile is never touched.
 */
describe('CodexPluginInstaller (real Codex CLI, isolated CODEX_HOME)', () => {
  let scratch: string;
  let codexHome: string;
  let marketplaceDir: string;
  let installer: CodexPluginInstaller;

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
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  async function status() {
    return new MacosCodexPluginProbe(codexHome).probeCodexPlugin();
  }

  it('installs marketplace and plugin through the official command surface', { timeout: 60_000 }, async () => {
    const after = await installer.install(codexHome, marketplaceDir);

    expect(after).toMatchObject({
      marketplaceRegistered: true,
      pluginInstalled: true,
      pluginEnabled: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
      error: null,
    });

    // The rendered hook commands point at the absolute bridge entry.
    const cachedHooks = readFileSync(
      join(
        codexHome,
        'plugins',
        'cache',
        'sapilume-local',
        'sapilume',
        '0.1.0',
        'hooks',
        'hooks.json',
      ),
      'utf8',
    );
    expect(cachedHooks).toContain(defaultCodexBridgeMainPath);
    expect(cachedHooks).toContain(process.execPath);
  });

  it('is idempotent across repeated installs', { timeout: 90_000 }, async () => {
    await installer.install(codexHome, marketplaceDir);
    const second = await installer.install(codexHome, marketplaceDir);

    expect(second).toMatchObject({ pluginInstalled: true, installedVersion: '0.1.0' });
  });

  it('repairs a damaged cache copy by reinstalling', { timeout: 90_000 }, async () => {
    await installer.install(codexHome, marketplaceDir);
    rmSync(
      join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume'),
      { recursive: true, force: true },
    );
    expect((await status()).pluginInstalled).toBe(false);

    const repaired = await installer.install(codexHome, marketplaceDir);
    expect(repaired).toMatchObject({ pluginInstalled: true, installedVersion: '0.1.0' });
  });

  it('upgrades the plugin to a newly rendered version', { timeout: 90_000 }, async () => {
    await installer.install(codexHome, marketplaceDir);

    const upgraded = new CodexPluginInstaller(
      { ...layout, pluginVersion: '0.2.0' },
      new ProcessCodexCliRunner(30_000),
    );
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

  it('runs the packaged Sapilume bridge through a real Codex hook invocation', {
    timeout: 90_000,
  }, async () => {
    await installer.install(codexHome, marketplaceDir);

    // With the documented one-off trust bypass, Codex must invoke the packaged
    // bridge command (absolute node + dist/main.js --hook) and the bridge
    // answers the SessionStart contract without an error.
    const workDir = join(scratch, 'work');
    mkdirSync(workDir, { recursive: true });
    // The packaged bridge runs with a fully isolated environment; if it
    // kickstarts a core, that core lives only inside the scratch dir and is
    // collected below.
    const bridgeDataDir = join(scratch, 'bridge-data');
    const evidence = await new Promise<{ completed: boolean; log: string }>((resolveRun) => {
      const child = spawn(
        'codex',
        ['exec', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', 'hi'],
        {
          env: {
            ...process.env,
            CODEX_HOME: codexHome,
            SAPILUME_DATA_DIR: bridgeDataDir,
          },
          cwd: workDir,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const output: Buffer[] = [];
      child.stderr.on('data', (chunk: Buffer) => output.push(chunk));
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      const startedAt = Date.now();
      const poll = setInterval(() => {
        const log = Buffer.concat(output).toString('utf8');
        const completed = log.includes('hook: SessionStart Completed');
        if (completed || Date.now() - startedAt > 30_000) {
          clearInterval(poll);
          child.kill('SIGTERM');
          setTimeout(() => resolveRun({ completed, log }), 500);
        }
      }, 250);
    });

    // Collect any core the bridge kickstarted inside the scratch dir.
    try {
      const descriptor = JSON.parse(
        readFileSync(join(bridgeDataDir, 'control-center.runtime.json'), 'utf8'),
      ) as { pid?: number };
      if (typeof descriptor.pid === 'number') {
        try {
          process.kill(descriptor.pid, 'SIGTERM');
        } catch {
          // already gone
        }
      }
    } catch {
      // no kickstarted core
    }

    expect(evidence.completed).toBe(true);
    expect(evidence.log).not.toContain('hook: SessionStart Failed');
  });
});

/**
 * Hook trust behavior through real Codex runs. A marker plugin (not the
 * product plugin) proves the trust gate: untrusted hooks never run; the
 * documented one-off bypass runs them. SessionStart fires before the model
 * call, so no working model credentials are needed.
 */
describe('Codex hook trust gate (real Codex CLI, isolated CODEX_HOME)', () => {
  let scratch: string;
  let codexHome: string;
  let markerFile: string;

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'sapilume-trust-'));
    codexHome = join(scratch, 'codex-home');
    markerFile = join(scratch, 'hook-ran.marker');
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

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function runExec(extraArgs: string[]): Promise<{ markerWritten: boolean; log: string }> {
    return new Promise((resolveRun) => {
      const workDir = join(scratch, 'work');
      mkdirSync(workDir, { recursive: true });
      const child = spawn(
        'codex',
        ['exec', '--skip-git-repo-check', ...extraArgs, 'hi'],
        {
          env: { ...process.env, CODEX_HOME: codexHome },
          cwd: workDir,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const stderr: Buffer[] = [];
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      const startedAt = Date.now();
      const poll = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (existsSync(markerFile) || elapsed > 20_000) {
          clearInterval(poll);
          child.kill('SIGTERM');
          setTimeout(() => {
            resolveRun({
              markerWritten: existsSync(markerFile),
              log: Buffer.concat(stderr).toString('utf8'),
            });
          }, 500);
        }
      }, 250);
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
