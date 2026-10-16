import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { defaultClinePluginDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { afterEach, describe, expect, it } from 'vitest';
import { clineInstallationIdForDataDir } from '../adapters/cline/cline-plugin-definition.js';
import { ClinePluginInstaller } from '../adapters/cline/cline-plugin-installer.js';
import { FileClinePluginProbe } from '../adapters/cline/cline-plugin-probe.js';
import { ClineInstallationProbe } from '../adapters/cline/platform/cline-probe.js';
import { defaultClineBridgePluginPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { windowsAgentCellCommand } from '../test-support/windows-agent-cell.js';
import { assertWindowsNativeDecisionHandoff, nativeHandoffReceipt, startWindowsNativeDecisionCore } from '../test-support/windows-native-decision-handoff.js';
import {
  execWindowsNative as execFileAsync,
  spawnWindowsNative as spawn,
  WindowsNativeProcessOwner as TestProcessResourceOwner,
} from '../test-support/windows-native-process.js';

const formal = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'cline';
const cellCommand = formal ? windowsAgentCellCommand('cline') : null;
if (formal && cellCommand === null) throw new Error('Missing exact Windows native Agent installation');

let core: RunningCore | null = null;
let root: string | null = null;
let provider: NativeContextProvider | null = null;
let resources: TestProcessResourceOwner | null = null;
let closeProxy: (() => Promise<void>) | null = null;

afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of [() => resources?.close(), () => core?.close(), () => provider?.close(), () => closeProxy?.()]) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  resources = null;
  core = null;
  provider = null;
  closeProxy = null;

  if (failures.length > 0) throw new AggregateError(failures, 'Native Windows fixture cleanup failed');
  if (root !== null) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe.skipIf(!formal)('Cline native Windows Context handoff', () => {
  it('carries exact Context into native model input and visible output, and withholds it in a fresh session after revocation', {
    timeout: 150_000,
  }, async () => {
    const tempRoot = process.env['RUNNER_TEMP'];
    const executable = cellCommand?.executable;
    if (!tempRoot || !executable) {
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
    // Reject outbound update/telemetry requests immediately; an unbound proxy
    // port makes the native CLI wait for connection retries even for --version.
    const proxy = createServer((_request, response) => {
      response.writeHead(403, { Connection: 'close' });
      response.end();
    });
    const sockets = new Set<Socket>();
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    proxy.on('connect', (_request, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    closeProxy = async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve())));
    };
    await once(proxy.listen(0, '127.0.0.1'), 'listening');
    const address = proxy.address();
    if (address === null || typeof address === 'string') throw new Error('Cline outbound proxy address unavailable');
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    const nativeEnvironment: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${dirname(executable)};${dirname(process.execPath)};${process.env['PATH'] ?? ''}`,
      HOME: root,
      TMPDIR: root,
      LANG: 'en_US.UTF-8',
      CLINE_HOME: clineHome,
      CLINE_LOG_LEVEL: 'debug',
      SAPILUME_DATA_DIR: dataDir,

      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      ALL_PROXY: proxyUrl,
      NO_PROXY: '127.0.0.1,localhost',
    };
    {
      const pluginDir = defaultClinePluginDir(nativeEnvironment);
      const expectation = {
        bridgePluginPath: defaultClineBridgePluginPath,
        dataDir,
        installationIdPath: join(pluginDir, '.sapilume-installation-id'),
        installationId: clineInstallationIdForDataDir(dataDir),
      };
      const installer = new ClinePluginInstaller(pluginDir, expectation);
      await installer.installOrRepair();
      await execFileAsync(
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
      expect((await probe.probeCline()).cli).toEqual({ version: '3.0.61', error: null });
      expect((await pluginProbe.probeClinePlugin()).configured).toBe(true);
      const fixture = await startWindowsNativeDecisionCore({
        dataDir,
        uiDir,

        agentType: 'cline',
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
