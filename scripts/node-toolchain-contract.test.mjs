import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NODE_HEADERS_ARTIFACT,
  NODE_VERSION,
  PNPM_ARTIFACT,
  PNPM_VERSION,
  nodeArtifactFor,
  nodeImportLibraryArtifactFor,
  pnpmToolFileModeClass,
  runtimeNodeRelativePath,
  toolchainInventoryBytes,
  toolchainDirectoryName,
} from './node-toolchain-contract.mjs';

test('freezes the sole C pre-wire runtime and its darwin-arm64 source artifact', () => {
  assert.equal(NODE_VERSION, '24.19.0');
  assert.equal(PNPM_VERSION, '10.30.3');
  assert.deepEqual(nodeArtifactFor('darwin', 'arm64'), {
    name: 'node-v24.19.0-darwin-arm64.tar.xz',
    sha256: '3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94',
    url: 'https://nodejs.org/dist/v24.19.0/node-v24.19.0-darwin-arm64.tar.xz',
  });
  assert.equal(toolchainDirectoryName('darwin', 'arm64'), 'node-v24.19.0-pnpm-10.30.3-darwin-arm64');
  assert.deepEqual(NODE_HEADERS_ARTIFACT, {
    name: 'node-v24.19.0-headers.tar.gz',
    url: 'https://nodejs.org/dist/v24.19.0/node-v24.19.0-headers.tar.gz',
    bytes: 9967494,
    sha256: '54f14a297d47ea0794fe272363703d9dc419c96ac68f20d890f98b63754a3e4c',
  });
});

test('rejects an unplanned platform or architecture instead of falling back to PATH', () => {
  assert.throws(() => nodeArtifactFor('darwin', 'x86'), /unsupported Node toolchain target/u);
  assert.throws(() => nodeArtifactFor('linux', 'arm64'), /unsupported Node toolchain target/u);
});

test('maps the only supported platform runtime layouts without a shared fallback', () => {
  assert.equal(runtimeNodeRelativePath('darwin'), 'runtime/bin/node');
  assert.equal(runtimeNodeRelativePath('win32'), 'runtime/node.exe');
  assert.equal(nodeArtifactFor('win32', 'x64').url, 'https://nodejs.org/dist/v24.19.0/node-v24.19.0-win-x64.zip');
  assert.throws(() => nodeArtifactFor('win32', 'arm64'), /unsupported Node toolchain target/u);
  assert.equal(PNPM_ARTIFACT.url, 'https://registry.npmjs.org/pnpm/-/pnpm-10.30.3.tgz');
  assert.deepEqual(nodeImportLibraryArtifactFor('win32', 'x64'), {
    name: 'node-v24.19.0-win-x64-node.lib',
    url: 'https://nodejs.org/dist/v24.19.0/win-x64/node.lib',
    bytes: 2988248,
    sha256: '63ec831bbf164d1b23197d6fac1944dfb146534e332889ca0755d250e8dedff9',
  });
  assert.throws(() => nodeImportLibraryArtifactFor('darwin', 'arm64'), /unsupported Node import library target/u);
  assert.throws(() => nodeImportLibraryArtifactFor('win32', 'arm64'), /unsupported Node import library target/u);
  assert.throws(() => runtimeNodeRelativePath('linux'), /unsupported Node toolchain platform/u);
});

test('preserves the approved pnpm executable modes on POSIX only', () => {
  for (const path of [
    'bin/pnpm.cjs',
    'bin/pnpx.cjs',
    'dist/node-gyp-bin/node-gyp',
    'dist/node-gyp-bin/node-gyp.cmd',
    'dist/node_modules/node-gyp/bin/node-gyp.js',
  ]) {
    assert.equal(pnpmToolFileModeClass(path, 'darwin'), 'EXECUTABLE_0755');
    assert.equal(pnpmToolFileModeClass(path, 'win32'), 'REGULAR_0644');
  }
  assert.equal(pnpmToolFileModeClass('dist/pnpm.cjs', 'darwin'), 'REGULAR_0644');
});

test('writes the toolchain inventory in its one fixed SCJ1 field order', () => {
  const bytes = toolchainInventoryBytes({
    platform: 'darwin',
    arch: 'arm64',
    runtimeFiles: [{ path: 'runtime/bin/node', bytes: 1, modeClass: 'EXECUTABLE_0755', sha256: 'a'.repeat(64) }],
    pnpmFiles: [{ path: 'pnpm/bin/pnpm.cjs', bytes: 2, modeClass: 'REGULAR_0644', sha256: 'b'.repeat(64) }],
  });
  const expected = JSON.stringify({
    arch: 'arm64',
    nodeVersion: '24.19.0',
    platform: 'darwin',
    pnpmFiles: [{ bytes: 2, modeClass: 'REGULAR_0644', path: 'pnpm/bin/pnpm.cjs', sha256: 'b'.repeat(64) }],
    pnpmVersion: '10.30.3',
    runtimeFiles: [{ bytes: 1, modeClass: 'EXECUTABLE_0755', path: 'runtime/bin/node', sha256: 'a'.repeat(64) }],
    schema: 'NODE_TOOLCHAIN_INVENTORY_V1',
  });

  assert.equal(bytes.toString('utf8'), expected);
});
