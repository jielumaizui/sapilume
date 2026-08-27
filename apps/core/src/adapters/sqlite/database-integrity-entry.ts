import Database from 'better-sqlite3';
import { toNamespacedPath } from 'node:path';

const filePath = process.argv[2];
if (filePath === undefined) process.exit(64);

let database: Database.Database | null = null;
try {
  database = new Database(process.platform === 'win32' ? toNamespacedPath(filePath) : filePath, { readonly: true, fileMustExist: true });
  database.pragma('query_only = ON');
  const quick = database.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined;
  const foreignKeys = database.prepare('PRAGMA foreign_key_check').all();
  process.exitCode = quick?.quick_check === 'ok' && foreignKeys.length === 0 ? 0 : 2;
} catch {
  process.exitCode = 2;
} finally {
  database?.close();
}
