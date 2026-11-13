import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const output = join(root, 'apps/core/dist/adapters/capability-runtime');
const native = join(output, 'capability_exit.node');

test('capability snapshot uses the canonical native build and retires the old standalone assets', () => {
  assert.deepEqual(readFileSync(native), readFileSync(join(root, 'apps/core/src/adapters/capability-runtime/native/build/Release/capability_exit.node')));
  assert.ok(readFileSync(join(output, 'quickjs-child-entry.blob')).byteLength > 0);
  for (const name of ['quickjs-child-entry.js', 'quickjs-child-entry.js.map', 'quickjs-child-entry.d.ts', 'quickjs.wasm']) {
    assert.equal(existsSync(join(output, name)), false, name);
  }
});

test('trusted exit addon exposes only success exit and physically closes its child', () => {
  const addon = createRequire(import.meta.url)(native);
  assert.deepEqual(Object.keys(addon), ['exitSuccess']);
  assert.equal(typeof addon.exitSuccess, 'function');
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `
    require('node:fs').writeSync(1, 'before-exit');
    process.on('exit', () => require('node:fs').writeSync(1, 'unexpected-node-teardown'));
    require(process.argv[1]).exitSuccess();
    require('node:fs').writeSync(1, 'unreachable');
  `,
      native,
    ],
    { encoding: 'utf8', timeout: 5000, env: {} },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0);
  assert.equal(child.stdout, 'before-exit');
  assert.equal(child.stderr, '');
});
