import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseIntegrityChildUnreapedError } from './adapters/sqlite/database-integrity.js';
import { resolveInstallLayout } from './composition/install-layout.js';
import * as offlineRestore from './composition/offline-restore.js';
import {
  createCoreShutdownHandler,
  executeInstallCommand,
  executeRestoreCommand,
  formatInstallLifecycleTargets,
  handleCliFailure,
  isInvokedAsScript,
  parseCliArguments,
  requireInstallLifecyclePlatform,
  toStartCoreOptions,
} from './main.js';
import { createDefaultPlatformAdapter, PlatformCapabilityUnavailable } from './platform/default-platform.js';
import { MacosPlatformAdapter } from './platform/macos-platform.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from './platform/platform-adapter.js';
import { WindowsPlatformAdapter } from './platform/windows-platform.js';

describe('cli arguments', () => {
  it('rejects --data-dir without a value', () => {
    expect(() => parseCliArguments(['dev', 'serve', '--data-dir'])).toThrow(/--data-dir requires/);
    expect(() => parseCliArguments(['dev', 'serve', '--data-dir', '--no-open'])).toThrow(/--data-dir requires/);
    expect(() => parseCliArguments(['dev', 'serve', '--data-dir', '-x'])).toThrow(/--data-dir requires/);
  });

  it('parses the doctor command', () => {
    expect(parseCliArguments(['doctor'])).toEqual({
      command: 'doctor',
      flags: { noOpen: false },
    });
    expect(parseCliArguments(['doctor', '--data-dir', '/tmp/x']).flags.dataDir).toBe('/tmp/x');
    expect(parseCliArguments(['doctor', '--json', '--deep']).flags).toMatchObject({
      diagnosticsJson: true,
      diagnosticsDeep: true,
    });
  });

  it('rejects unknown commands, flags and command-specific flags', () => {
    expect(() => parseCliArguments(['unknown'])).toThrow(/unknown command/);
    expect(() => parseCliArguments(['serve'])).toThrow(/unknown command/);
    expect(() => parseCliArguments(['dev', 'serve', '--unknown'])).toThrow(/unknown argument/);
    expect(() => parseCliArguments(['open', '--port', '23117'])).toThrow(/only valid with serve/);
  });

  it('opens the installed lifecycle by default and keeps foreground serve explicitly development-only', () => {
    expect(parseCliArguments([]).command).toBe('open');
    expect(parseCliArguments(['dev', 'serve']).command).toBe('serve');
  });

  it('leaves auto-open unspecified unless --no-open is explicit', () => {
    const defaults = toStartCoreOptions(parseCliArguments(['dev', 'serve']).flags);
    expect(defaults).not.toHaveProperty('autoOpen');

    const disabled = toStartCoreOptions(parseCliArguments(['dev', 'serve', '--no-open']).flags);
    expect(disabled.autoOpen).toBe(false);
  });

  it('parses the restore command and requires --backup', () => {
    expect(() => parseCliArguments(['restore'])).toThrow(/requires --backup/);
    expect(parseCliArguments(['restore', '--backup', '/tmp/a.sapbk'])).toEqual({
      command: 'restore',
      flags: { noOpen: false, backupPath: '/tmp/a.sapbk' },
    });
    expect(() => parseCliArguments(['restore', '--backup', '/tmp/a.sapbk', '--confirm-reintroduce-old-data'])).toThrow(/unknown argument/);
    expect(() => parseCliArguments(['dev', 'serve', '--backup', '/tmp/a.sapbk'])).toThrow(/only valid with restore/);
    expect(() => parseCliArguments(['restore', '--backup', '/tmp/a.sapbk', '--port', '23117'])).toThrow(/only valid with serve/);
  });

  it('requires a two-step digest-bound production reset without a target override', () => {
    expect(parseCliArguments(['reset', '--plan'])).toEqual({
      command: 'reset',
      flags: { noOpen: false, resetMode: 'plan' },
    });
    expect(parseCliArguments(['reset', '--execute', '--plan-digest', `sha256:${'a'.repeat(64)}`]).flags).toMatchObject({
      resetMode: 'execute',
      planDigest: `sha256:${'a'.repeat(64)}`,
    });
    expect(() => parseCliArguments(['reset', '--execute'])).toThrow(/requires --plan-digest/);
    expect(() => parseCliArguments(['reset', '--execute', '--plan-digest', 'a'.repeat(64)])).toThrow(/canonical sha256/u);
    expect(() => parseCliArguments(['reset', '--plan', '--data-dir', '/tmp/sapilume-test'])).toThrow(/does not accept --data-dir/);
  });

  it('parses the install lifecycle commands', () => {
    for (const command of ['install', 'repair', 'uninstall'] as const) {
      expect(parseCliArguments([command]).command).toBe(command);
      expect(parseCliArguments([command, '--data-dir', '/tmp/x']).flags.dataDir).toBe('/tmp/x');
    }
    expect(() => parseCliArguments(['install', '--no-open'])).toThrow(/only valid with serve/);
    expect(() => parseCliArguments(['uninstall', '--backup', '/tmp/a.sapbk'])).toThrow(/only valid with restore/);
    expect(parseCliArguments(['uninstall', '--delete-data', '--plan', '--data-dir', '/tmp/sapilume-test']).flags).toMatchObject({
      deleteData: true,
      deleteMode: 'plan',
    });
    expect(parseCliArguments(['uninstall', '--delete-data', '--execute', '--plan-digest', 'a'.repeat(64)]).flags).toMatchObject({
      deleteData: true,
      deleteMode: 'execute',
      planDigest: 'a'.repeat(64),
    });
    expect(() => parseCliArguments(['uninstall', '--delete-data'])).toThrow(/requires exactly one/);
    expect(() => parseCliArguments(['uninstall', '--execute', '--plan-digest', 'a'.repeat(64)])).toThrow(/require uninstall --delete-data/);
    expect(() => parseCliArguments(['uninstall', '--delete-data', '--execute'])).toThrow(/requires --plan-digest/);
  });
});

describe('install lifecycle target report', () => {
  it('selects the single native lifecycle owner and rejects every other host before mutation', async () => {
    const macos = new MacosPlatformAdapter(new InMemorySecureCredentialStore());
    expect(requireInstallLifecyclePlatform(macos)).toBe(macos);

    const windows = createDefaultPlatformAdapter('win32');
    expect(windows).toBeInstanceOf(WindowsPlatformAdapter);
    expect(requireInstallLifecyclePlatform(windows)).toBe(windows);

    for (const runtime of ['linux'] as const) {
      const platform = createDefaultPlatformAdapter(runtime);
      expect(() => requireInstallLifecyclePlatform(platform)).toThrow('SAPILUME_INSTALL_LIFECYCLE_UNSUPPORTED_PLATFORM');
      await expect(platform.credentials.read('service', 'account')).rejects.toBeInstanceOf(PlatformCapabilityUnavailable);
    }

    expect(() => executeInstallCommand({ noOpen: false }, new FakePlatformAdapter('/tmp/sapilume-test-platform'))).toThrow(
      'SAPILUME_INSTALL_LIFECYCLE_UNSUPPORTED_PLATFORM',
    );
  });

  it('names every lifecycle root and Agent profile boundary before mutation', () => {
    const layout = resolveInstallLayout({ HOME: '/tmp/sapilume-report-home', CODEX_HOME: '/tmp/sapilume-report-codex' }, '/tmp/sapilume-report-data');
    const report = formatInstallLifecycleTargets('uninstall', layout, new MacosPlatformAdapter());

    expect(report).toContain('reported before mutation');
    expect(report).toContain(`Installation root: ${layout.installationRoot}`);
    expect(report).toContain(layout.lifecycleStorePath);
    expect(report).toContain(layout.controlRoot);
    expect(report).toContain(layout.generationsRoot);
    expect(report).toContain(layout.managedOutputRoot);
    expect(report).toContain(layout.codexHome);
    expect(report).toContain(layout.claudeCodeHome);
    expect(report).toContain(layout.openCodeConfigDir);
    expect(report).toContain(layout.hermesHome);
    expect(report).toContain(layout.clineHome);
    expect(report).toContain(layout.openClawStateDir);
    expect(report).toContain(join(layout.homeDir, '.workbuddy'));
    expect(report).toContain('com.sapilume.core ->');
    expect(report).toContain('Keychain: exactly the lifecycle store credentialRefs');
  });

  it('reports Windows Task Scheduler and Credential Manager before lifecycle mutation', () => {
    const platform = new WindowsPlatformAdapter('win32');
    const layout = platform.resolveInstallLayout({
      USERPROFILE: 'C:\\Users\\Ada',
      LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
    });
    const report = formatInstallLifecycleTargets('install', layout, platform);

    expect(report).toContain('Native Core service: Sapilume.Core -> \\Sapilume.Core');
    expect(report).toContain('Task Scheduler diagnostics: \\Sapilume.Core');
    expect(report).toContain('does not redirect stdout/stderr to files');
    expect(report).not.toContain('Core service logs:');
    expect(report).toContain('Credential Manager: exactly the lifecycle store credentialRefs');
    expect(report).toContain(`WorkBuddy profile: ${win32.join(layout.homeDir, '.workbuddy')}`);
    expect(report).not.toContain('Keychain');
  });
});

describe('cli entry detection', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-cli-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('matches a direct invocation path', () => {
    const main = join(dir, 'main.js');
    writeFileSync(main, '// stub');
    expect(isInvokedAsScript(pathToFileURL(main).href, main)).toBe(true);
  });

  it('does not match a different module', () => {
    const main = join(dir, 'main.js');
    const other = join(dir, 'other.js');
    writeFileSync(main, '// stub');
    writeFileSync(other, '// stub');
    expect(isInvokedAsScript(pathToFileURL(main).href, other)).toBe(false);
    expect(isInvokedAsScript(pathToFileURL(main).href, undefined)).toBe(false);
    expect(isInvokedAsScript(pathToFileURL(main).href, join(dir, 'missing.js'))).toBe(false);
  });
});

describe('CLI native operation retirement', () => {
  it('reports failure without exiting while the native owner still has work, and retires its signal handlers when the owner settles', async () => {
    let retire!: () => void;
    const settlement = new Promise<void>((resolve) => {
      retire = resolve;
    });
    const failure = new Error('synthetic reset failure', {
      cause: Object.assign(new Error('synthetic native operation is still running'), { processSettlement: settlement }),
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    const sigint = process.listenerCount('SIGINT');
    const sigterm = process.listenerCount('SIGTERM');
    try {
      handleCliFailure(failure);
      expect(exit).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith('synthetic reset failure');
      expect(process.listenerCount('SIGINT')).toBe(sigint + 1);
      expect(process.listenerCount('SIGTERM')).toBe(sigterm + 1);
      process.emit('SIGINT');
      process.emit('SIGTERM');
      expect(exit).not.toHaveBeenCalled();
    } finally {
      retire();
      await settlement;
      await vi.waitFor(() => {
        expect(process.listenerCount('SIGINT')).toBe(sigint);
        expect(process.listenerCount('SIGTERM')).toBe(sigterm);
      });
      process.exitCode = previousExitCode;
      stderr.mockRestore();
      exit.mockRestore();
    }
  });

  it('keeps the built CLI process alive for retirement even with no other referenced handles', async () => {
    const moduleUrl = new URL('../dist/main.js', import.meta.url).href;
    const script = `
      import { handleCliFailure } from ${JSON.stringify(moduleUrl)};
      const settlement = new Promise((resolve) => setTimeout(() => {
        console.log('synthetic owner retired');
        resolve();
      }, 80).unref());
      handleCliFailure(Object.assign(new Error('synthetic CLI failure'), { processSettlement: settlement }));
    `;
    await expect(promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], { timeout: 4_000 })).rejects.toMatchObject({
      code: 1,
      stdout: 'synthetic owner retired\n',
      stderr: expect.stringContaining('Waiting for the native operation to settle.'),
    });
  });
});

describe('serve shutdown', () => {
  it('routes offline CLI signals to cancellation before failure and retains handlers until an unconfirmed reader closes', async () => {
    let settle!: () => void;
    const reader = new DatabaseIntegrityChildUnreapedError(
      'owned.db',
      7337,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    const signals: AbortSignal[] = [];
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const restore = vi.spyOn(offlineRestore, 'restoreOfflineBackup').mockImplementation(
      (input) =>
        new Promise((_resolve, reject) => {
          signals.push(input.signal!);
          input.signal!.addEventListener('abort', () => reject(reader), { once: true });
        }),
    );
    try {
      const completion = executeRestoreCommand(
        { noOpen: true, backupPath: '/isolated/owned.sapbk', dataDir: '/isolated/test-owner' },
        new MacosPlatformAdapter(new InMemorySecureCredentialStore()),
      );
      const failure = expect(completion).rejects.toBe(reader);
      process.emit('SIGINT');
      await failure;
      expect(signals[0]?.aborted).toBe(true);
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1);
      process.emit('SIGTERM');
      expect(restore).toHaveBeenCalledOnce();
      settle();
      await reader.settlement;
      await vi.waitFor(() => expect(process.listenerCount('SIGINT')).toBe(sigintBefore));
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    } finally {
      settle();
      await reader.settlement;
      restore.mockRestore();
    }
  });
  it('reports an unconfirmed reader promptly, coalesces signals and exits only after exact retirement', async () => {
    let settle!: () => void;
    const reader = new DatabaseIntegrityChildUnreapedError(
      'owned.db',
      7333,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    const close = vi
      .fn()
      .mockRejectedValueOnce(new AggregateError([reader], 'retirement pending'))
      .mockResolvedValue(undefined);
    const exit = vi.fn();
    const reportError = vi.fn();
    const shutdown = createCoreShutdownHandler({ close }, { exit, reportError });
    shutdown();
    shutdown();
    await Promise.resolve();
    expect(reportError).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    shutdown();
    expect(close).toHaveBeenCalledOnce();
    settle();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(close).toHaveBeenCalledTimes(2);
  });
  it('coalesces repeated signals into one close and exits zero after cleanup', async () => {
    let finishClose: (() => void) | null = null;
    const close = vi.fn(
      () =>
        new Promise<void>((resolveClose) => {
          finishClose = resolveClose;
        }),
    );
    const exits: number[] = [];
    const shutdown = createCoreShutdownHandler({ close }, { exit: (code) => exits.push(code), reportError: vi.fn() });

    shutdown();
    shutdown();
    expect(close).toHaveBeenCalledTimes(1);
    (finishClose as (() => void) | null)?.();
    await Promise.resolve();
    expect(exits).toEqual([0]);
  });

  it('reports cleanup failure and exits non-zero without an unhandled rejection', async () => {
    const reports: string[] = [];
    const exits: number[] = [];
    const shutdown = createCoreShutdownHandler(
      { close: () => Promise.reject(new Error('database close failed')) },
      { exit: (code) => exits.push(code), reportError: (message) => reports.push(message) },
    );

    shutdown();
    await Promise.resolve();
    await Promise.resolve();
    expect(reports).toEqual(['Sapilume core shutdown failed: database close failed']);
    expect(exits).toEqual([1]);
  });
});
