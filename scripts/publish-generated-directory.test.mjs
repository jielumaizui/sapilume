import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const moduleUrl = new URL('./publish-generated-directory.mjs', import.meta.url).href;

test('waits for the destination publication lock before replacing a generation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-generated-publication-'));
  const staging = join(root, 'staging');
  const destination = join(root, 'current');
  const backup = join(root, 'backup');
  const lock = `${destination}.publish-lock`;
  mkdirSync(staging);
  mkdirSync(destination);
  mkdirSync(lock);
  writeFileSync(join(staging, 'value'), 'new');
  writeFileSync(join(destination, 'value'), 'old');
  const program = [
    `import { replaceGeneratedDirectory } from ${JSON.stringify(moduleUrl)};`,
    `replaceGeneratedDirectory(${JSON.stringify(staging)}, ${JSON.stringify(destination)}, ${JSON.stringify(backup)});`,
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  rmSync(lock, { recursive: true });
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.equal(exitCode, 0);
  assert.equal(readFileSync(join(destination, 'value'), 'utf8'), 'new');
  rmSync(root, { recursive: true });
});
