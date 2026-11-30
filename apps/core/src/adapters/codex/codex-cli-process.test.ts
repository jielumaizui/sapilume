import { beforeEach, describe, expect, it, vi } from 'vitest';

const processMocks = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock('../agent-connector/cli-process-runner.js', () => ({
  CliProcessRunner: class {
    run = processMocks.run;
  },
}));

import { codexProcessInvocation, ProcessCodexCliRunner } from './codex-cli-process.js';

beforeEach(() => {
  processMocks.run.mockReset();
});

describe('Codex process command owner', () => {
  it('uses direct argv on POSIX and an encoded fixed PowerShell script on Windows', () => {
    expect(
      codexProcessInvocation({
        args: ['plugin', 'add', 'sapilume:plugin'],
        codexHome: '/tmp/codex-home',
        platform: 'darwin',
      }),
    ).toMatchObject({
      executable: 'codex',
      args: ['plugin', 'add', 'sapilume:plugin'],
      env: { CODEX_HOME: '/tmp/codex-home' },
    });

    const windows = codexProcessInvocation({
      args: ['plugin', 'marketplace', 'add', 'C:\\path with & metacharacters'],
      codexHome: 'C:\\codex home',
      platform: 'win32',
      systemRoot: 'C:\\Windows',
    });
    expect(windows.executable).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(windows.args).toContain('-EncodedCommand');
    expect(windows.args.join(' ')).not.toContain('path with & metacharacters');
    expect(windows.env['SAPILUME_AGENT_CLI_ARGS_JSON']).toBe('["plugin","marketplace","add","C:\\\\path with & metacharacters"]');
  });

  it('allows an exact executable only for isolated tests and pinned callers', () => {
    const invocation = codexProcessInvocation({
      args: ['--version'],
      codexHome: 'C:\\codex-home',
      executable: 'C:\\pinned\\codex.cmd',
      platform: 'win32',
      systemRoot: 'C:\\Windows',
    });
    const script = Buffer.from(invocation.args.at(-1)!, 'base64').toString('utf16le');
    expect(invocation.executable).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(invocation.env['SAPILUME_AGENT_CLI_COMMAND_JSON']).toBe('"C:\\\\pinned\\\\codex.cmd"');
    expect(script).toContain('Test-Path -LiteralPath $commandPath -PathType Leaf');
    expect(script).not.toContain('Get-Command');
  });

  it.each([undefined, 'C:\\native tools\\codex.cmd'])('uses UTF-8 for Windows plugin and app-server output with executable %s', (executable) => {
    const invocation = codexProcessInvocation({
      args: ['app-server', '--stdio'],
      codexHome: 'C:\\资料\\codex',
      executable,
      platform: 'win32',
    });
    const script = Buffer.from(invocation.args.at(-1)!, 'base64').toString('utf16le');
    expect(script).toContain('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    expect(invocation.env['CODEX_HOME']).toBe('C:\\资料\\codex');
  });

  it('preserves the canonical Windows cleanup code and cause even when stderr is nonempty', async () => {
    const treeFailure = new Error('synthetic tree helper failure');
    const processFailure = Object.assign(new Error('AGENT_CLI_PROCESS_TERMINATION_FAILED', { cause: treeFailure }), {
      code: 'AGENT_CLI_PROCESS_TERMINATION_FAILED',
      killed: true,
    });
    processMocks.run.mockResolvedValue({ error: processFailure, stdout: '', stderr: 'misleading command stderr' });

    const failure = await new ProcessCodexCliRunner(10_000, 'C:\\pinned\\codex.cmd').run(['plugin', 'list'], 'C:\\codex-home').catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'CODEX_CLI_FAILED',
      processErrorCode: 'AGENT_CLI_PROCESS_TERMINATION_FAILED',
      message: 'codex plugin list failed: AGENT_CLI_PROCESS_TERMINATION_FAILED',
    });
    expect((failure as Error).cause).toBe(processFailure);
  });

  it('forwards the exact late-close settlement with a Windows cleanup failure', async () => {
    let releaseSettlement!: () => void;
    const processSettlement = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    const processFailure = Object.assign(new Error('AGENT_CLI_PROCESS_CLOSE_TIMEOUT'), {
      code: 'AGENT_CLI_PROCESS_CLOSE_TIMEOUT',
      killed: true,
      processSettlement,
    });
    processMocks.run.mockResolvedValue({ error: processFailure, stdout: '', stderr: 'misleading command stderr' });

    const failure = await new ProcessCodexCliRunner(10_000, 'C:\\pinned\\codex.cmd')
      .run(['plugin', 'add', 'sapilume@sapilume-local'], 'C:\\codex-home')
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'CODEX_CLI_FAILED',
      processErrorCode: 'AGENT_CLI_PROCESS_CLOSE_TIMEOUT',
      processSettlement,
    });
    expect((failure as Error).cause).toBe(processFailure);
    releaseSettlement();
    await processSettlement;
  });

  it('keeps the baseline stderr-first Codex failure envelope for ordinary command failures', async () => {
    const processFailure = Object.assign(new Error('ordinary exit'), { code: 23 });
    processMocks.run.mockResolvedValue({ error: processFailure, stdout: '', stderr: 'baseline stderr' });

    const failure = await new ProcessCodexCliRunner(10_000).run(['plugin', 'list'], '/tmp/codex-home').catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'CODEX_CLI_FAILED',
      message: 'codex plugin list failed: baseline stderr',
    });
    expect('processErrorCode' in (failure as object)).toBe(false);
    expect((failure as Error).cause).toBeUndefined();
  });
});
