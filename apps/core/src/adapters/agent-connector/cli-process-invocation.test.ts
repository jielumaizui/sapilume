import { win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cliProcessInvocation, windowsCliNotFound } from './cli-process-invocation.js';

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
      environment: { PATH: 'C:\\npm', VITEST: 'true', VITEST_WORKER_ID: '3', KEEP_ME: '1' },
      platform: 'win32',
      systemRoot: 'C:\\Windows',
    });
    expect(invocation.env['VITEST']).toBeUndefined();
    expect(invocation.env['VITEST_WORKER_ID']).toBeUndefined();
    expect(invocation.env['KEEP_ME']).toBe('1');
    expect(invocation.env['PATH']).toBe('C:\\npm');
  });

  it('keeps POSIX execution direct and recognizes only the typed Windows absence marker', () => {
    const environment = { PATH: '/usr/bin' };
    expect(cliProcessInvocation({ executable: 'hermes', args: ['--version'], environment, platform: 'darwin' })).toEqual({
      executable: 'hermes',
      args: ['--version'],
      env: environment,
    });
    expect(windowsCliNotFound({ code: 127 }, 'SAPILUME_AGENT_CLI_NOT_FOUND\n')).toBe(true);
    expect(windowsCliNotFound({ code: 127 }, 'different failure')).toBe(false);
  });
});
