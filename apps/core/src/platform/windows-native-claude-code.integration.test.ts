import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeHookInstaller } from '../adapters/claude-code/claude-code-hook-installer.js';
import { FileClaudeCodeHookProbe } from '../adapters/claude-code/claude-code-hook-probe.js';
import { ClaudeCodeInstallationProbe } from '../adapters/claude-code/platform/claude-code-probe.js';
import { defaultClaudeCodeBridgeMainPath } from '../composition/paths.js';
import type { RunningCore } from '../composition/root.js';
import { windowsAgentCellCommand } from '../test-support/windows-agent-cell.js';
import { assertWindowsNativeDecisionHandoff, nativeHandoffReceipt, startWindowsNativeDecisionCore } from '../test-support/windows-native-decision-handoff.js';
import { WindowsNativeProcessOwner } from '../test-support/windows-native-process.js';

const formal = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'claude-code';
const cellCommand = formal ? windowsAgentCellCommand('claude-code') : null;
if (formal && cellCommand === null) throw new Error('Missing exact Windows native Agent installation');
let core: RunningCore | null = null;
let root: string | null = null;
let resources: WindowsNativeProcessOwner | null = null;
let inputServer: Server | null = null;
let inputSocket: Socket | null = null;

afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of [
    () => resources?.close(),
    () => core?.close(),
    () =>
      new Promise<void>((resolveClose) => {
        inputSocket?.destroy();
        if (inputServer === null) resolveClose();
        else inputServer.close(() => resolveClose());
      }),
  ]) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  resources = null;
  core = null;
  inputSocket = null;
  inputServer = null;
  if (failures.length > 0) throw new AggregateError(failures, 'Native Windows fixture cleanup failed');
  if (root !== null) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe.skipIf(!formal)('Claude Code native Windows Context handoff', () => {
  it('carries one P5 decision block through the interactive native CLI Hook into the Core exposure', { timeout: 90_000 }, async () => {
    const tempRoot = process.env['RUNNER_TEMP'];
    const executable = cellCommand?.executable;
    if (!tempRoot || !executable) throw new Error('Claude native test lacks its isolated Windows cell');
    root = mkdtempSync(join(realpathSync(tempRoot), 'claude-native-'));
    const claudeDir = join(root, 'claude-config');
    const dataDir = join(root, 'sapilume-data');
    const uiDir = join(root, 'ui');
    const workDir = join(root, 'work');
    mkdirSync(uiDir);
    mkdirSync(workDir);
    writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
    const expectation = { nodePath: process.execPath, bridgeMainPath: defaultClaudeCodeBridgeMainPath };
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    installer.applyInstallationIdentity(randomUUID());
    await installer.applyHooks();
    writeFileSync(
      join(claudeDir, '.claude.json'),
      JSON.stringify({
        hasCompletedOnboarding: true,
        projects: { [realpathSync(workDir)]: { hasTrustDialogAccepted: true } },
      }),
    );
    const probe = new ClaudeCodeInstallationProbe(10_000, { executable, claudeDir });
    const hookProbe = new FileClaudeCodeHookProbe(claudeDir, expectation);
    expect((await probe.probeClaudeCode()).cli.version).toBe('2.1.231');
    expect((await hookProbe.probeClaudeCodeHooks()).configured).toBe(true);
    const fixture = await startWindowsNativeDecisionCore({
      dataDir,
      uiDir,
      agentType: 'claude-code',
      probes: { claudeCodeProbe: probe, claudeCodeHookProbe: hookProbe },
    });
    core = fixture.core;
    resources = new WindowsNativeProcessOwner();
    const nativeEnvironment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        [
          'PATH',
          'SYSTEMROOT',
          'WINDIR',
          'COMSPEC',
          'PATHEXT',
          'USERPROFILE',
          'APPDATA',
          'LOCALAPPDATA',
          'TEMP',
          'TMP',
          'PROGRAMFILES',
          'PROGRAMFILES(X86)',
          'PROGRAMW6432',
        ].includes(key.toUpperCase()),
      ),
    );
    const inputPipe = `sapilume-native-terminal-${randomUUID()}`;
    inputServer = createServer((socket) => {
      inputSocket = socket;
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      inputServer!.once('error', rejectListen);
      inputServer!.listen(`\\\\.\\pipe\\${inputPipe}`, resolveListen);
    });
    const child = resources.trackChild(
      spawn(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          fileURLToPath(new URL('../../../../scripts/fixtures/windows-native-terminal.ps1', import.meta.url)),
          '-Executable',
          executable,
        ],
        {
          cwd: workDir,
          env: {
            ...nativeEnvironment,
            HOME: root,
            TERM: 'xterm-256color',
            CLAUDE_CONFIG_DIR: claudeDir,
            SAPILUME_NATIVE_DEBUG_FILE: join(root, 'claude-debug.log'),
            SAPILUME_NATIVE_INPUT_PIPE: inputPipe,
            SAPILUME_DATA_DIR: dataDir,
            ANTHROPIC_API_KEY: 'sk-ant-api03-sapilume-windows-native-test',
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            HTTP_PROXY: 'http://127.0.0.1:9',
            HTTPS_PROXY: 'http://127.0.0.1:9',
            ALL_PROXY: 'http://127.0.0.1:9',
            NO_PROXY: '127.0.0.1,localhost',
          },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      ),
    );
    let output = '';
    let answeredKey = false;
    let answeredTrust = false;
    let sentPrompt = false;
    const consume = (chunk: Buffer) => {
      output = `${output}${chunk.toString('utf8')}`.slice(-32_768);
      const visible = stripVTControlCharacters(output);
      if (!answeredTrust && visible.includes('Yes, I trust this folder')) {
        answeredTrust = true;
        setTimeout(() => inputSocket?.write('\r'), 250);
      }
      if (!answeredKey && visible.includes('recommended')) {
        answeredKey = true;
        setTimeout(() => inputSocket?.write('\x1b[A\r'), 250);
      }
      if (!sentPrompt && visible.includes('logged')) {
        sentPrompt = true;
        setTimeout(() => {
          inputSocket?.write('Should I choose production dependency Alpha or Beta? Check maintenance history and exit cost.\r');
          // The native multiline paste handler settles before Enter submits.
          setTimeout(() => inputSocket?.write('\r'), 250);
        }, 250);
      }
    };
    child.stdout?.on('data', consume);
    child.stderr?.on('data', consume);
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
    const gapsPath = join(dataDir, 'platform-diagnostics.jsonl');
    const gaps = existsSync(gapsPath) ? readFileSync(gapsPath, 'utf8') : '';
    const debugPath = join(root, 'claude-debug.log');
    const debug = existsSync(debugPath) ? readFileSync(debugPath, 'utf8').slice(-32_768) : '';
    expect(receipt, JSON.stringify({ gaps, output, debug })).toBeDefined();
    assertWindowsNativeDecisionHandoff({ core, standardRevisionId: fixture.standardRevisionId, receipt: receipt! });
  });
});
