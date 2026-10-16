import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { HermesPluginInstaller } from '../adapters/hermes/hermes-plugin-installer.js';
import { FileHermesPluginProbe } from '../adapters/hermes/hermes-plugin-probe.js';
import { HermesInstallationProbe } from '../adapters/hermes/platform/hermes-probe.js';
import { defaultHermesBridgeMainPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { windowsAgentCellCommand } from '../test-support/windows-agent-cell.js';
import { assertWindowsNativeDecisionHandoff, nativeHandoffReceipt, startWindowsNativeDecisionCore } from '../test-support/windows-native-decision-handoff.js';
import { spawnWindowsNative as spawn, WindowsNativeProcessOwner as TestProcessResourceOwner } from '../test-support/windows-native-process.js';

const formal = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'hermes';
const cellCommand = formal ? windowsAgentCellCommand('hermes') : null;
if (formal && cellCommand === null) throw new Error('Missing exact Windows native Agent installation');

let core: RunningCore | null = null;
let root: string | null = null;
let provider: NativeContextProvider | null = null;
let resources: TestProcessResourceOwner | null = null;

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

describe.skipIf(!formal)('Hermes native Windows Context handoff', () => {
  it('carries exact Context into native model input and visible output, and withholds it in a fresh session after revocation', {
    timeout: 150_000,
  }, async () => {
    const tempRoot = process.env['RUNNER_TEMP'];
    const executable = cellCommand?.executable;
    if (!tempRoot || !executable) {
      throw new Error('Hermes native test lacks the exact isolated platform scope');
    }
    root = mkdtempSync(join(realpathSync(tempRoot), 'hermes-native-'));
    const hermesHome = join(root, 'hermes-home');
    const dataDir = join(root, 'sapilume-data');
    const uiDir = join(root, 'ui');
    const workDir = join(root, 'work');
    mkdirSync(hermesHome);
    mkdirSync(uiDir);
    mkdirSync(workDir);
    writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
    provider = await startNativeContextProvider();
    {
      const pluginDir = join(hermesHome, 'plugins', 'sapilume');
      const expectation = {
        nodePath: process.execPath,
        bridgeMainPath: defaultHermesBridgeMainPath,
        dataDir,
        installationIdPath: join(pluginDir, HERMES_INSTALLATION_ID_FILENAME),
        installationId: randomUUID(),
      };
      const installer = new HermesPluginInstaller(hermesHome, expectation, { executable, timeoutMs: 30_000 });
      await installer.installOrRepair();
      const probe = new HermesInstallationProbe(10_000, { executable, hermesHome, pluginDir });
      const pluginProbe = new FileHermesPluginProbe(pluginDir, expectation, { executable, hermesHome, timeoutMs: 10_000 });
      expect((await probe.probeHermes()).cli.version).toBe('0.20.2');
      expect((await pluginProbe.probeHermesPlugin()).configured).toBe(true);
      const fixture = await startWindowsNativeDecisionCore({
        dataDir,
        uiDir,

        agentType: 'hermes',
        probes: { hermesProbe: probe, hermesPluginProbe: pluginProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
      for (const revoked of [false, true]) {
        const fromRequest = provider!.requests.length;
        const child = resources.trackChild(
          spawn(
            executable,
            [
              '--ignore-rules',
              '--provider',
              'custom',
              '-m',
              'synthetic',
              '-z',
              'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
            ],
            {
              cwd: workDir,
              env: {
                ...process.env,
                PATH: `${dirname(executable)};${dirname(process.execPath)};${process.env['PATH'] ?? ''}`,
                HOME: root,
                TMPDIR: root,
                LANG: 'en_US.UTF-8',
                HERMES_HOME: hermesHome,
                SAPILUME_DATA_DIR: dataDir,

                OPENAI_BASE_URL: `${provider!.url}/v1`,
                OPENAI_API_KEY: 'synthetic-only',
                HTTP_PROXY: 'http://127.0.0.1:9',
                HTTPS_PROXY: 'http://127.0.0.1:9',
                ALL_PROXY: 'http://127.0.0.1:9',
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
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          if (closed) break;
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        expect(closed, `${output}\n${diagnostics}`).toBe(true);
        expect(child.exitCode, `${output}\n${diagnostics}`).toBe(0);
        await resources.stopChild(child);
        if (revoked) {
          assertNativeContextOutput(provider!, fromRequest, output, null);
        } else {
          const receipt = nativeHandoffReceipt(core);
          expect(receipt, `${output}\n${diagnostics}`).toBeDefined();
          assertWindowsNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
          const block = core.stack.context.explain({ packId: receipt!.pack_id })!.decisionSupport!.block!.content;
          assertNativeContextOutput(provider!, fromRequest, output, block);
          const grants = core.stack.dataLifecycle.listCurrentGrantedGrants('CONTEXT_DELIVERY', core.stack.userControl.getState().userId);
          expect(grants).toHaveLength(1);
          core.stack.dataLifecycle.revokeGrant(grants[0]!.permissionId);
        }
      }
    }
  });
});
