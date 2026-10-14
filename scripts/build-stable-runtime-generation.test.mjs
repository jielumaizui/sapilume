import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('stable runtime is relocatable and independent of its source archive', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'sapilume-stable-runtime-'));
  try {
    const relocated = join(scratch, 'runtime');
    cpSync(resolve('apps/core/dist/stable-runtime'), relocated, { recursive: true, force: false });
    const executable = process.platform === 'win32' ? join(relocated, 'node.exe') : join(relocated, 'bin', 'node');
    const result = spawnSync(
      executable,
      ['-e', 'process.stdout.write(JSON.stringify({version:process.versions.node,platform:process.platform,arch:process.arch}))'],
      {
        cwd: scratch,
        env: { HOME: scratch, PATH: '', NODE_PATH: '', TMPDIR: scratch },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.deepEqual(
      { status: result.status, stderr: result.stderr, stdout: result.stdout },
      {
        status: 0,
        stderr: '',
        stdout: JSON.stringify({ version: process.versions.node, platform: process.platform, arch: process.arch }),
      },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
