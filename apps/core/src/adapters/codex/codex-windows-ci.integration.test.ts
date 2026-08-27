import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../../composition/paths.js';
import { codexProcessInvocation, ProcessCodexCliRunner } from './codex-cli-process.js';
import { CodexPluginInstaller, marketplaceRenderArtifactPaths } from './codex-plugin-installer.js';
import { FileCodexPluginProbe } from './codex-plugin-probe.js';
import { WindowsCodexProbe } from './platform/windows-codex-probe.js';
import { terminateWindowsProcessTree } from './platform/windows-process-tree.js';
import { windowsAgentCellOwns } from '../../test-support/windows-agent-cell.js';

const windowsCiEnabled = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
// The pinned codex CLI is installed only in the Codex agent CI cell; in the other
// agents' coverage cells it is absent by design, so this suite skips there.
const cellOwnsCli = windowsAgentCellOwns('codex');

function waitForClose(closed: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WINDOWS_CODEX_HOOK_PROCESS_TREE_DID_NOT_EXIT')), timeoutMs);
    void closed.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe.skipIf(!windowsCiEnabled || !cellOwnsCli)('Codex Windows remote-CI integration', () => {
  let scratch: string;
  let codexHome: string;
  let marketplaceDir: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-windows-ci-'));
    codexHome = join(scratch, 'codex-home');
    marketplaceDir = join(scratch, 'marketplace');
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('probes, installs, repairs and removes the plugin with zero render/cache residue', {
    timeout: 180_000,
  }, async () => {
    const initial = await new WindowsCodexProbe(30_000, scratch, codexHome).probeCodex();
    expect(initial.cli).toEqual({ version: '0.147.0', error: null });

    const expected = {
      nodePath: process.execPath,
      bridgeMainPath: defaultCodexBridgeMainPath,
    };
    const installer = new CodexPluginInstaller(
      {
        templatesDir: codexPluginTemplatesDir,
        ...expected,
        pluginVersion: '0.1.0',
      },
      new ProcessCodexCliRunner(60_000),
    );
    await installer.install(codexHome, marketplaceDir);
    await installer.install(codexHome, marketplaceDir);
    await expect(new FileCodexPluginProbe(codexHome, expected).probeCodexPlugin()).resolves.toMatchObject({
      pluginInstalled: true,
      pluginEnabled: true,
      mcpServerConfigured: true,
      error: null,
    });

    await installer.uninstall(codexHome);
    await expect(new FileCodexPluginProbe(codexHome, expected).probeCodexPlugin()).resolves.toMatchObject({
      marketplaceRegistered: false,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      error: null,
    });
    expect(marketplaceRenderArtifactPaths(marketplaceDir).filter((path) => path !== marketplaceDir && existsSync(path))).toEqual([]);
  });

  it('runs the packaged Sapilume Hook only through explicit trust and removes every owned artifact', {
    timeout: 120_000,
  }, async () => {
    const dataDir = join(scratch, 'sapilume-data');
    const diagnosticsFile = join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME);
    const installer = new CodexPluginInstaller(
      {
        templatesDir: codexPluginTemplatesDir,
        nodePath: process.execPath,
        bridgeMainPath: defaultCodexBridgeMainPath,
        pluginVersion: '0.1.0',
      },
      new ProcessCodexCliRunner(60_000),
    );
    await installer.install(codexHome, marketplaceDir);

    const run = async (extraArgs: readonly string[], markerDeadlineMs: number): Promise<boolean> => {
      const invocation = codexProcessInvocation({
        args: ['exec', '--skip-git-repo-check', ...extraArgs, 'hi'],
        codexHome,
      });
      const child = spawn(invocation.executable, invocation.args, {
        cwd: scratch,
        env: { ...invocation.env, SAPILUME_DATA_DIR: dataDir },
        stdio: 'ignore',
        windowsHide: true,
      });
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      const deadline = Date.now() + markerDeadlineMs;
      while (!existsSync(diagnosticsFile) && child.exitCode === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (child.exitCode === null && child.pid !== undefined) {
        await terminateWindowsProcessTree(child.pid, true).catch(() => undefined);
      }
      await waitForClose(closed, 5_000);
      return existsSync(diagnosticsFile);
    };

    expect(await run([], 5_000)).toBe(false);
    expect(await run(['--dangerously-bypass-hook-trust'], 30_000)).toBe(true);
    const markers = readFileSync(diagnosticsFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'codex-hook-bridge',
          eventKind: 'SESSION_END_WATCH',
        }),
      ]),
    );
    expect(JSON.stringify(markers)).not.toContain('hi');

    await installer.uninstall(codexHome);
    expect(marketplaceRenderArtifactPaths(marketplaceDir).filter((path) => path !== marketplaceDir && existsSync(path))).toEqual([]);
  });
});
