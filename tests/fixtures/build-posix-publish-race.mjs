import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'darwin') {
  const directory = fileURLToPath(new URL('../../packages/agent-connector-bridge/build/test-fixtures/', import.meta.url));
  const source = fileURLToPath(new URL('./posix-publish-race.cc', import.meta.url));
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(join(directory, 'compile-'));
  try {
    const library = join(staging, 'publish-race.dylib');
    execFileSync('c++', ['-std=c++17', '-dynamiclib', '-Wl,-install_name,@rpath/sapilume-test-published-leaf.dylib', source, '-o', library], {
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    });
    renameSync(library, join(directory, 'publish-race.dylib'));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
