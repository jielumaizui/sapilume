import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

import { supportedCodexVersion } from './check-root-test-prerequisites.mjs';

const script = resolve(import.meta.dirname, 'check-root-test-prerequisites.mjs');

test('Codex preflight accepts the supported CLI range and rejects stale or malformed versions', () => {
  assert.equal(supportedCodexVersion('codex-cli 0.142.0'), true);
  assert.equal(supportedCodexVersion('codex-cli 0.147.0'), true);
  assert.equal(supportedCodexVersion('codex-cli 0.141.9'), false);
  for (const output of ['codex-cli 9.0.0-rc.1', 'codex-cli 09.0.0', 'warning: codex-cli 9.0.0', 'codex-cli 999999999999999999.0.0', 'unexpected output'])
    assert.equal(supportedCodexVersion(output), false);
});

test('root test fails once with an actionable toolchain preflight before any build', () => {
  const result = spawnSync(process.execPath, [script, 'test'], {
    encoding: 'utf8',
    env: { ...process.env, npm_execpath: '/missing/pnpm.cjs' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^ROOT_TEST_PREREQUISITE_BLOCKED: use stable Node \^24\.15\.0 \|\| >=26\.0\.0/u);
  assert.equal(result.stdout, '');
});
