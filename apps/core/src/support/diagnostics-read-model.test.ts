import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoreVersionUnavailable,
  readInstalledCoreVersion,
} from './diagnostics-read-model.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function packageFile(contents: string): URL {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-version-'));
  tempDirs.push(dir);
  const path = join(dir, 'package.json');
  writeFileSync(path, contents);
  return pathToFileURL(path);
}

describe('installed core version diagnostics', () => {
  it('reports the exact installed package version', () => {
    expect(readInstalledCoreVersion(packageFile('{"version":"1.2.3"}'))).toBe('1.2.3');
  });

  it('does not disguise a damaged package as version 0.0.0', () => {
    expect(() => readInstalledCoreVersion(packageFile('{"version":'))).toThrow(
      CoreVersionUnavailable,
    );
    expect(() => readInstalledCoreVersion(packageFile('{}'))).toThrow(
      CoreVersionUnavailable,
    );
  });
});
