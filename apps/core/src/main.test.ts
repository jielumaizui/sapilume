import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertInstallLifecyclePlatformSupported,
  createCoreShutdownHandler,
  formatInstallLifecycleTargets,
  isInvokedAsScript,
  parseCliArguments,
  toStartCoreOptions,
} from './main.js';
import { resolveInstallLayout } from './composition/install-layout.js';

describe('cli arguments', () => {
  it('rejects --data-dir without a value', () => {
    expect(() => parseCliArguments(['serve', '--data-dir'])).toThrow(/--data-dir requires/);
    expect(() => parseCliArguments(['serve', '--data-dir', '--no-open'])).toThrow(
      /--data-dir requires/,
    );
    expect(() => parseCliArguments(['serve', '--data-dir', '-x'])).toThrow(
      /--data-dir requires/,
    );
  });

  it('parses the doctor command', () => {
    expect(parseCliArguments(['doctor'])).toEqual({
      command: 'doctor',
      flags: { noOpen: false },
    });
    expect(parseCliArguments(['doctor', '--data-dir', '/tmp/x']).flags.dataDir).toBe('/tmp/x');
  });

  it('rejects unknown commands, flags and command-specific flags', () => {
    expect(() => parseCliArguments(['unknown'])).toThrow(/unknown command/);
    expect(() => parseCliArguments(['serve', '--unknown'])).toThrow(/unknown argument/);
    expect(() => parseCliArguments(['open', '--port', '23117'])).toThrow(
      /only valid with serve/,
    );
  });

  it('leaves auto-open unspecified unless --no-open is explicit', () => {
    const defaults = toStartCoreOptions(parseCliArguments(['serve']).flags);
    expect(defaults).not.toHaveProperty('autoOpen');

    const disabled = toStartCoreOptions(parseCliArguments(['serve', '--no-open']).flags);
    expect(disabled.autoOpen).toBe(false);
  });

  it('parses the restore command and requires --backup', () => {
    expect(() => parseCliArguments(['restore'])).toThrow(/requires --backup/);
    expect(parseCliArguments(['restore', '--backup', '/tmp/a.sapbk'])).toEqual({
      command: 'restore',
      flags: { noOpen: false, backupPath: '/tmp/a.sapbk' },
    });
    expect(() =>
      parseCliArguments(['restore', '--backup', '/tmp/a.sapbk', '--confirm-reintroduce-old-data']),
    ).toThrow(/unknown argument/);
    expect(() => parseCliArguments(['serve', '--backup', '/tmp/a.sapbk'])).toThrow(
      /only valid with restore/,
    );
    expect(() =>
      parseCliArguments(['restore', '--backup', '/tmp/a.sapbk', '--port', '23117']),
    ).toThrow(/only valid with serve/);
  });

  it('requires a two-step digest-bound test-data reset command', () => {
    expect(parseCliArguments([
      'dev', 'reset-test-data', '--data-dir', '/tmp/sapilume-test', '--plan',
    ])).toEqual({
      command: 'reset-test-data',
      flags: { noOpen: false, dataDir: '/tmp/sapilume-test', resetMode: 'plan' },
    });
    expect(parseCliArguments([
      'dev', 'reset-test-data', '--data-dir', '/tmp/sapilume-test', '--execute',
      '--plan-digest', 'a'.repeat(64),
    ]).flags).toMatchObject({ resetMode: 'execute', planDigest: 'a'.repeat(64) });
    expect(() => parseCliArguments([
      'dev', 'reset-test-data', '--data-dir', '/tmp/sapilume-test', '--execute',
    ])).toThrow(/requires --plan-digest/);
  });

  it('parses the install lifecycle commands', () => {
    for (const command of ['install', 'repair', 'uninstall'] as const) {
      expect(parseCliArguments([command]).command).toBe(command);
      expect(parseCliArguments([command, '--data-dir', '/tmp/x']).flags.dataDir).toBe('/tmp/x');
    }
    expect(() => parseCliArguments(['install', '--no-open'])).toThrow(/only valid with serve/);
    expect(() => parseCliArguments(['uninstall', '--backup', '/tmp/a.sapbk'])).toThrow(
      /only valid with restore/,
    );
  });
});

describe('install lifecycle target report', () => {
  it('rejects unsupported platforms before any installer can mutate an Agent configuration', () => {
    expect(() => assertInstallLifecyclePlatformSupported('darwin')).not.toThrow();
    for (const platform of ['win32', 'linux'] as const) {
      expect(() => assertInstallLifecyclePlatformSupported(platform)).toThrow(
        'SAPILUME_INSTALL_LIFECYCLE_UNSUPPORTED_PLATFORM',
      );
    }
  });

  it('names every external mutation and preservation boundary before F0-12 actions', () => {
    const layout = resolveInstallLayout(
      { HOME: '/tmp/sapilume-report-home', CODEX_HOME: '/tmp/sapilume-report-codex' },
      '/tmp/sapilume-report-data',
    );
    const report = formatInstallLifecycleTargets('uninstall', layout);

    expect(report).toContain('reported before mutation');
    expect(report).toContain('/tmp/sapilume-report-data (preserved by uninstall)');
    expect(report).toContain('/tmp/sapilume-report-codex');
    expect(report).toContain('sapilume-local -> /tmp/sapilume-report-data/codex-marketplace');
    expect(report).toContain('sapilume@sapilume-local');
    expect(report).toContain('com.sapilume.core ->');
    expect(report).toContain('Keychain delete: com.sapilume.control-center.bootstrap');
    expect(report).toContain('Keychain delete: com.sapilume.connector.bootstrap');
    expect(report).toContain('Keychain delete: com.sapilume.agent-binding');
    expect(report).toContain('Keychain preserved: com.sapilume.backup / local-backup-key');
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
    mkdirSync(binDir);
    symlinkSync(main, join(binDir, 'sapilume'), 'file');
    expect(isInvokedAsScript(pathToFileURL(main).href, join(binDir, 'sapilume'))).toBe(true);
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
    const shutdown = createCoreShutdownHandler(
      { close },
      { exit: (code) => exits.push(code), reportError: vi.fn() },
    );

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
    expect(reports).toEqual([
      'Sapilume core shutdown failed: database close failed',
    ]);
    expect(exits).toEqual([1]);
  });
});
