import { existsSync, lstatSync } from 'node:fs';
import { openDatabase } from '../adapters/sqlite/database.js';
import { classifyLegacyInstallationRoot, LegacyInstallationSnapshotInvalid, type LegacyInstallationSnapshot } from './legacy-installation-snapshot.js';

const invalid = (detail: string): LegacyInstallationSnapshotInvalid => new LegacyInstallationSnapshotInvalid(detail);

/**
 * Runs only after the legacy Core service is unloaded and its owner locks are held.
 * SQLite itself checkpoints the WAL and switches the closed source to DELETE mode;
 * the adopter never unlinks sidecars as an out-of-band filesystem workaround.
 */
export function settleLegacyDatabaseTransients(snapshot: LegacyInstallationSnapshot): void {
  if (snapshot.databaseTransients.length === 0) return;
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
  const databaseMetadata = lstatSync(snapshot.database.path, { bigint: true });
  if (
    databaseMetadata.isSymbolicLink() ||
    !databaseMetadata.isFile() ||
    databaseMetadata.dev.toString() !== snapshot.database.deviceIdDecimal ||
    databaseMetadata.ino.toString() !== snapshot.database.inodeDecimal
  ) {
    throw invalid('sapilume.db identity changed before SQLite settlement');
  }

  const database = openDatabase(snapshot.database.path, 5_000);
  try {
    database.disableWriteAheadLog();
  } finally {
    database.close();
  }

  const settledDatabaseMetadata = lstatSync(snapshot.database.path, { bigint: true });
  if (
    settledDatabaseMetadata.isSymbolicLink() ||
    !settledDatabaseMetadata.isFile() ||
    settledDatabaseMetadata.dev !== databaseMetadata.dev ||
    settledDatabaseMetadata.ino !== databaseMetadata.ino
  ) {
    throw invalid('sapilume.db identity changed during SQLite settlement');
  }
  for (const transient of snapshot.databaseTransients) {
    if (existsSync(transient.path)) throw invalid(`${transient.name} remained after SQLite settlement`);
  }
}

/** Owns the one permitted classify-settle-reclassify transition before baseline preparation. */
export function classifySettledLegacyInstallationRoot(dataDir: string, permitOwnedLifecycleRoots: boolean): LegacyInstallationSnapshot | null {
  let snapshot = classifyLegacyInstallationRoot(dataDir, { permitOwnedLifecycleRoots, permitDatabaseTransients: true });
  if (snapshot === null || snapshot.databaseTransients.length === 0) return snapshot;
  settleLegacyDatabaseTransients(snapshot);
  snapshot = classifyLegacyInstallationRoot(dataDir, { permitOwnedLifecycleRoots });
  if (snapshot === null) throw invalid('legacy root disappeared after SQLite settlement');
  return snapshot;
}
