import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { packageManagerCommand } from './package-manager-command.mjs';

test('JavaScript and native package managers preserve arguments without a shell on either platform', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume pnpm command '));
  try {
    const script = join(root, 'pnpm entry.cjs');
    writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    const values = ['with spaces', 'a&b', '$(not-a-command)', '百分号%'];
    const js = packageManagerCommand(values, script);
    assert.deepEqual(JSON.parse(spawnSync(...js, { encoding: 'utf8' }).stdout), values);
    const native = packageManagerCommand(['-e', 'process.stdout.write("native")'], process.execPath);
    assert.equal(spawnSync(...native, { encoding: 'utf8' }).stdout, 'native');
    const windows = join(root, 'pnpm.exe');
    writeFileSync(windows, 'fixture');
    assert.deepEqual(packageManagerCommand(values, windows), [realpathSync(windows), values]);
    const shim = join(root, 'pnpm.cmd');
    writeFileSync(shim, 'fixture');
    assert.throws(() => packageManagerCommand([], shim), /MUST_BE_EXECUTABLE/u);
    assert.throws(() => packageManagerCommand([], 'relative'), /ENTRYPOINT_MISSING/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
