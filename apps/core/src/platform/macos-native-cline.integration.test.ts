import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultClinePluginDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { afterEach, describe, expect, it } from 'vitest';
import { clineInstallationIdForDataDir } from '../adapters/cline/cline-plugin-definition.js';
import { ClinePluginInstaller } from '../adapters/cline/cline-plugin-installer.js';
import { FileClinePluginProbe } from '../adapters/cline/cline-plugin-probe.js';
import { ClineInstallationProbe } from '../adapters/cline/platform/cline-probe.js';
import { defaultClineBridgePluginPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { assertMacosNativeDecisionHandoff, nativeHandoffReceipt, startMacosNativeDecisionCore } from '../test-support/macos-native-decision-handoff.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';

const formal = process.platform === 'darwin' && process.env['SAPILUME_MACOS_REAL_TESTS'] === '1';
if (formal && process.env['SAPILUME_MACOS_REAL_AGENT'] !== 'cline') {
  throw new Error('Cline native handoff test was launched outside its exact platform cell');
}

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
  if (failures.length > 0) throw new AggregateError(failures, 'Native macOS fixture cleanup failed');
  if (root !== null) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe.skipIf(!formal)('Cline native macOS Context handoff', () => {
  it('carries exact Context into native model input and visible output, and withholds it in a fresh session after revocation', {
    timeout: 150_000,
  }, async () => {
    const tempRoot = process.env['SAPILUME_MACOS_REAL_TEMP_ROOT'];
    const keychainPath = process.env['SAPILUME_MACOS_REAL_KEYCHAIN'];
    const executable = process.env['SAPILUME_MACOS_REAL_AGENT_EXECUTABLE'];
    if (!tempRoot || !keychainPath || !executable || keychainPath !== join(tempRoot, 'isolated-test.keychain-db')) {
      throw new Error('Cline native test lacks the exact isolated platform scope');
    }
    root = mkdtempSync(join(realpathSync(tempRoot), 'cline-native-'));
    const clineHome = join(root, 'cline-home');
    const clineData = join(clineHome, 'data');
    const dataDir = join(root, 'sapilume-data');
    const uiDir = join(root, 'ui');
    const workDir = join(root, 'work');
    mkdirSync(clineHome);
    mkdirSync(uiDir);
    mkdirSync(workDir);
    writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
    provider = await startNativeContextProvider();
    const nativeEnvironment: NodeJS.ProcessEnv = {
      PATH: `${dirname(executable)}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: root,
      TMPDIR: root,
      LANG: 'en_US.UTF-8',
      CLINE_HOME: clineHome,
      SAPILUME_DATA_DIR: dataDir,
      SAPILUME_MACOS_REAL_TESTS: '1',
      SAPILUME_MACOS_REAL_TEMP_ROOT: tempRoot,
      SAPILUME_MACOS_REAL_KEYCHAIN: keychainPath,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost',
    };
    const password = `sapilume-cline-${process.pid}`;
    execFileSync('/usr/bin/security', ['create-keychain', '-p', password, keychainPath]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychainPath]);
    try {
      const pluginDir = defaultClinePluginDir(nativeEnvironment);
      const expectation = {
        bridgePluginPath: defaultClineBridgePluginPath,
        dataDir,
        installationIdPath: join(pluginDir, '.sapilume-installation-id'),
        installationId: clineInstallationIdForDataDir(dataDir),
      };
      const installer = new ClinePluginInstaller(pluginDir, expectation);
      await installer.installOrRepair();
      execFileSync(
        executable,
        [
          'auth',
          '--provider',
          'openai',
          '--apikey',
          'synthetic-only',
          '--modelid',
          'synthetic',
          '--baseurl',
          `${provider.url}/v1`,
          '--config',
          clineHome,
          '--data-dir',
          clineData,
        ],
        { cwd: workDir, env: nativeEnvironment, timeout: 15_000 },
      );
      const probe = new ClineInstallationProbe(10_000, { executable, pluginDir, environment: nativeEnvironment });
      const pluginProbe = new FileClinePluginProbe(pluginDir, expectation);
      expect((await probe.probeCline()).cli.version).toBe(process.env['SAPILUME_MACOS_REAL_AGENT_VERSION']);
      expect((await pluginProbe.probeClinePlugin()).configured).toBe(true);
      const fixture = await startMacosNativeDecisionCore({
        dataDir,
        uiDir,
        keychainPath,
        agentType: 'cline',
        nativeExecutable: executable,
        probes: { clineProbe: probe, clinePluginProbe: pluginProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
      for (const revoked of [false, true]) {
        const fromRequest = provider!.requests.length;
        const child = resources.trackChild(
          spawn(
            executable,
            [
              '--json',
              '--auto-approve',
              'false',
              '--provider',
              'openai-compatible',
              '--key',
              'synthetic-only',
              '--model',
              'synthetic',
              '--timeout',
              '30',
              '--config',
              clineHome,
              '--data-dir',
              clineData,
              'Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.',
            ],
            {
              cwd: workDir,
              env: nativeEnvironment,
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
          assertMacosNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
          const block = core.stack.context.explain({ packId: receipt!.pack_id })!.decisionSupport!.block!.content;
          assertNativeContextOutput(provider!, fromRequest, output, block);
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
