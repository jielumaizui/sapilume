import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isInvokedAsScript, parseCliArguments, toStartCoreOptions } from './main.js';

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
      flags: { noOpen: false, confirmReintroduceOldData: false },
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
      flags: { noOpen: false, confirmReintroduceOldData: false, backupPath: '/tmp/a.sapbk' },
    });
    expect(
      parseCliArguments(['restore', '--backup', '/tmp/a.sapbk', '--confirm-reintroduce-old-data'])
        .flags.confirmReintroduceOldData,
    ).toBe(true);
    expect(() => parseCliArguments(['serve', '--backup', '/tmp/a.sapbk'])).toThrow(
      /only valid with restore/,
    );
    expect(() =>
      parseCliArguments(['restore', '--backup', '/tmp/a.sapbk', '--port', '23117']),
    ).toThrow(/only valid with serve/);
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
