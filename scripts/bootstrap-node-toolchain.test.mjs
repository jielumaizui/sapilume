import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..');
const bootstrap = join(repoRoot, 'scripts/bootstrap-node-toolchain.mjs');

test('requires both explicit artifacts and never falls back to PATH, cache, or network', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'sapilume-toolchain-test-'));
  const toolchainsRoot = join(repoRoot, '.sapilume-toolchains');
  const existedBefore = existsSync(toolchainsRoot);
  try {
    const result = spawnSync(
      process.execPath,
      [bootstrap, '--archive', join(sandbox, 'missing-node.tar.xz'), '--pnpm-archive', join(sandbox, 'missing-pnpm.tgz')],
      { cwd: repoRoot, encoding: 'utf8' },
    );

    assert.notEqual(result.status, 0);
    assert.match(`${result.stderr}${result.stdout}`, /artifact is not a regular file/u);
    assert.equal(existsSync(toolchainsRoot), existedBefore);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
