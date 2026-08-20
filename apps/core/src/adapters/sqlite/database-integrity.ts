import { spawn } from 'node:child_process';
import { databaseIntegrityEntrypoint } from '../../composition/paths.js';

/**
 * Runs the full-file SQLite check away from Core's event loop. The child has
 * no network, credential or write port and emits no database content.
 */
export function databaseFileIntegrityOk(filePath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [databaseIntegrityEntrypoint, filePath],
      { stdio: 'ignore' },
    );
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal !== null) {
        reject(new Error(`SQLITE_INTEGRITY_CHECK_TERMINATED: ${signal}`));
        return;
      }
      if (code === 0) resolve(true);
      else if (code === 2) resolve(false);
      else reject(new Error(`SQLITE_INTEGRITY_CHECK_FAILED: ${code ?? 'unknown'}`));
    });
  });
}
