import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { createManagedDestination, inside, type TargetDestination } from './fs-target-discipline.js';
import { EXPORT_STAGING_NAME, ExportDestinationInvalid, ExportDiskSpaceInsufficient, ExportIntegrityViolation, SAFE_FILE_NAME } from './export-contract.js';

/**
 * The export publisher's own filesystem shell (P2-01E): the shared target
 * discipline lives in fs-target-discipline.ts; this module keeps only the
 * export-specific pieces (staging sweep, ENOSPC mapping and the
 * same-filesystem destination rule for the rename-based publish). File
 * durability is delegated to the single native owner: reopening a staged file
 * read-only to sync it is rejected with EPERM by Windows, and only the native
 * owner opens the handle with the access each platform requires.
 */
export function fsyncFile(path: string): void {
  secureNativeFiles.syncRegularFile(path);
}

/** A staging write that fills the filesystem mid-run is the typed disk failure. */
export function writeStagingBytes(path: string, bytes: Buffer, options: { mode: number; flag?: 'wx' }): void {
  try {
    writeFileSync(path, bytes, options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
      throw new ExportDiskSpaceInsufficient('the filesystem filled while staging the export');
    }
    throw error;
  }
}

/** Crash-orphaned export staging directories are never export output. */
export function sweepExportStagingDirectories(dataDir: string): void {
  if (!existsSync(dataDir)) return;
  for (const name of readdirSync(dataDir)) {
    if (EXPORT_STAGING_NAME.test(name)) {
      rmSync(join(dataDir, name), { recursive: true, force: true });
    }
  }
}

export type ExportDestination = TargetDestination;

function defaultExportPath(dataDir: string): string {
  const exportsDirectory = join(dataDir, 'exports');
  mkdirSync(exportsDirectory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(exportsDirectory, `sapilume-export-${stamp}-${randomBytes(3).toString('hex')}`);
}

export function createExportDestination(dataDir: string, requested: string | undefined): ExportDestination {
  return createManagedDestination({
    dataDir,
    requested,
    defaultPath: () => defaultExportPath(dataDir),
    invalid: (detail) => new ExportDestinationInvalid(detail),
    sameFilesystemAsDataDir: true,
  });
}

export function safeStagingRelativePath(stagingDir: string, fileName: string, subdirectory: string): string {
  if (!SAFE_FILE_NAME.test(fileName)) {
    throw new ExportIntegrityViolation(`owner emitted an unsafe export file name: ${fileName}`);
  }
  // The manifest is a portable artifact: its paths keep POSIX separators on
  // every host so the bytes reconcile cross-platform. join() still resolves
  // the forward-slash spelling to the host layout for the actual write.
  const relative = posix.join(subdirectory, fileName);
  const absolute = resolve(join(stagingDir, relative));
  if (absolute !== join(stagingDir, relative) || !inside(absolute, stagingDir)) {
    throw new ExportIntegrityViolation('export file path escapes the staging directory');
  }
  return relative;
}
