import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlCenterRuntimeFiles, ControlCenterRuntimeInvalid } from './control-center-runtime.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

const tempDirs: string[] = [];
const publicationFault = vi.hoisted(() => ({ target: null as string | null, reachedRename: false }));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    renameSync: ((source, target) => {
      if (target === publicationFault.target) {
        expect(JSON.parse(original.readFileSync(source, 'utf8'))).toMatchObject({ schemaVersion: 1, installationId: 'installation-test' });
        original.mkdirSync(target);
        publicationFault.reachedRename = true;
      }
      return original.renameSync(source, target);
    }) as typeof original.renameSync,
  };
});

afterEach(() => {
  publicationFault.target = null;
  publicationFault.reachedRename = false;
  productionResourceCleanupPolicy.run(
    'runtime files fixture cleanup failed',
    tempDirs.map(() => () => rmSync(tempDirs.pop()!, { recursive: true, force: true })),
  );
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
    publicationFault.target = join(dir, 'installation.identity.json');
    const files = new ControlCenterRuntimeFiles(dir);

    expect(() => files.ensureInstallationIdentity('installation-test')).toThrow();
    expect(publicationFault.reachedRename).toBe(true);
    expect(readdirSync(dir).filter((name) => name.startsWith('installation.identity.json.') && name.endsWith('.tmp'))).toEqual([]);
    rmSync(join(dir, 'installation.identity.json'), { recursive: true });
    publicationFault.target = null;
    files.ensureInstallationIdentity('installation-test');
    expect(files.readInstallationIdentity()).toBe('installation-test');
  });
});
