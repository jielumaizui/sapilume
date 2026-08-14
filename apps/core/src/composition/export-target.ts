import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  EXPORT_STAGING_NAME,
  ExportDestinationInvalid,
  ExportDiskSpaceInsufficient,
  ExportIntegrityViolation,
  SAFE_FILE_NAME,
} from './export-contract.js';

/**
 * The export target/staging filesystem discipline (P2-01E): destination path
 * rules, staging naming, fsync helpers and the startup sweep. No owner truth
 * lives here — only bytes and their atomic placement.
 */
export interface DirectoryIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
}

export function directoryIdentity(path: string): DirectoryIdentity {
  const canonical = realpathSync.native(path);
  const metadata = statSync(canonical, { bigint: true });
  if (!metadata.isDirectory()) throw new ExportDestinationInvalid('destination parent is not a directory');
  return { path: canonical, dev: metadata.dev, ino: metadata.ino };
}

export function sameDirectory(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function inside(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(parent + sep);
}

export function fsyncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function fsyncFile(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function ensureFreeSpace(path: string, requiredBytes: number): void {
  const filesystem = statfsSync(path);
  const available = Number(filesystem.bavail) * Number(filesystem.bsize);
  if (!Number.isSafeInteger(available) || available < requiredBytes) {
    throw new ExportDiskSpaceInsufficient(`filesystem needs ${requiredBytes} free bytes`);
  }
}

/** A staging write that fills the filesystem mid-run is the typed disk failure. */
export function writeStagingBytes(
  path: string,
  bytes: Buffer,
  options: { mode: number; flag?: 'wx' },
): void {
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

export interface ExportDestination {
  path: string;
  parent: DirectoryIdentity;
  managed: boolean;
}

function defaultExportPath(dataDir: string): string {
  const exportsDirectory = join(dataDir, 'exports');
  mkdirSync(exportsDirectory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(exportsDirectory, `sapilume-export-${stamp}-${randomBytes(3).toString('hex')}`);
}

export function createExportDestination(
  dataDir: string,
  requested: string | undefined,
): ExportDestination {
  const destination = requested === undefined ? defaultExportPath(dataDir) : requested;
  if (!isAbsolute(destination)) throw new ExportDestinationInvalid('destination must be absolute');
  if (existsSync(destination)) throw new ExportDestinationInvalid('destination already exists');
  const parent = directoryIdentity(dirname(destination));
  const managed = requested === undefined;
  const data = directoryIdentity(dataDir);
  if (!managed && inside(parent.path, data.path)) {
    throw new ExportDestinationInvalid('custom destination must be outside the Sapilume data directory');
  }
  // Publication is a same-directory rename; a destination on another
  // filesystem would fail with a raw EXDEV, so the cross-device case is
  // rejected here with the typed destination error instead.
  if (parent.dev !== data.dev) {
    throw new ExportDestinationInvalid(
      'destination must be on the same filesystem as the Sapilume data directory',
    );
  }
  const leaf = resolve(destination);
  if (dirname(leaf) !== resolve(dirname(destination))) {
    throw new ExportDestinationInvalid('destination leaf is not stable');
  }
  return { path: leaf, parent, managed };
}

export function safeStagingRelativePath(
  stagingDir: string,
  fileName: string,
  subdirectory: string,
): string {
  if (!SAFE_FILE_NAME.test(fileName)) {
    throw new ExportIntegrityViolation(`owner emitted an unsafe export file name: ${fileName}`);
  }
  const relative = join(subdirectory, fileName);
  const absolute = resolve(join(stagingDir, relative));
  if (absolute !== join(stagingDir, relative) || !inside(absolute, stagingDir)) {
    throw new ExportIntegrityViolation('export file path escapes the staging directory');
  }
  return relative;
}
