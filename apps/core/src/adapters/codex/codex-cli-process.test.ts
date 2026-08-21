import { describe, expect, it } from 'vitest';
import { codexProcessInvocation } from './codex-cli-process.js';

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
    expect(windows.env['SAPILUME_CODEX_ARGS_JSON']).toBe('["plugin","marketplace","add","C:\\\\path with & metacharacters"]');
  });

  it('allows an exact executable only for isolated tests and pinned callers', () => {
    expect(
      codexProcessInvocation({
        args: ['fake.mjs'],
        codexHome: '/tmp/test',
        executable: '/usr/bin/node',
        platform: 'win32',
      }),
    ).toMatchObject({ executable: '/usr/bin/node', args: ['fake.mjs'] });
  });
});
