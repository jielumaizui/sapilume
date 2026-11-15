import { openReadonlyDatabase as openBaselineReadonlyDatabase, openWindowsReadonlyDatabase } from '../adapters/sqlite/readonly-database.js';

/** Shared by the full database policy and its read-only consumers. */
export function readonlyDatabaseOpenerFor(platformKind: string): typeof openBaselineReadonlyDatabase {
  return platformKind === 'windows' || platformKind === 'win32' ? openWindowsReadonlyDatabase : openBaselineReadonlyDatabase;
}

export const openReadonlyDatabase = readonlyDatabaseOpenerFor(process.platform);
