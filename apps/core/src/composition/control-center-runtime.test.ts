import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ControlCenterRuntimeFiles,
  ControlCenterRuntimeInvalid,
} from './control-center-runtime.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe('ControlCenterRuntimeFiles', () => {
  it('distinguishes a missing runtime from a damaged descriptor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-runtime-files-'));
    tempDirs.push(dir);
    const files = new ControlCenterRuntimeFiles(dir);
    expect(files.read()).toBeNull();

    writeFileSync(join(dir, 'control-center.runtime.json'), '{"broken":');
    expect(() => files.read()).toThrow(ControlCenterRuntimeInvalid);
  });

  it('cleans unique temporary files when atomic publication fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-runtime-files-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'installation.identity.json'));
    const files = new ControlCenterRuntimeFiles(dir);

    expect(() => files.ensureInstallationIdentity('installation-test')).toThrow();
    expect(
      readdirSync(dir).filter((name) =>
        name.startsWith('installation.identity.json.') && name.endsWith('.tmp'),
      ),
    ).toEqual([]);
  });
});
