import { existsSync, lstatSync } from 'node:fs';
import { openDatabase } from '../adapters/sqlite/database.js';
import { classifyLegacyInstallationRoot, LegacyInstallationSnapshotInvalid, type LegacyInstallationSnapshot } from './legacy-installation-snapshot.js';

const invalid = (detail: string): LegacyInstallationSnapshotInvalid => new LegacyInstallationSnapshotInvalid(detail);

export interface SettledLegacyInstallationRoot {
  readonly snapshot: LegacyInstallationSnapshot;
  readonly restoreDatabaseMode: (() => void) | null;
}

function assertDatabaseIdentity(snapshot: LegacyInstallationSnapshot, detail: string): void {
  const metadata = lstatSync(snapshot.database.path, { bigint: true });
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.dev.toString() !== snapshot.database.deviceIdDecimal ||
    metadata.ino.toString() !== snapshot.database.inodeDecimal
  ) {
    throw invalid(detail);
  }
}

/**
 * Runs only after the legacy Core service is unloaded and its owner locks are held.
 * SQLite itself checkpoints the WAL and switches the closed source to DELETE mode;
 * the adopter never unlinks sidecars as an out-of-band filesystem workaround.
 */
export function settleLegacyDatabaseTransients(snapshot: LegacyInstallationSnapshot): () => void {
  if (snapshot.databaseTransients.length === 0) throw invalid('SQLite settlement has no frozen transient');
  for (const transient of snapshot.databaseTransients) {
    const metadata = lstatSync(transient.path, { bigint: true });
    if (
      metadata.isSymbolicLink() ||
      !metadata.isFile() ||
      metadata.dev.toString() !== transient.deviceIdDecimal ||
      metadata.ino.toString() !== transient.inodeDecimal ||
      Number(metadata.size) !== transient.bytes
    ) {
      throw invalid(`${transient.name} identity changed before SQLite settlement`);
    }
  }
  assertDatabaseIdentity(snapshot, 'sapilume.db identity changed before SQLite settlement');

  const database = openDatabase(snapshot.database.path, 5_000);
  try {
    if (database.pragmaValue<string>('journal_mode') !== 'wal') throw invalid('SQLite sidecars are not owned by a WAL database');
    database.disableWriteAheadLog();
  } finally {
    database.close();
  }

  assertDatabaseIdentity(snapshot, 'sapilume.db identity changed during SQLite settlement');
  for (const transient of snapshot.databaseTransients) {
    if (existsSync(transient.path)) throw invalid(`${transient.name} remained after SQLite settlement`);
  }
  return () => {
    assertDatabaseIdentity(snapshot, 'sapilume.db identity changed before WAL recovery');
    const recovery = openDatabase(snapshot.database.path, 5_000);
    try {
      recovery.enableWriteAheadLog();
    } finally {
      recovery.close();
    }
    assertDatabaseIdentity(snapshot, 'sapilume.db identity changed during WAL recovery');
  };
}

/** Owns the one permitted classify-settle-reclassify transition before baseline preparation. */
export function classifySettledLegacyInstallationRoot(dataDir: string, permitOwnedLifecycleRoots: boolean): SettledLegacyInstallationRoot | null {
  let snapshot = classifyLegacyInstallationRoot(dataDir, { permitOwnedLifecycleRoots, permitDatabaseTransients: true });
  if (snapshot === null) return null;
  if (snapshot.databaseTransients.length === 0) return { snapshot, restoreDatabaseMode: null };
  const restoreDatabaseMode = settleLegacyDatabaseTransients(snapshot);
  snapshot = classifyLegacyInstallationRoot(dataDir, { permitOwnedLifecycleRoots });
  if (snapshot === null) throw invalid('legacy root disappeared after SQLite settlement');
  return { snapshot, restoreDatabaseMode };
}
