import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { openCodeInstallationIdForDataDir } from '../adapters/opencode/opencode-plugin-definition.js';
import { OpenCodePluginInstaller } from '../adapters/opencode/opencode-plugin-installer.js';
import { FileOpenCodePluginProbe } from '../adapters/opencode/opencode-plugin-probe.js';
import { OpenCodeInstallationProbe } from '../adapters/opencode/platform/opencode-probe.js';
import { defaultOpenCodeBridgePluginPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { windowsAgentCellCommand } from '../test-support/windows-agent-cell.js';
import { assertWindowsNativeDecisionHandoff, nativeHandoffReceipt, startWindowsNativeDecisionCore } from '../test-support/windows-native-decision-handoff.js';
import {
  execWindowsNative,
  spawnWindowsNative as spawn,
  WindowsNativeProcessOwner as TestProcessResourceOwner,
} from '../test-support/windows-native-process.js';

const formal = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'opencode';
const cellCommand = formal ? windowsAgentCellCommand('opencode') : null;
if (formal && cellCommand === null) throw new Error('Missing exact Windows native Agent installation');

let core: RunningCore | null = null;
let root: string | null = null;
let resources: TestProcessResourceOwner | null = null;
let provider: NativeContextProvider | null = null;

afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of [() => resources?.close(), () => core?.close(), () => provider?.close()]) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  resources = null;
  core = null;
  provider = null;
  if (failures.length > 0) throw new AggregateError(failures, 'Native Windows fixture cleanup failed');
  if (root !== null) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe.skipIf(!formal)('OpenCode native Windows Context handoff', () => {
  it('enforces connection identity in the installed native Bun runtime', { timeout: 30_000 }, async () => {
    if (cellCommand === null || process.env['RUNNER_TEMP'] === undefined) throw new Error('Missing isolated native cell');
    await execWindowsNative(cellCommand.executable, [fileURLToPath(new URL('../../../../scripts/fixtures/windows-native-loopback.mjs', import.meta.url))], {
      cwd: process.env['RUNNER_TEMP'],
      env: { ...process.env, BUN_BE_BUN: '1' },
      timeout: 15_000,
    });
  });
  it('carries exact Context into native model input and visible output, and withholds it in a fresh session after revocation', {
    timeout: 150_000,
  }, async () => {
    const tempRoot = process.env['RUNNER_TEMP'];
    const executable = cellCommand?.executable;
    if (!tempRoot || !executable) {
      throw new Error('OpenCode native test lacks the exact isolated platform scope');
    }
    root = mkdtempSync(join(realpathSync(tempRoot), 'opencode-native-'));
    const dataDir = join(root, 'sapilume-data');
    const uiDir = join(root, 'ui');
    const workDir = join(root, 'work');
    const configDir = join(root, 'opencode-config');
    const xdgConfigDir = join(root, 'xdg-config');
    const xdgCacheDir = join(root, 'xdg-cache');
    const xdgDataDir = join(root, 'xdg-data');
    mkdirSync(uiDir);
    mkdirSync(workDir);
    mkdirSync(configDir);
    mkdirSync(xdgConfigDir);
    mkdirSync(xdgCacheDir);
    mkdirSync(xdgDataDir);
    writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
    provider = await startNativeContextProvider();
    writeFileSync(
      join(configDir, 'opencode.json'),
      JSON.stringify({
        provider: {
          sapilume_local: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Sapilume isolated local test',
            options: { baseURL: `${provider.url}/v1`, apiKey: 'synthetic-only' },
            models: { synthetic: { name: 'Synthetic', limit: { context: 8192, output: 1024 } } },
          },
        },
      }),
    );
    {
      const installationId = openCodeInstallationIdForDataDir(dataDir);
      const expectation = {
        dataDir,
        bridgePluginPath: defaultOpenCodeBridgePluginPath,
        installationIdPath: join(configDir, 'plugins', OPENCODE_INSTALLATION_ID_FILENAME),
        installationId,
      };
      const installer = new OpenCodePluginInstaller(configDir, expectation);
      await installer.installOrRepair();
      const probe = new OpenCodeInstallationProbe(10_000, { executable, pluginDir: installer.pluginDir() });
      const pluginProbe = new FileOpenCodePluginProbe(installer.pluginDir(), expectation);
      expect((await probe.probeOpenCode()).cli.version).toBe('1.18.18');
      expect((await pluginProbe.probeOpenCodePlugin()).configured).toBe(true);
      const fixture = await startWindowsNativeDecisionCore({
        dataDir,
        uiDir,

        agentType: 'opencode',

        probes: { openCodeProbe: probe, openCodePluginProbe: pluginProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
      for (const revoked of [false, true]) {
        const fromRequest = provider.requests.length;
        const child = resources.trackChild(
          spawn(
            executable,
            [
              '--print-logs',
              '--log-level',
              'DEBUG',
              'run',
              '--model',
              'sapilume_local/synthetic',
              'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
            ],
            {
              cwd: workDir,
              env: {
                ...process.env,
                PATH: `${dirname(executable)};${dirname(process.execPath)};${process.env['PATH'] ?? ''}`,
                LANG: 'en_US.UTF-8',
                HOME: root,
                TMPDIR: root,
                XDG_CONFIG_HOME: xdgConfigDir,
                XDG_CACHE_HOME: xdgCacheDir,
                XDG_DATA_HOME: xdgDataDir,
                OPENCODE_CONFIG_DIR: configDir,
                OPENCODE_MODELS_URL: `${provider.url}/api.json`,
                OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
                SAPILUME_DATA_DIR: dataDir,

                HTTP_PROXY: undefined,
                HTTPS_PROXY: undefined,
                ALL_PROXY: undefined,
                NO_PROXY: '127.0.0.1,localhost',
              },
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          ),
          true,
        );
        let output = '';
        let diagnostics = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          output = `${output}${chunk.toString('utf8')}`.slice(-8_192);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          diagnostics = `${diagnostics}${chunk.toString('utf8')}`.slice(-8_192);
        });
        let closed = false;
        child.once('close', () => {
          closed = true;
        });
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          if (closed) break;
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        expect(closed, `${output}\n${diagnostics}`).toBe(true);
        expect(child.exitCode, `${output}\n${diagnostics}`).toBe(0);
        await resources.stopChild(child);
        if (revoked) {
          assertNativeContextOutput(provider, fromRequest, output, null);
        } else {
          const receipt = nativeHandoffReceipt(core);
          expect(receipt, `${output}\n${diagnostics}`).toBeDefined();
          assertWindowsNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
          const block = core.stack.context.explain({ packId: receipt!.pack_id })!.decisionSupport!.block!.content;
          assertNativeContextOutput(provider, fromRequest, output, block);
          const grants = core.stack.dataLifecycle.listCurrentGrantedGrants('CONTEXT_DELIVERY', core.stack.userControl.getState().userId);
          expect(grants).toHaveLength(1);
          core.stack.dataLifecycle.revokeGrant(grants[0]!.permissionId);
        }
      }
    }
  });
});
