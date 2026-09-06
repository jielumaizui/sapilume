import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { readRepositoryFiles } from './check-p1-global-invariants.mjs';

import './p1-global-structure-invariant-cases.mjs';
import './p1-global-source-context-invariant-cases.mjs';
import './p1-global-read-model-invariant-cases.mjs';
import './p1-global-final-invariant-cases.mjs';

test('invariant input read failure is fatal after one attempt and names the input', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-invariant-read-'));
  const relativePath = 'scripts/injected-input.ts';
  const inputPath = join(root, 'scripts', 'injected-input.ts');
  let readAttempts = 0;

  try {
    mkdirSync(join(root, 'scripts'));
    writeFileSync(inputPath, 'export {};\n', 'utf8');

    assert.throws(
      () =>
        readRepositoryFiles({
          root,
          paths: [relativePath],
          readFile() {
            readAttempts += 1;
            throw new Error('injected EIO');
          },
        }),
      (error) => {
        assert.match(error.message, /invariant input read failed: scripts\/injected-input\.ts/);
        assert.match(error.message, /Error: injected EIO/);
        return true;
      },
    );
    assert.equal(readAttempts, 1);

    const moduleUrl = pathToFileURL(resolve('scripts/check-p1-global-invariants.mjs')).href;
    const childSource =
      `import { readRepositoryFiles } from ${JSON.stringify(moduleUrl)}; ` +
      `readRepositoryFiles({ root: process.cwd(), paths: [${JSON.stringify(relativePath)}], ` +
      "readFile() { throw new Error('injected EIO'); } });";
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', childSource], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /invariant input read failed: scripts\/injected-input\.ts/);
    assert.match(`${result.stdout}\n${result.stderr}`, /Error: injected EIO/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
