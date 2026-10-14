import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { PosixCodexAppServerProcessLifecycle } from './codex-app-server-process-lifecycle.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';
import { PosixCodexProbe } from './platform/posix-codex-probe.js';
import { PosixProcessStartMarkerProbe } from './platform/posix-process-identity.js';
import { WindowsCodexAppServerProcessLifecycle } from './platform/windows-codex-app-server-process-lifecycle.js';
import { WindowsCodexProbe } from './platform/windows-codex-probe.js';
import { WindowsProcessStartMarkerProbe } from './platform/windows-process-identity.js';

describe('CodexPlatformPolicy', () => {
  it('owns the Windows minimum 0.146 and process, session-probe and hook syntax', () => {
    const policy = createCodexPlatformPolicy('win32');

    expect(policy.processLifecycle).toBeInstanceOf(WindowsCodexAppServerProcessLifecycle);
    expect(policy.minimumThreadCliVersion).toBe('0.146.0');
    expect(policy.createInstallationProbe(123)).toBeInstanceOf(WindowsCodexProbe);
    expect(policy.createProcessStartMarkerProbe(123)).toBeInstanceOf(WindowsProcessStartMarkerProbe);
    expect(policy.pluginHookCommand(['node', 'bridge', '--hook'])).toEqual({
      command: "'node' 'bridge' '--hook'",
      commandWindows: "& 'node' 'bridge' '--hook'",
    });
  });

  it('keeps the macOS minimum 0.147 and process, session-probe and hook syntax', () => {
    const policy = createCodexPlatformPolicy('darwin');

    expect(policy.processLifecycle).toBeInstanceOf(PosixCodexAppServerProcessLifecycle);
    expect(policy.minimumThreadCliVersion).toBe('0.147.0');
    expect(policy.createInstallationProbe(123)).toBeInstanceOf(PosixCodexProbe);
    expect(policy.createProcessStartMarkerProbe(123)).toBeInstanceOf(PosixProcessStartMarkerProbe);
    expect(policy.pluginHookCommand(['node', 'bridge', '--hook'])).toEqual({ command: "'node' 'bridge' '--hook'" });
  });

  it('rejects an unsupported POSIX installation host instead of silently assuming macOS', () => {
    expect(() => createCodexPlatformPolicy('freebsd').createInstallationProbe(123)).toThrow('CODEX_POSIX_PLATFORM_UNSUPPORTED: freebsd');
  });
  it('quotes each platform literal independently, including apostrophes and dollar signs', () => {
    const argv = [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', "a'b $HOME; & `echo unsafe`\nnext"];
    const windows = createCodexPlatformPolicy('win32').pluginHookCommand(argv);
    expect(windows.commandWindows).toContain("'a''b $HOME; & `echo unsafe`\nnext'");
    if (process.platform !== 'win32') expect(JSON.parse(execFileSync('/bin/sh', ['-c', windows.command], { encoding: 'utf8' }))).toEqual(argv.slice(3));
  });
});
