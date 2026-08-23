import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

const script = resolve(import.meta.dirname, 'print-node-toolchain-download-contract.mjs');

test('emits the exact official x64 Windows artifact contract', () => {
  const result = spawnSync(process.execPath, [script, '--platform', 'win32', '--arch', 'x64'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const contract = JSON.parse(result.stdout);
  assert.equal(contract.schema, 'NODE_TOOLCHAIN_DOWNLOAD_CONTRACT_V3');
  assert.equal(contract.arch, 'x64');
  assert.match(contract.node.url, /^https:\/\/nodejs\.org\/dist\/v24\.19\.0\//u);
  assert.equal(contract.pnpm.url, 'https://registry.npmjs.org/pnpm/-/pnpm-10.30.3.tgz');
  assert.deepEqual(contract.nodeHeaders, {
    name: 'node-v24.19.0-headers.tar.gz',
    url: 'https://nodejs.org/dist/v24.19.0/node-v24.19.0-headers.tar.gz',
    bytes: 9967494,
    sha256: '54f14a297d47ea0794fe272363703d9dc419c96ac68f20d890f98b63754a3e4c',
  });
  assert.match(contract.node.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(contract.nodeImportLibrary.url, 'https://nodejs.org/dist/v24.19.0/win-x64/node.lib');
  assert.match(contract.nodeImportLibrary.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(contract.pnpm.sha256, 'ff0a72140f6a6d66c0b284f6c9560aff605518e28c29aeac25fb262b74331588');
});

test('rejects an unapproved workflow target', () => {
  const result = spawnSync(process.execPath, [script, '--platform', 'darwin', '--arch', 'arm64'], {
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /accepts only the supported win32 x64 target/u);
});

test('rejects Windows ARM64 instead of publishing an unsupported contract', () => {
  const result = spawnSync(process.execPath, [script, '--platform', 'win32', '--arch', 'arm64'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /accepts only the supported win32 x64 target/u);
});
