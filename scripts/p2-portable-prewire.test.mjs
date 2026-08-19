import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { EIGHT_GIB, ONE_GIB } from './p2-portable-prewire-contract.mjs';
import { withForeignNode } from './node-toolchain-test-helper.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const benchmark = join(repoRoot, 'scripts/p2-portable-prewire.mjs');

test('rejects a foreign executable path before any portable KDF measurement', () => {
  const result = withForeignNode((foreignNode) => spawnSync(
    foreignNode,
    [benchmark],
    { cwd: repoRoot, encoding: 'utf8' },
  ));

  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /must be executed by the published Node runtime/u);
});

test('uses exact binary GiB stream cases rather than a multiplied TiB approximation', () => {
  assert.equal(ONE_GIB, 1_073_741_824);
  assert.equal(EIGHT_GIB, 8_589_934_592);
});
