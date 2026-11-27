import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { openClawInstallationIdForDataDir } from '../adapters/openclaw/openclaw-plugin-definition.js';
import { OpenClawPublicConfigPluginInstaller } from '../adapters/openclaw/openclaw-public-config-plugin-installer.js';
import { OpenClawPublicConfigPluginProbe } from '../adapters/openclaw/openclaw-public-config-plugin-probe.js';
import { OpenClawInstallationProbe } from '../adapters/openclaw/platform/openclaw-probe.js';
import { defaultOpenClawBridgePluginPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { windowsAgentCellCommand } from '../test-support/windows-agent-cell.js';
import { assertWindowsNativeDecisionHandoff, nativeHandoffReceipt, startWindowsNativeDecisionCore } from '../test-support/windows-native-decision-handoff.js';
import {
  execWindowsNative as execFileAsync,
  spawnWindowsNative as spawn,
  WindowsNativeProcessOwner as TestProcessResourceOwner,
} from '../test-support/windows-native-process.js';

const formal = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'openclaw';
const cellCommand = formal ? windowsAgentCellCommand('openclaw') : null;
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

describe.skipIf(!formal)('OpenClaw native Windows Context handoff', () => {
  it('carries exact Context into native model input and visible output, and withholds it in a fresh session after revocation', {
    timeout: 150_000,
  }, async () => {
    const tempRoot = process.env['RUNNER_TEMP'];
    const executable = cellCommand?.executable;
    if (!tempRoot || !executable) {
      throw new Error('OpenClaw native test lacks the exact isolated platform scope');
    }
    root = mkdtempSync(join(realpathSync(tempRoot), 'openclaw-native-'));
    const stateDir = join(root, 'openclaw-state');
    const configPath = join(stateDir, 'openclaw.json');
    const dataDir = join(root, 'sapilume-data');
    const uiDir = join(root, 'ui');
    const workDir = join(root, 'work');
    mkdirSync(stateDir);
    mkdirSync(uiDir);
    mkdirSync(workDir);
    writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
    provider = await startNativeContextProvider();
    const gatewayPort = await freePort();
    writeFileSync(
      configPath,
      JSON.stringify({
        gateway: { mode: 'local', port: gatewayPort },
        models: {
          mode: 'replace',
          providers: {
            sapilume_local: {
              baseUrl: `${provider.url}/v1`,
              apiKey: 'synthetic-only',
              api: 'openai-completions',
              // The native system/tool prompt alone exceeds 8K; keep the complete prompt in this synthetic fixture.
              models: [{ id: 'synthetic', name: 'Synthetic', contextWindow: 32768, maxTokens: 1024 }],
            },
          },
        },
        agents: { defaults: { model: { primary: 'sapilume_local/synthetic' } } },
      }),
    );
    const nativeEnvironment: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${dirname(executable)};${dirname(process.execPath)};${process.env['PATH'] ?? ''}`,
      HOME: root,
      TMPDIR: root,
      LANG: 'en_US.UTF-8',
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_GATEWAY_TOKEN: 'sapilume-isolated-test-token',
      SAPILUME_DATA_DIR: dataDir,

      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost',
    };
    {
      await execFileAsync(executable, ['config', 'validate'], { cwd: workDir, env: nativeEnvironment, timeout: 15_000 });
      const pluginRoot = join(dataDir, 'agent-extensions', 'openclaw');
      const expectation = {
        bridgePluginPath: defaultOpenClawBridgePluginPath,
        dataDir,
        installationIdPath: join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
        installationId: openClawInstallationIdForDataDir(dataDir),
      };
      const installer = new OpenClawPublicConfigPluginInstaller(expectation, { executable, environment: nativeEnvironment, timeoutMs: 30_000 });
      await installer.installOrRepair();
      const probe = new OpenClawInstallationProbe(10_000, { executable, dataDir, pluginRoot, environment: nativeEnvironment });
      const pluginProbe = new OpenClawPublicConfigPluginProbe(expectation, { executable, environment: nativeEnvironment, timeoutMs: 10_000 });
      expect((await probe.probeOpenClaw()).cli.version).toBe('2026.11.8');
      expect((await pluginProbe.probeOpenClawPlugin()).configured).toBe(true);
      const fixture = await startWindowsNativeDecisionCore({
        dataDir,
        uiDir,

        agentType: 'openclaw',
        probes: { openClawProbe: probe, openClawPluginProbe: pluginProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
      const gateway = resources.trackChild(
        spawn(executable, ['gateway', 'run', '--port', String(gatewayPort), '--bind', 'loopback', '--auth', 'token'], {
          cwd: workDir,
          env: nativeEnvironment,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
        true,
      );
      let gatewayOutput = '';
      gateway.stdout?.on('data', (chunk: Buffer) => {
        gatewayOutput = `${gatewayOutput}${chunk.toString('utf8')}`.slice(-8_192);
      });
      gateway.stderr?.on('data', (chunk: Buffer) => {
        gatewayOutput = `${gatewayOutput}${chunk.toString('utf8')}`.slice(-8_192);
      });
      let ready = false;
      const startupDeadline = Date.now() + 30_000;
      while (Date.now() < startupDeadline && gateway.exitCode === null) {
        try {
          const response = await fetch(`http://127.0.0.1:${gatewayPort}/startupz`, { signal: AbortSignal.timeout(1_000) });
          const status = (await response.json()) as { status?: string };
          if (response.ok && status.status === 'started') {
            ready = true;
            break;
          }
        } catch {
          // The official startup endpoint is not live until Gateway binds.
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      expect(ready, gatewayOutput).toBe(true);
      for (const revoked of [false, true]) {
        const fromRequest = provider!.requests.length;
        const agent = resources.trackChild(
          spawn(
            executable,
            [
              'agent',
              '--agent',
              'main',
              '--session-id',
              randomUUID(),
              '--message',
              'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
              '--model',
              'sapilume_local/synthetic',
              '--timeout',
              '30',
              '--json',
            ],
            { cwd: workDir, env: nativeEnvironment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
          ),
          true,
        );
        let agentOutput = '';
        let diagnostics = '';
        agent.stdout?.on('data', (chunk: Buffer) => {
          agentOutput = `${agentOutput}${chunk.toString('utf8')}`.slice(-8_192);
        });
        agent.stderr?.on('data', (chunk: Buffer) => {
          diagnostics = `${diagnostics}${chunk.toString('utf8')}`.slice(-8_192);
        });
        let closed = false;
        agent.once('close', () => {
          closed = true;
        });
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          if (closed) break;
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        expect(closed, `${agentOutput}\n${diagnostics}`).toBe(true);
        expect(agent.exitCode, `${agentOutput}\n${diagnostics}`).toBe(0);
        await resources.stopChild(agent);
        if (revoked) {
          assertNativeContextOutput(provider!, fromRequest, agentOutput, null);
        } else {
          const receipt = nativeHandoffReceipt(core);
          expect(receipt, `${agentOutput}\n${diagnostics}`).toBeDefined();
          assertWindowsNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
          const block = core.stack.context.explain({ packId: receipt!.pack_id })!.decisionSupport!.block!.content;
          assertNativeContextOutput(provider!, fromRequest, agentOutput, block);
          const grants = core.stack.dataLifecycle.listCurrentGrantedGrants('CONTEXT_DELIVERY', core.stack.userControl.getState().userId);
          expect(grants).toHaveLength(1);
          core.stack.dataLifecycle.revokeGrant(grants[0]!.permissionId);
        }
      }
      await resources.stopChild(gateway);
    }
  });
});
