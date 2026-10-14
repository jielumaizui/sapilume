import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clineMacosNativeHost } from './cline-macos-native-host.js';

const roots: string[] = [];
function fixture(): { root: string; bin: string; environment: NodeJS.ProcessEnv } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sapilume-cline-host-')));
  roots.push(root);
  const bin = join(root, 'node_modules', 'cline', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, '..', 'package.json'), JSON.stringify({ name: 'cline', bin: { cline: './bin/cline' } }));
  writeFileSync(join(bin, 'cline'), '#!/usr/bin/env node\n', { mode: 0o700 });
  return { root, bin, environment: { PATH: bin } };
}

function binary(path: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, Buffer.from('cffaedfe00000000', 'hex'), { mode: 0o700 });
  return path;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Cline native macOS plugin host identity', () => {
  it('selects the compiled cache rather than its Node wrapper', () => {
    const { bin, environment } = fixture();
    const cached = binary(join(bin, '.cline'));
    expect(clineMacosNativeHost(environment)).toBe(cached);
  });

  it('uses the explicit native override before the cache and rejects an invalid override without substituting another host', () => {
    const { root, bin, environment } = fixture();
    binary(join(bin, '.cline'));
    const override = binary(join(root, 'custom-cline'));
    expect(clineMacosNativeHost({ ...environment, CLINE_BIN_PATH: override })).toBe(override);
    expect(clineMacosNativeHost({ ...environment, CLINE_BIN_PATH: join(root, 'absent') })).toBeNull();
    expect(clineMacosNativeHost({ ...environment, CLINE_BIN_PATH: join(bin, 'cline') })).toBeNull();
  });

  it('resolves the official platform package when postinstall has not made the cache', () => {
    const { root, environment } = fixture();
    const host = binary(join(root, 'node_modules', '@cline', `cli-darwin-${process.arch}`, 'bin', 'cline'));
    expect(clineMacosNativeHost(environment)).toBe(host);
  });

  it('admits a directly installed native executable', () => {
    const { bin, environment } = fixture();
    const host = binary(join(bin, 'cline'));
    expect(clineMacosNativeHost(environment)).toBe(host);
  });

  it('rejects missing hosts, unrelated wrappers, directories and non-native caches', () => {
    const { bin, environment } = fixture();
    expect(clineMacosNativeHost({ PATH: '' })).toBeNull();
    expect(clineMacosNativeHost(environment)).toBeNull();
    mkdirSync(join(bin, '.cline'));
    expect(clineMacosNativeHost(environment)).toBeNull();
    rmSync(join(bin, '.cline'), { recursive: true });
    writeFileSync(join(bin, '.cline'), '#!/bin/sh\n', { mode: 0o700 });
    expect(clineMacosNativeHost(environment)).toBeNull();
    binary(join(bin, '.cline'));
    writeFileSync(join(bin, '..', 'package.json'), JSON.stringify({ name: 'other', bin: { cline: './bin/cline' } }));
    expect(clineMacosNativeHost(environment)).toBeNull();
  });
});
