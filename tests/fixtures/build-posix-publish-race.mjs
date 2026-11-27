import { execFileSync, spawnSync } from 'node:child_process';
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
    // Compilation alone does not establish that macOS has admitted this new
    // dylib. Keep first-load validation in build setup, outside the unchanged
    // 700ms watchdog that detects a blocking native FIFO operation.
    const probe = [
      'if (!process.report.getReport().sharedObjects.includes(process.argv[1])) throw new Error("fixture image is not loaded")',
      'require("node:fs").writeSync(1, "PUBLISH_RACE_LIBRARY_READY\\n")',
    ].join(';');
    const loaded = spawnSync(process.execPath, ['-e', probe, library], {
      env: { ...process.env, DYLD_INSERT_LIBRARIES: library },
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
    });
    if (loaded.error !== undefined || loaded.status !== 0 || loaded.stdout !== 'PUBLISH_RACE_LIBRARY_READY\n') {
      throw new Error(`PUBLISH_RACE_LIBRARY_NOT_LOADABLE: ${loaded.error?.message ?? loaded.stderr}`);
    }
    renameSync(library, join(directory, 'publish-race.dylib'));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
