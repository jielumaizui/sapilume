import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeHookInstaller } from '../adapters/claude-code/claude-code-hook-installer.js';
import { FileClaudeCodeHookProbe } from '../adapters/claude-code/claude-code-hook-probe.js';
import { ClaudeCodeInstallationProbe } from '../adapters/claude-code/platform/claude-code-probe.js';
import { defaultClaudeCodeBridgeMainPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { assertMacosNativeDecisionHandoff, nativeHandoffReceipt, startMacosNativeDecisionCore } from '../test-support/macos-native-decision-handoff.js';
import { assertNativeContextOutput, type NativeContextProvider, startNativeContextProvider } from '../test-support/native-context-provider.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';

const formal = process.platform === 'darwin' && process.env['SAPILUME_MACOS_REAL_TESTS'] === '1';
if (formal && process.env['SAPILUME_MACOS_REAL_AGENT'] !== 'claude-code') {
  throw new Error('Claude Code native handoff test was launched outside its exact platform cell');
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

describe.skipIf(!formal)('Claude Code native macOS Context handoff', () => {
  it('carries exact Context into native model input and visible output, and withholds it in a fresh session after revocation', {
    timeout: 90_000,
  }, async () => {
    const tempRoot = process.env['SAPILUME_MACOS_REAL_TEMP_ROOT'];
    const keychainPath = process.env['SAPILUME_MACOS_REAL_KEYCHAIN'];
    const executable = process.env['SAPILUME_MACOS_REAL_AGENT_EXECUTABLE'];
    if (!tempRoot || !keychainPath || !executable || keychainPath !== join(tempRoot, 'isolated-test.keychain-db')) {
      throw new Error('Claude Code native test lacks the exact isolated platform scope');
    }
    root = mkdtempSync(join(realpathSync(tempRoot), 'claude-native-'));
    const claudeDir = join(root, 'claude-config');
    const dataDir = join(root, 'sapilume-data');
    const uiDir = join(root, 'ui');
    const workDir = join(root, 'work');
    mkdirSync(uiDir);
    mkdirSync(workDir);
    writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
    provider = await startNativeContextProvider();
    const password = `sapilume-claude-${process.pid}`;
    execFileSync('/usr/bin/security', ['create-keychain', '-p', password, keychainPath]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychainPath]);
    try {
      const expectation = { nodePath: process.execPath, bridgeMainPath: defaultClaudeCodeBridgeMainPath };
      const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
      installer.applyInstallationIdentity(randomUUID());
      await installer.applyHooks();
      const syntheticKey = 'sk-ant-api03-sapilume-macos-native-test';
      writeFileSync(
        join(claudeDir, '.claude.json'),
        JSON.stringify({
          hasCompletedOnboarding: true,
          projects: { [realpathSync(workDir)]: { hasTrustDialogAccepted: true } },
        }),
      );
      const probe = new ClaudeCodeInstallationProbe(10_000, { executable, claudeDir });
      const hookProbe = new FileClaudeCodeHookProbe(claudeDir, expectation);
      expect((await probe.probeClaudeCode()).cli.version).toBe(process.env['SAPILUME_MACOS_REAL_AGENT_VERSION']);
      expect((await hookProbe.probeClaudeCodeHooks()).configured).toBe(true);
      const fixture = await startMacosNativeDecisionCore({
        dataDir,
        uiDir,
        keychainPath,
        agentType: 'claude-code',
        probes: { claudeCodeProbe: probe, claudeCodeHookProbe: hookProbe },
      });
      core = fixture.core;
      resources = new TestProcessResourceOwner();
      for (const revoked of [false, true]) {
        const fromRequest = provider!.requests.length;
        const child = resources.trackChild(
          spawn(
            '/usr/bin/expect',
            [
              '-c',
              [
                'set timeout 15',
                'set prompt {Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.}',
                'spawn $env(SAPILUME_MACOS_REAL_AGENT_EXECUTABLE) --no-chrome --tools {} -- $prompt',
                'set timeout 30',
                'expect {',
                '  -re {recommended} {send -- "\\033\\[A\\r"; exp_continue}',
                '  eof {}',
                '  timeout {exit 1}',
                '}',
              ].join('\n'),
            ],
            {
              cwd: workDir,
              env: {
                PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
                HOME: root,
                TMPDIR: root,
                LANG: 'en_US.UTF-8',
                TERM: 'xterm-256color',
                CLAUDE_CONFIG_DIR: claudeDir,
                SAPILUME_DATA_DIR: dataDir,
                SAPILUME_MACOS_REAL_AGENT_EXECUTABLE: executable,
                SAPILUME_MACOS_REAL_TESTS: '1',
                SAPILUME_MACOS_REAL_TEMP_ROOT: tempRoot,
                SAPILUME_MACOS_REAL_KEYCHAIN: keychainPath,
                ANTHROPIC_API_KEY: syntheticKey,
                ANTHROPIC_BASE_URL: provider!.url,
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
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
        let diagnostics = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          output = `${output}${chunk.toString('utf8')}`.slice(-16_384);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          diagnostics = `${diagnostics}${chunk.toString('utf8')}`.slice(-16_384);
        });
        let closed = false;
        child.once('close', () => {
          closed = true;
        });
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (
            closed ||
            provider!.requests
              .slice(fromRequest)
              .some(
                (request) =>
                  request.input.includes('Should I choose production dependency Alpha or Beta?') && stripVTControlCharacters(output).includes(request.output),
              )
          )
            break;
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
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
