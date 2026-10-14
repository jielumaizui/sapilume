import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenClawInstallationProbe } from '../adapters/openclaw/platform/openclaw-probe.js';
import { openClawInstallationIdForDataDir } from '../adapters/openclaw/openclaw-plugin-definition.js';
import { OpenClawPublicConfigPluginInstaller } from '../adapters/openclaw/openclaw-public-config-plugin-installer.js';
import { OpenClawPublicConfigPluginProbe } from '../adapters/openclaw/openclaw-public-config-plugin-probe.js';
import { defaultOpenClawBridgePluginPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { assertMacosNativeDecisionHandoff, nativeHandoffReceipt, startMacosNativeDecisionCore } from '../test-support/macos-native-decision-handoff.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';

const execFileAsync = promisify(execFile);
const formal = process.platform === 'darwin' && process.env['SAPILUME_MACOS_REAL_TESTS'] === '1';
if (formal && process.env['SAPILUME_MACOS_REAL_AGENT'] !== 'openclaw') {
  throw new Error('OpenClaw native handoff test was launched outside its exact platform cell');
}

let core: RunningCore | null = null;
let root: string | null = null;
let resources: TestProcessResourceOwner | null = null;

afterEach(async () => {
  await resources?.close();
  resources = null;
  await core?.close();
  core = null;
  if (root !== null) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe.skipIf(!formal)('OpenClaw native macOS Context handoff', () => {
  it('carries one P5 decision block through the official Gateway plugin into the Core exposure', { timeout: 120_000 }, async () => {
    const tempRoot = process.env['SAPILUME_MACOS_REAL_TEMP_ROOT'];
    const keychainPath = process.env['SAPILUME_MACOS_REAL_KEYCHAIN'];
    const executable = process.env['SAPILUME_MACOS_REAL_AGENT_EXECUTABLE'];
    if (!tempRoot || !keychainPath || !executable || keychainPath !== join(tempRoot, 'isolated-test.keychain-db')) {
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
    const gatewayPort = await freePort();
    writeFileSync(
      configPath,
      JSON.stringify({
        gateway: { mode: 'local', port: gatewayPort },
        models: {
          mode: 'replace',
          providers: {
            sapilume_local: {
              baseUrl: 'http://127.0.0.1:9/v1',
              apiKey: 'synthetic-only',
              api: 'openai-completions',
              models: [{ id: 'synthetic', name: 'Synthetic', contextWindow: 8192, maxTokens: 1024 }],
            },
          },
        },
        agents: { defaults: { model: { primary: 'sapilume_local/synthetic' } } },
      }),
    );
    const nativeEnvironment: NodeJS.ProcessEnv = {
      PATH: `${dirname(executable)}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: root,
      TMPDIR: root,
      LANG: 'en_US.UTF-8',
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_GATEWAY_TOKEN: 'sapilume-isolated-test-token',
      SAPILUME_DATA_DIR: dataDir,
      SAPILUME_MACOS_REAL_TESTS: '1',
      SAPILUME_MACOS_REAL_TEMP_ROOT: tempRoot,
      SAPILUME_MACOS_REAL_KEYCHAIN: keychainPath,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost',
    };
    const password = `sapilume-openclaw-${process.pid}`;
    execFileSync('/usr/bin/security', ['create-keychain', '-p', password, keychainPath]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychainPath]);
    try {
      execFileSync(executable, ['config', 'validate'], { cwd: workDir, env: nativeEnvironment, timeout: 15_000 });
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
      expect((await probe.probeOpenClaw()).cli.version).toBe('2026.10.3');
      expect((await pluginProbe.probeOpenClawPlugin()).configured).toBe(true);
      const fixture = await startMacosNativeDecisionCore({
        dataDir,
        uiDir,
        keychainPath,
        agentType: 'openclaw',
        probes: { openClawProbe: probe, openClawPluginProbe: pluginProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
      const gateway = resources.trackChild(
        spawn(executable, ['gateway', 'run', '--port', String(gatewayPort), '--bind', 'loopback', '--auth', 'token'], {
          cwd: workDir,
          env: nativeEnvironment,
          detached: true,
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
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          await execFileAsync(executable, ['gateway', 'health'], { cwd: workDir, env: nativeEnvironment, timeout: 2_000 });
          ready = true;
          break;
        } catch {
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
      }
      expect(ready, gatewayOutput).toBe(true);
      const agent = resources.trackChild(
        spawn(
          executable,
          [
            'agent',
            '--agent',
            'main',
            '--message',
            'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
            '--model',
            'sapilume_local/synthetic',
            '--timeout',
            '30',
            '--json',
          ],
          { cwd: workDir, env: nativeEnvironment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
        ),
        true,
      );
      let agentOutput = '';
      agent.stdout?.on('data', (chunk: Buffer) => {
        agentOutput = `${agentOutput}${chunk.toString('utf8')}`.slice(-8_192);
      });
      agent.stderr?.on('data', (chunk: Buffer) => {
        agentOutput = `${agentOutput}${chunk.toString('utf8')}`.slice(-8_192);
      });
      let closed = false;
      agent.once('close', () => {
        closed = true;
      });
      const deadline = Date.now() + 45_000;
      let receipt: ReturnType<typeof nativeHandoffReceipt>;
      while (Date.now() < deadline) {
        receipt = nativeHandoffReceipt(core);
        if (receipt !== undefined || closed) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      await resources.stopChild(agent);
      await resources.stopChild(gateway);
      const gapsFile = join(dataDir, 'platform-diagnostics.jsonl');
      const gaps = existsSync(gapsFile) ? readFileSync(gapsFile, 'utf8') : '';
      expect(receipt, JSON.stringify({ gaps, gatewayOutput, agentOutput })).toBeDefined();
      assertMacosNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
    } finally {
      execFileSync('/usr/bin/security', ['delete-keychain', keychainPath]);
    }
  });
});
