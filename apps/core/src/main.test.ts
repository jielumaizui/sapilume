import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isInvokedAsScript } from './main.js';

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
