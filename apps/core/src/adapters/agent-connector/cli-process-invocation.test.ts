import { posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cliProcessInvocation, macosAgentCliEnvironment, windowsCliNotFound, windowsCliResolutionInvocation } from './cli-process-invocation.js';

describe('Agent CLI process invocation', () => {
  it('resolves Windows npm shims through one encoded PowerShell owner without command interpolation', () => {
    const environment = { PATH: 'C:\\npm' };
    const invocation = cliProcessInvocation({
      executable: 'cline',
      args: ['session', 'list', '--format', 'json'],
      environment,
      platform: 'win32',
      systemRoot: 'C:\\Windows',
    });

    expect(invocation.executable).toBe(win32.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    expect(invocation.args).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      expect.stringMatching(/^[A-Za-z0-9+/]+=*$/u),
    ]);
    expect(invocation.env).toMatchObject({
      PATH: 'C:\\npm',
      SAPILUME_AGENT_CLI_COMMAND_JSON: '"cline"',
      SAPILUME_AGENT_CLI_ARGS_JSON: '["session","list","--format","json"]',
    });
    expect(invocation.args.join(' ')).not.toContain('cline');
  });

  it('strips test-runner markers from the external CLI environment on Windows', () => {
    // The pinned openclaw CLI silences its stdout when process.env.VITEST is
    // set; an external Agent CLI must never see our runner's markers.
    const invocation = cliProcessInvocation({
      executable: 'openclaw',
      args: ['plugins', 'list', '--json'],
      environment: { PATH: 'C:\\npm', VITEST: 'true', VITEST_WORKER_ID: '3', vitest_pool_id: 'pool', ViTeSt: 'mixed', KEEP_ME: '1' },
      platform: 'win32',
      systemRoot: 'C:\\Windows',
    });
    expect(invocation.env['VITEST']).toBeUndefined();
    expect(invocation.env['VITEST_WORKER_ID']).toBeUndefined();
    expect(invocation.env['vitest_pool_id']).toBeUndefined();
    expect(invocation.env['ViTeSt']).toBeUndefined();
    expect(invocation.env['KEEP_ME']).toBe('1');
    expect(invocation.env['PATH']).toBe('C:\\npm');
  });

  it('dispatches a pinned absolute Windows shim without resolving PATH or Get-Command', () => {
    const invocation = cliProcessInvocation({
      executable: 'C:\\pinned\\codex.cmd',
      args: ['--version'],
      environment: { PATH: 'C:\\ambient' },
      platform: 'win32',
      systemRoot: 'C:\\Windows',
    });
    const script = Buffer.from(invocation.args.at(-1)!, 'base64').toString('utf16le');
    expect(script).toContain('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    expect(script).toContain('Test-Path -LiteralPath $commandPath -PathType Leaf');
    expect(script).not.toContain('Get-Command');
    expect(invocation.env['SAPILUME_AGENT_CLI_COMMAND_JSON']).toBe('"C:\\\\pinned\\\\codex.cmd"');
  });

  it.each(['C:\\pinned\\codex.cmd', '\\\\server\\share\\codex.cmd'])('recognizes the Windows absolute path shape %s on every test host', (executable) => {
    const invocation = cliProcessInvocation({
      executable,
      args: ['--version'],
      environment: { PATH: 'C:\\ambient' },
      platform: 'win32',
      systemRoot: 'C:\\Windows',
    });

    const script = Buffer.from(invocation.args.at(-1)!, 'base64').toString('utf16le');
    expect(script).toContain('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    expect(script).toContain('Test-Path -LiteralPath $commandPath -PathType Leaf');
    expect(script).not.toContain('Get-Command');
    expect(invocation.env['SAPILUME_AGENT_CLI_COMMAND_JSON']).toBe(JSON.stringify(executable));
  });

  it('passes JSON and code arguments unmodified to an exact Windows native executable', () => {
    const executable = 'C:\\Agent Tools\\测试.EXE';
    const args = ['--value', JSON.stringify({ label: '测试 "native" \\ path' }), '-e', 'process.stdout.write("a")'];
    const environment = { PATH: 'C:\\runtime', VITEST: 'true' };
    expect(cliProcessInvocation({ executable, args, environment, platform: 'win32' })).toEqual({
      executable,
      args,
      env: { PATH: 'C:\\runtime' },
    });
  });

  it('keeps POSIX execution direct and recognizes only the typed Windows absence marker', () => {
    const environment = { PATH: '/usr/bin' };
    expect(cliProcessInvocation({ executable: 'hermes', args: ['--version'], environment, platform: 'linux' })).toEqual({
      executable: 'hermes',
      args: ['--version'],
      env: environment,
    });
    expect(windowsCliNotFound({ code: 127 }, 'SAPILUME_AGENT_CLI_NOT_FOUND\n')).toBe(true);
    expect(windowsCliNotFound({ code: 127 }, 'different failure')).toBe(false);
  });

  it('gives a macOS service the native Agent directories and Node without reading the shell profile', () => {
    const environment = { HOME: '/Users/fixture', PATH: '/usr/bin:.:/bin:/usr/bin', KEEP: '1' };
    const invocation = cliProcessInvocation({ executable: 'opencode', args: ['--version'], environment, platform: 'darwin' });
    expect(invocation).toMatchObject({ executable: 'opencode', args: ['--version'], env: { KEEP: '1' } });
    const directories = invocation.env['PATH']?.split(':');
    expect(directories).toEqual([
      ...new Set([
        '/usr/bin',
        '/bin',
        ...(posix.isAbsolute(process.execPath) ? [posix.dirname(process.execPath)] : []),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/Users/fixture/.local/bin',
        '/Users/fixture/.opencode/bin',
        '/Users/fixture/npm-global/bin',
        '/Users/fixture/.npm-global/bin',
        '/Users/fixture/Library/pnpm',
      ]),
    ]);
    expect(macosAgentCliEnvironment(environment, '/stable/node/bin/node')['PATH']).toContain('/bin:/stable/node/bin:');
    expect(environment['PATH']).toBe('/usr/bin:.:/bin:/usr/bin');
  });
  it.each(['openclaw.ps1', 'agent.exe'])('resolves an exact Windows CLI %s literally without executing it', (file) => {
    const invocation = windowsCliResolutionInvocation(`C:\\Users\\[test] $name\\${file}`, {});
    const script = Buffer.from(invocation.args.at(-1)!, 'base64').toString('utf16le');
    expect(script).toContain('Test-Path -LiteralPath $commandPath');
    expect(script).not.toContain('Get-Command');
    expect(script).not.toContain('& $commandPath');
    expect(script).toContain('ConvertTo-Json -Compress -InputObject $commandPath');
  });
});
