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
      schema: 'SAPILUME_BUILD_RECEIPT_V1',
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
