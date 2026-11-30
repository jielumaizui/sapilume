import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { openCodeInstallationIdForDataDir } from '../adapters/opencode/opencode-plugin-definition.js';
import { OpenCodePluginInstaller } from '../adapters/opencode/opencode-plugin-installer.js';
import { FileOpenCodePluginProbe } from '../adapters/opencode/opencode-plugin-probe.js';
import { OpenCodeInstallationProbe } from '../adapters/opencode/platform/opencode-probe.js';
import { defaultOpenCodeBridgePluginPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { OPENCODE_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { assertMacosNativeDecisionHandoff, nativeHandoffReceipt, startMacosNativeDecisionCore } from '../test-support/macos-native-decision-handoff.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';

const formal = process.platform === 'darwin' && process.env['SAPILUME_MACOS_REAL_TESTS'] === '1';
if (formal && process.env['SAPILUME_MACOS_REAL_AGENT'] !== 'opencode') {
  throw new Error('OpenCode native handoff test was launched outside its exact platform cell');
}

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
  if (failures.length > 0) throw new AggregateError(failures, 'Native macOS fixture cleanup failed');
  if (root !== null) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe.skipIf(!formal)('OpenCode native macOS Context handoff', () => {
  it('carries P5 Context into native provider input and visible synthetic output, then withholds it after revocation', { timeout: 150_000 }, async () => {
    const tempRoot = process.env['SAPILUME_MACOS_REAL_TEMP_ROOT'];
    const keychainPath = process.env['SAPILUME_MACOS_REAL_KEYCHAIN'];
    const executable = process.env['SAPILUME_MACOS_REAL_AGENT_EXECUTABLE'];
    if (!tempRoot || !keychainPath || !executable || keychainPath !== join(tempRoot, 'isolated-test.keychain-db')) {
      throw new Error('OpenCode native test lacks the exact isolated platform scope');
    }
    const nativeRoot = mkdtempSync(join(realpathSync(tempRoot), 'opencode-native-'));
    root = nativeRoot;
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
    // Native SDK installation is a prerequisite, separate from the timed handoff.
    const dependenciesRoot = process.env['SAPILUME_MACOS_REAL_OPENCODE_DEPENDENCIES'];
    const lockSha256 = process.env['SAPILUME_MACOS_REAL_OPENCODE_DEPENDENCIES_LOCK_SHA256'];
    if (!dependenciesRoot || !lockSha256 || dependenciesRoot !== join(dirname(executable), '..', 'native-plugin-dependencies')) {
      throw new Error('OpenCode native dependencies are outside the exact isolated installation');
    }
    expect(
      createHash('sha256')
        .update(readFileSync(join(dependenciesRoot, 'package-lock.json')))
        .digest('hex'),
    ).toBe(lockSha256);
    const pluginManifest = JSON.parse(readFileSync(join(dependenciesRoot, 'node_modules/@opencode-ai/plugin/package.json'), 'utf8')) as { version?: string };
    expect(pluginManifest.version).toBe(process.env['SAPILUME_MACOS_REAL_AGENT_VERSION']);
    for (const directory of [configDir, join(xdgConfigDir, 'opencode')]) {
      mkdirSync(directory, { recursive: true });
      for (const leaf of ['package.json', 'package-lock.json', 'node_modules']) {
        cpSync(join(dependenciesRoot, leaf), join(directory, leaf), { recursive: true });
      }
    }
    const password = `sapilume-opencode-${process.pid}`;
    execFileSync('/usr/bin/security', ['create-keychain', '-p', password, keychainPath]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychainPath]);
    try {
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
      expect((await probe.probeOpenCode()).cli.version).toBe(process.env['SAPILUME_MACOS_REAL_AGENT_VERSION']);
      expect((await pluginProbe.probeOpenCodePlugin()).configured).toBe(true);
      const fixture = await startMacosNativeDecisionCore({
        dataDir,
        uiDir,
        keychainPath,
        agentType: 'opencode',
        nativeExecutable: executable,
        probes: { openCodeProbe: probe, openCodePluginProbe: pluginProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
      const connection = core.stack.userControl.getPrimaryAgentConnection(OPENCODE_AGENT_TYPE);
      if (connection === null) throw new Error('OpenCode registration is absent');
      core.stack.dataLifecycle.grantUse({
        useKind: 'NEW_CONVERSATION_CAPTURE',
        userId: core.stack.userControl.getState().userId,
        scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
      });
      const runNative = async (): Promise<string> => {
        const child = resources!.trackChild(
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
                PATH: `${dirname(executable)}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
                LANG: 'en_US.UTF-8',
                HOME: nativeRoot,
                TMPDIR: nativeRoot,
                XDG_CONFIG_HOME: xdgConfigDir,
                XDG_CACHE_HOME: xdgCacheDir,
                XDG_DATA_HOME: xdgDataDir,
                OPENCODE_CONFIG_DIR: configDir,
                OPENCODE_MODELS_URL: `${provider!.url}/api.json`,
                OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
                npm_config_offline: 'true',
                SAPILUME_DATA_DIR: dataDir,
                SAPILUME_MACOS_REAL_TESTS: '1',
                SAPILUME_MACOS_REAL_TEMP_ROOT: tempRoot,
                SAPILUME_MACOS_REAL_KEYCHAIN: keychainPath,
                HTTP_PROXY: undefined,
                HTTPS_PROXY: undefined,
                ALL_PROXY: undefined,
                NO_PROXY: '127.0.0.1,localhost',
              },
              detached: true,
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
        const deadline = Date.now() + 30_000;
        while (!closed && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        await resources!.stopChild(child);
        expect(closed, `${output}\n${diagnostics}`).toBe(true);
        expect(child.exitCode, `${output}\n${diagnostics}`).toBe(0);
        return output;
      };
      for (const revoked of [false, true]) {
        const fromRequest = provider.requests.length;
        const output = await runNative();
        if (revoked) {
          assertNativeContextOutput(provider, fromRequest, output, null);
        } else {
          const receipt = nativeHandoffReceipt(core);
          expect(receipt, output).toBeDefined();
          assertMacosNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
          const block = core.stack.context.explain({ packId: receipt!.pack_id })!.decisionSupport!.block!.content;
          assertNativeContextOutput(provider, fromRequest, output, block);
          const grants = core.stack.dataLifecycle.listCurrentGrantedGrants('CONTEXT_DELIVERY', core.stack.userControl.getState().userId);
          expect(grants).toHaveLength(1);
          core.stack.dataLifecycle.revokeGrant(grants[0]!.permissionId);
        }
      }
    } finally {
      execFileSync('/usr/bin/security', ['delete-keychain', keychainPath]);
    }
  });
});
