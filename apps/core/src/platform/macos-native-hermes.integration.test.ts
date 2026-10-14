import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { HermesPluginInstaller } from '../adapters/hermes/hermes-plugin-installer.js';
import { FileHermesPluginProbe } from '../adapters/hermes/hermes-plugin-probe.js';
import { HermesInstallationProbe } from '../adapters/hermes/platform/hermes-probe.js';
import { defaultHermesBridgeMainPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { assertMacosNativeDecisionHandoff, nativeHandoffReceipt, startMacosNativeDecisionCore } from '../test-support/macos-native-decision-handoff.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';

const formal = process.platform === 'darwin' && process.env['SAPILUME_MACOS_REAL_TESTS'] === '1';
if (formal && process.env['SAPILUME_MACOS_REAL_AGENT'] !== 'hermes') {
  throw new Error('Hermes native handoff test was launched outside its exact platform cell');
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

describe.skipIf(!formal)('Hermes native macOS Context handoff', () => {
  it('carries one P5 decision block through the official Python plugin into the Core exposure', { timeout: 90_000 }, async () => {
    const tempRoot = process.env['SAPILUME_MACOS_REAL_TEMP_ROOT'];
    const keychainPath = process.env['SAPILUME_MACOS_REAL_KEYCHAIN'];
    const executable = process.env['SAPILUME_MACOS_REAL_AGENT_EXECUTABLE'];
    if (!tempRoot || !keychainPath || !executable || keychainPath !== join(tempRoot, 'isolated-test.keychain-db')) {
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
    const password = `sapilume-hermes-${process.pid}`;
    execFileSync('/usr/bin/security', ['create-keychain', '-p', password, keychainPath]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychainPath]);
    try {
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
      expect((await probe.probeHermes()).cli.version).toBe('0.22.0');
      expect((await pluginProbe.probeHermesPlugin()).configured).toBe(true);
      const fixture = await startMacosNativeDecisionCore({
        dataDir,
        uiDir,
        keychainPath,
        agentType: 'hermes',
        probes: { hermesProbe: probe, hermesPluginProbe: pluginProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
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
              PATH: `${dirname(executable)}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
              HOME: root,
              TMPDIR: root,
              LANG: 'en_US.UTF-8',
              HERMES_HOME: hermesHome,
              SAPILUME_DATA_DIR: dataDir,
              SAPILUME_MACOS_REAL_TESTS: '1',
              SAPILUME_MACOS_REAL_TEMP_ROOT: tempRoot,
              SAPILUME_MACOS_REAL_KEYCHAIN: keychainPath,
              OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
              OPENAI_API_KEY: 'synthetic-only',
              HTTP_PROXY: 'http://127.0.0.1:9',
              HTTPS_PROXY: 'http://127.0.0.1:9',
              ALL_PROXY: 'http://127.0.0.1:9',
              NO_PROXY: '127.0.0.1,localhost',
            },
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        ),
        true,
      );
      let output = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        output = `${output}${chunk.toString('utf8')}`.slice(-8_192);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        output = `${output}${chunk.toString('utf8')}`.slice(-8_192);
      });
      let closed = false;
      child.once('close', () => {
        closed = true;
      });
      const deadline = Date.now() + 45_000;
      let receipt: ReturnType<typeof nativeHandoffReceipt>;
      while (Date.now() < deadline) {
        receipt = nativeHandoffReceipt(core);
        if (receipt !== undefined || closed) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      await resources.stopChild(child);
      const gapsFile = join(dataDir, 'platform-diagnostics.jsonl');
      const gaps = existsSync(gapsFile) ? readFileSync(gapsFile, 'utf8') : '';
      expect(receipt, JSON.stringify({ gaps, nativeOutput: output })).toBeDefined();
      assertMacosNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
    } finally {
      execFileSync('/usr/bin/security', ['delete-keychain', keychainPath]);
    }
  });
});
