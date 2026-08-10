import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const databaseDriverPath = require.resolve('better-sqlite3');
const integrityProgram = String.raw`
'use strict';
const Database = require(process.argv[2]);
let database;
try {
  database = new Database(process.argv[1], { readonly: true, fileMustExist: true });
  database.pragma('query_only = ON');
  const quick = database.prepare('PRAGMA quick_check').get();
  const foreignKeys = database.prepare('PRAGMA foreign_key_check').all();
  process.exitCode = quick && quick.quick_check === 'ok' && foreignKeys.length === 0 ? 0 : 2;
} catch {
  process.exitCode = 2;
} finally {
  if (database) database.close();
}
`;

/**
 * Runs the full-file SQLite check away from Core's event loop. The child has
 * no network, credential or write port and emits no database content.
 */
export function databaseFileIntegrityOk(filePath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-e', integrityProgram, filePath, databaseDriverPath],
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
