import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { withForeignNode } from './node-toolchain-test-helper.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const checker = join(repoRoot, 'scripts/check-node-runtime-version.mjs');

test('rejects a foreign executable path even when its Node version is exact', () => {
  const result = withForeignNode((foreignNode) => spawnSync(
    foreignNode,
    [checker],
    { cwd: repoRoot, encoding: 'utf8' },
  ));

  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /must be executed by the published Node runtime/u);
});
