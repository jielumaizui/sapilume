import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { canReuseReceipt, outputReceipts, requiredOutputs } from './build-with-receipt.mjs';

test('build receipt refuses reuse when a required platform output is missing or changed', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-receipt-'));
  try {
    const protectedOutput = process.platform === 'win32' ? 'apps/core/dist/modules/source-evidence/worker/office-worker-entry.js' : 'apps/core/dist/main.js';
    if (process.platform === 'win32') {
      for (const windowsOutput of [
        'apps/core/dist/adapters/sqlite/database-backup-entry.js',
        'apps/core/dist/adapters/sqlite/database-checkpoint-entry.js',
        'packages/agent-connector-bridge/build/Release/windows_office_sandbox_launcher.exe',
      ]) {
        assert.ok(requiredOutputs.includes(windowsOutput));
      }
    }
    for (const relativePath of requiredOutputs) {
      const path = join(root, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `built:${relativePath}\n`);
    }
    const receipt = {
      schema: 'SAPILUME_BUILD_RECEIPT_V2',
      inputDigest: 'inputs',
      outputs: outputReceipts(root),
    };
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);

    const protectedPath = join(root, protectedOutput);
    rmSync(protectedPath);
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);

    writeFileSync(protectedPath, 'tampered\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build receipt binds UI chunks, Core dependencies and the complete executable generation without treating arbitrary dist files as runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-closure-'));
  try {
    for (const relativePath of requiredOutputs) {
      const path = join(root, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `built:${relativePath}\n`);
    }
    const uiChunk = join(root, 'apps/control-center/dist/assets/ui.js');
    mkdirSync(dirname(uiChunk), { recursive: true });
    writeFileSync(uiChunk, "import './ui-dependency.js';\n");
    writeFileSync(join(dirname(uiChunk), 'ui-dependency.js'), 'export const ui = true;\n');
    writeFileSync(join(root, 'apps/control-center/dist/index.html'), '<script type="module" src="/assets/ui.js"></script>\n');
    writeFileSync(join(root, 'apps/core/dist/main.js'), "import './core-dependency.js';\n");
    writeFileSync(join(root, 'apps/core/dist/core-dependency.js'), 'export const core = true;\n');
    const unrelated = join(root, 'apps/core/dist/not-runtime.js');
    writeFileSync(unrelated, 'unrelated-v1\n');

    const receipt = {
      schema: 'SAPILUME_BUILD_RECEIPT_V2',
      inputDigest: 'inputs',
      outputs: outputReceipts(root),
    };
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);

    writeFileSync(join(dirname(uiChunk), 'ui-dependency.js'), 'tampered UI dependency\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
    writeFileSync(join(dirname(uiChunk), 'ui-dependency.js'), 'export const ui = true;\n');

    writeFileSync(join(root, 'apps/core/dist/core-dependency.js'), 'tampered Core dependency\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
    writeFileSync(join(root, 'apps/core/dist/core-dependency.js'), 'export const core = true;\n');

    writeFileSync(join(root, 'apps/core/dist/development-executable/core/main.mjs'), 'tampered generation main\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
    writeFileSync(join(root, 'apps/core/dist/development-executable/core/main.mjs'), 'built:apps/core/dist/development-executable/core/main.mjs\n');

    writeFileSync(unrelated, 'unrelated-v2\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
