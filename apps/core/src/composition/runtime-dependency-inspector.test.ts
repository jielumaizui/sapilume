import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectMacosRuntimeDependencies, RuntimeDependencyInvalid } from './runtime-dependency-inspector.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

// The inspector is the darwin-only owner: it resolves Mach-O paths with host
// path semantics, so the POSIX dylib fixtures have no faithful win32 reading.
describe.skipIf(process.platform === 'win32')('macOS runtime dependency inspector', () => {
  it('accepts only frozen OS roots or inventoried in-root libraries after token resolution', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-runtime-deps-'));
    roots.push(root);
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'lib'));
    writeFileSync(join(root, 'bin', 'node'), 'node');
    writeFileSync(join(root, 'lib', 'libnode.dylib'), 'library');
    const runner = (flag: '-L' | '-l'): string =>
      flag === '-l'
        ? 'Load command 0\n      cmd LC_RPATH\n  cmdsize 32\n     path @loader_path/../lib (offset 12)\n'
        : [
            `${join(root, 'bin', 'node')}:`,
            '\t@rpath/libnode.dylib (compatibility version 1.0.0, current version 1.0.0)',
            '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1.0.0)',
            '',
          ].join('\n');
    expect(
      inspectMacosRuntimeDependencies({
        runtimeRoot: root,
        executablePath: join(root, 'bin', 'node'),
        inventoryPaths: new Set(['bin/node', 'lib/libnode.dylib']),
        runner,
      }),
    ).toHaveLength(2);
  });

  it('rejects root-external package-manager libraries', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-runtime-deps-'));
    roots.push(root);
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin', 'node'), 'node');
    const runner = (flag: '-L' | '-l'): string =>
      flag === '-l' ? '' : `${join(root, 'bin', 'node')}:\n\t/opt/homebrew/lib/libnode.dylib (compatibility version 1.0.0, current version 1.0.0)\n`;
    expect(() =>
      inspectMacosRuntimeDependencies({
        runtimeRoot: root,
        executablePath: join(root, 'bin', 'node'),
        inventoryPaths: new Set(['bin/node']),
        runner,
      }),
    ).toThrow(RuntimeDependencyInvalid);
  });
});
