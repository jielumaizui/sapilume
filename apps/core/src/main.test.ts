import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCoreShutdownHandler,
  executeInstallCommand,
  formatInstallLifecycleTargets,
  isInvokedAsScript,
  parseCliArguments,
  requireInstallLifecyclePlatform,
  toStartCoreOptions,
} from './main.js';
import { resolveInstallLayout } from './composition/install-layout.js';
import { createDefaultPlatformAdapter, PlatformCapabilityUnavailable } from './platform/default-platform.js';
import { MacosPlatformAdapter } from './platform/macos-platform.js';
import { WindowsPlatformAdapter } from './platform/windows-platform.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from './platform/platform-adapter.js';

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

  it('names every lifecycle root and six-Agent profile boundary before mutation', () => {
    const layout = resolveInstallLayout({ HOME: '/tmp/sapilume-report-home', CODEX_HOME: '/tmp/sapilume-report-codex' }, '/tmp/sapilume-report-data');
    const report = formatInstallLifecycleTargets('uninstall', layout, new MacosPlatformAdapter());

    expect(report).toContain('reported before mutation');
    expect(report).toContain('Installation root: /tmp/sapilume-report-data');
    expect(report).toContain('/tmp/sapilume-report-data/control/installation-lifecycle.json');
    expect(report).toContain('/tmp/sapilume-report-data/generations');
    expect(report).toContain('/tmp/sapilume-report-data/managed');
    expect(report).toContain('/tmp/sapilume-report-codex');
    expect(report).toContain('/tmp/sapilume-report-home/.claude');
    expect(report).toContain('/tmp/sapilume-report-home/.config/opencode');
    expect(report).toContain('/tmp/sapilume-report-home/.hermes');
    expect(report).toContain('/tmp/sapilume-report-home/.cline');
    expect(report).toContain('/tmp/sapilume-report-home/.openclaw');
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

  it('matches when invoked through a bin symlink', () => {
    const main = join(dir, 'main.js');
    writeFileSync(main, '// stub');
    const binDir = join(dir, '.bin');
    if (process.platform === 'win32') {
      symlinkSync(dir, binDir, 'junction');
      expect(isInvokedAsScript(pathToFileURL(main).href, join(binDir, 'main.js'))).toBe(true);
    } else {
      mkdirSync(binDir);
      symlinkSync(main, join(binDir, 'sapilume'), 'file');
      expect(isInvokedAsScript(pathToFileURL(main).href, join(binDir, 'sapilume'))).toBe(true);
    }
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

describe('serve shutdown', () => {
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
