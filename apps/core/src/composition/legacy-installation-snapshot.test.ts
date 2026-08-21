import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyLegacyInstallationRoot } from './legacy-installation-snapshot.js';

const roots: string[] = [];
const temporaryRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-snapshot-'));
  roots.push(root);
  return root;
};
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('legacy installation snapshot', () => {
  it('freezes only the exact legacy top-level vocabulary without creating E roots', () => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    writeFileSync(join(root, 'installation.identity.json'), '{}', { mode: 0o600 });
    mkdirSync(join(root, 'backups'), { mode: 0o700 });
    mkdirSync(join(root, '.sapilume-core.lock'), { mode: 0o700 });

    const snapshot = classifyLegacyInstallationRoot(root)!;

    expect(snapshot.database).toMatchObject({
      name: 'sapilume.db',
      bytes: 15,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(snapshot.entries.map(({ name }) => name)).toEqual(['.sapilume-core.lock', 'backups', 'installation.identity.json', 'sapilume.db']);
  });

  it.each(['control', 'office-parse-staging', 'unknown-user-file'])('rejects %s before a lifecycle root can be created', (name) => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'sapilume.db'), 'legacy-database', { mode: 0o600 });
    mkdirSync(join(root, name), { mode: 0o700 });
    expect(() => classifyLegacyInstallationRoot(root)).toThrow(name === 'control' ? 'already exists' : name);
  });

  it('rejects a linked canonical database instead of following it', () => {
    const root = temporaryRoot();
    const outside = join(temporaryRoot(), 'outside.db');
    writeFileSync(outside, 'foreign', { mode: 0o600 });
    symlinkSync(outside, join(root, 'sapilume.db'));
    expect(() => classifyLegacyInstallationRoot(root)).toThrow('unsupported type');
  });
});
