import { copyFileSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export function withForeignNode(run) {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'sapilume-node-toolchain-test-'));
  const foreignNode = join(temporaryDirectory, process.platform === 'win32' ? 'node.exe' : 'node');
  try {
    if (process.platform === 'win32') copyFileSync(process.execPath, foreignNode);
    else linkSync(process.execPath, foreignNode);
    return run(foreignNode);
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
}
