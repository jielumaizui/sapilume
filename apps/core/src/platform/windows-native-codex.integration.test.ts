import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { afterEach, describe, expect, it } from 'vitest';
import { ProcessCodexCliRunner, probeCodexCliVersion } from '../adapters/codex/codex-cli-process.js';
import { CodexPluginInstaller } from '../adapters/codex/codex-plugin-installer.js';
import { FileCodexPluginProbe } from '../adapters/codex/codex-plugin-probe.js';
import { WindowsCodexProbe } from '../adapters/codex/platform/windows-codex-probe.js';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { windowsAgentCellCommand } from '../test-support/windows-agent-cell.js';
import { assertWindowsNativeDecisionHandoff, nativeHandoffReceipt, startWindowsNativeDecisionCore } from '../test-support/windows-native-decision-handoff.js';
import { spawnWindowsNative as spawn, WindowsNativeProcessOwner as TestProcessResourceOwner } from '../test-support/windows-native-process.js';

const formal = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'codex';
const cellCommand = formal ? windowsAgentCellCommand('codex') : null;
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

describe.skipIf(!formal)('Codex native Windows Context handoff', () => {
  it('carries exact Context into native model input and visible output, and withholds it in a fresh session after revocation', {
    timeout: 150_000,
  }, async () => {
    const tempRoot = process.env['RUNNER_TEMP'];
    const executable = cellCommand?.executable;
    const home = process.env['USERPROFILE'];
    if (!tempRoot || !executable || !home) {
      throw new Error('Codex native test lacks the exact isolated platform scope');
    }
    root = mkdtempSync(join(tempRoot, 'codex-native-'));
    const codexHome = join(root, 'codex-home');
    const dataDir = join(root, 'sapilume-data');
    const uiDir = join(root, 'ui');
    const marketplace = join(root, 'marketplace');
    const workDir = join(root, 'work');
    mkdirSync(uiDir);
    mkdirSync(workDir);
    writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
    provider = await startNativeContextProvider();
    {
      const installer = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath },
        new ProcessCodexCliRunner(30_000, executable),
      );
      await installer.install(codexHome, marketplace);
      const configPath = join(codexHome, 'config.toml');
      writeFileSync(
        configPath,
        [
          'model_provider = "sapilume_loopback"',
          readFileSync(configPath, 'utf8'),
          '[model_providers.sapilume_loopback]',
          'name = "Sapilume local"',
          `base_url = "${provider.url}/v1"`,
          'env_key = "SAPILUME_FAKE_KEY"',
          'wire_api = "responses"',
          '',
        ].join('\n'),
      );
      resources = new TestProcessResourceOwner();
      const nativeArgs = (prompt: string) => ['exec', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', prompt];
      const nativeEnvironment = {
        ...process.env,
        CODEX_HOME: codexHome,
        SAPILUME_FAKE_KEY: 'synthetic-only',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        ALL_PROXY: 'http://127.0.0.1:9',
        NO_PROXY: '127.0.0.1,localhost',
      };
      const installationIdPath = join(codexHome, 'installation_id');
      expect(existsSync(installationIdPath)).toBe(false);
      const identityChild = resources.trackChild(
        spawn(executable, nativeArgs('Native identity initialization.'), {
          cwd: workDir,
          env: { ...nativeEnvironment, SAPILUME_DATA_DIR: join(root, 'identity-data') },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
        true,
      );
      let identityOutput = '';
      identityChild.stdout?.on('data', (chunk: Buffer) => {
        identityOutput += chunk.toString('utf8');
      });
      identityChild.stderr?.on('data', (chunk: Buffer) => {
        identityOutput += chunk.toString('utf8');
      });
      for (let attempt = 0; attempt < 150 && !existsSync(installationIdPath); attempt += 1) {
        if (identityChild.exitCode !== null) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      await resources.stopChild(identityChild);
      expect(existsSync(installationIdPath), identityOutput).toBe(true);
      expect(readFileSync(installationIdPath, 'utf8').trim()).toMatch(/^[0-9a-f-]{36}$/u);
      const expected = { nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath, templatesDir: codexPluginTemplatesDir };
      const probe = new WindowsCodexProbe(10_000, home, codexHome, () => probeCodexCliVersion({ codexHome, executable, timeoutMs: 10_000 }));
      const pluginProbe = new FileCodexPluginProbe(codexHome, expected);
      expect((await probe.probeCodex()).cli.version).toBe('0.146.0');
      expect((await pluginProbe.probeCodexPlugin()).pluginInstalled).toBe(true);

      const fixture = await startWindowsNativeDecisionCore({
        dataDir,
        uiDir,

        agentType: 'codex',
        probes: { codexProbe: probe, codexPluginProbe: pluginProbe },
      });
      core = fixture.core;

      for (const revoked of [false, true]) {
        const fromRequest = provider!.requests.length;
        const child = resources.trackChild(
          spawn(executable, nativeArgs('Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.'), {
            cwd: workDir,
            env: { ...nativeEnvironment, SAPILUME_DATA_DIR: dataDir },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          }),
          true,
        );
        let hostOutput = '';
        let diagnostics = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          hostOutput = `${hostOutput}${chunk.toString('utf8')}`.slice(-16_384);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          diagnostics = `${diagnostics}${chunk.toString('utf8')}`.slice(-16_384);
        });
        let closed = false;
        child.once('close', () => {
          closed = true;
        });
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          if (closed) break;
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        expect(closed, `${hostOutput}\n${diagnostics}`).toBe(true);
        expect(child.exitCode, `${hostOutput}\n${diagnostics}`).toBe(0);
        await resources.stopChild(child);
        if (revoked) {
          assertNativeContextOutput(provider!, fromRequest, hostOutput, null);
        } else {
          const receipt = nativeHandoffReceipt(core);
          expect(receipt, `${hostOutput}\n${diagnostics}`).toBeDefined();
          assertWindowsNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
          const block = core.stack.context.explain({ packId: receipt!.pack_id })!.decisionSupport!.block!.content;
          assertNativeContextOutput(provider!, fromRequest, hostOutput, block);
          const grants = core.stack.dataLifecycle.listCurrentGrantedGrants('CONTEXT_DELIVERY', core.stack.userControl.getState().userId);
          expect(grants).toHaveLength(1);
          core.stack.dataLifecycle.revokeGrant(grants[0]!.permissionId);
        }
      }
      expect(existsSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME))).toBe(true);
    }
  });
});
