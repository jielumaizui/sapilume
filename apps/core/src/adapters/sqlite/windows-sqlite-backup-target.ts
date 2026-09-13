import { closeSync, fstatSync, lstatSync } from 'node:fs';
import { basename, dirname, join, normalize } from 'node:path';
import { secureNativeFiles, type NativeRegularFileIdentity } from '@sapilume/agent-connector-bridge/secure-native-files';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { windowsDatabaseSourceIdentity } from './database-child-process-supervisor.js';
import { windowsSqliteFileSetPaths } from './windows-sqlite-physical-files.js';

export interface WindowsSqliteReservedBackupTarget {
  readonly path: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
  readonly changeNs: bigint;
}

export interface WindowsSqliteBackupTargetReceipt {
  readonly destinationPath: string;
  readonly physicalFiles: readonly NativeRegularFileIdentity[];
}

export interface WindowsSqliteBackupTarget {
  readonly destinationPath: string;
  readonly reservedIdentity: WindowsSqliteReservedBackupTarget;
  complete(): WindowsSqliteBackupTargetReceipt;
  cleanup(): void;
}

export interface WindowsSqliteBackupTargetSecurity {
  sealOwnerOnlyPath(path: string, directory: boolean): void;
}

const nativeBackupTargetSecurity: WindowsSqliteBackupTargetSecurity = {
  sealOwnerOnlyPath: (path, directory) => secureNativeFiles.sealWindowsOwnerOnlyPath(path, directory),
};

function invalid(detail: string): Error {
  return new Error(`SQLITE_BACKUP_TARGET_INVALID: ${detail}`);
}

function foldedPath(path: string): string {
  return normalize(path).toLowerCase();
}

function sameFile(left: Pick<NativeRegularFileIdentity, 'dev' | 'ino'>, right: Pick<WindowsSqliteReservedBackupTarget, 'dev' | 'ino'>): boolean {
  return left.dev === BigInt(right.dev) && left.ino === BigInt(right.ino);
}

function sameReservedIdentity(current: NativeRegularFileIdentity, expected: WindowsSqliteReservedBackupTarget): boolean {
  return (
    foldedPath(current.path) === foldedPath(expected.path) &&
    sameFile(current, expected) &&
    current.size === expected.size &&
    current.mtimeNs === expected.mtimeNs &&
    current.changeNs === expected.changeNs
  );
}

function nativeIdentity(path: string): NativeRegularFileIdentity {
  return secureNativeFiles.describeOwnerOnlyRegularFile(path, true);
}

export function assertWindowsSqliteReservedBackupTarget(target: WindowsSqliteReservedBackupTarget): NativeRegularFileIdentity {
  const current = nativeIdentity(target.path);
  if (!sameReservedIdentity(current, target) || current.size !== 0) throw invalid('reserved target identity differs');
  return current;
}

export function assertWindowsSqliteBackupTargetIdentityUnchanged(target: Pick<WindowsSqliteReservedBackupTarget, 'path' | 'dev' | 'ino'>): void {
  const current = nativeIdentity(target.path);
  if (!sameFile(current, target) || foldedPath(current.path) !== foldedPath(target.path)) throw invalid('reserved target identity changed');
}

function pathIsAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

function safeFileSize(size: bigint): number {
  const value = Number(size);
  if (!Number.isSafeInteger(value) || value < 0) throw invalid('physical member size is unsafe');
  return value;
}

function reserveTarget(parent: { readonly path: string; readonly dev: bigint; readonly ino: bigint }, leafName: string): NativeRegularFileIdentity {
  const path = join(parent.path, leafName);
  let descriptor: number | undefined;
  let created: ReturnType<typeof fstatSync> | undefined;
  try {
    descriptor = secureNativeFiles.createOwnerOnlyRegularFile(parent.path, parent.dev, parent.ino, leafName);
    created = fstatSync(descriptor, { bigint: true });
    if (!created.isFile() || created.nlink !== 1n || created.size !== 0n || created.dev === 0n || created.ino === 0n) {
      throw invalid('exclusive reservation identity is invalid');
    }
    closeSync(descriptor);
    descriptor = undefined;
    const current = nativeIdentity(path);
    if (current.dev !== created.dev || current.ino !== created.ino || current.size !== 0) {
      throw invalid('exclusive reservation identity changed');
    }
    return current;
  } catch (primary) {
    const cleanups: Array<() => void> = [];
    if (descriptor !== undefined) cleanups.push(() => closeSync(descriptor!));
    if (created !== undefined) {
      cleanups.push(() => {
        const current = nativeIdentity(path);
        if (current.dev !== created!.dev || current.ino !== created!.ino) throw invalid('failed reservation identity changed');
        secureNativeFiles.removeOwnerOnlyRegularFile(current.path, current.dev, current.ino, current.size, current.mtimeNs, current.changeNs);
      });
    }
    const failures: unknown[] = [primary];
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw primary;
    throw new AggregateError(failures, 'Windows SQLite backup target reservation and cleanup both failed');
  }
}

function inspectPhysicalFile(
  path: string,
  mainIdentity: WindowsSqliteReservedBackupTarget,
  sourceIdentities: readonly Pick<NativeRegularFileIdentity, 'dev' | 'ino'>[],
  security: WindowsSqliteBackupTargetSecurity,
): NativeRegularFileIdentity | null {
  if (pathIsAbsent(path)) return null;
  const opened = lstatSync(path, { bigint: true });
  if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1n) throw invalid('physical member is not one owner-only regular file');
  if (foldedPath(path) === foldedPath(mainIdentity.path) && (opened.dev !== BigInt(mainIdentity.dev) || opened.ino !== BigInt(mainIdentity.ino))) {
    throw invalid('reserved main identity changed');
  }
  if (sourceIdentities.some((source) => opened.dev === source.dev && opened.ino === source.ino)) {
    throw invalid('destination aliases a source physical member');
  }
  security.sealOwnerOnlyPath(path, false);
  const current = nativeIdentity(path);
  if (current.dev !== opened.dev || current.ino !== opened.ino || current.size !== safeFileSize(opened.size)) {
    throw invalid('physical member identity changed during verification');
  }
  return current;
}

/** Owns one exact Windows SQLite backup destination from reservation through cleanup. */
export function prepareWindowsSqliteBackupTarget(input: {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly reservedTarget?: WindowsSqliteReservedBackupTarget | undefined;
  readonly security?: WindowsSqliteBackupTargetSecurity | undefined;
}): WindowsSqliteBackupTarget {
  const security = input.security ?? nativeBackupTargetSecurity;
  const parent = secureNativeFiles.describeDirectory(dirname(input.destinationPath), true);
  const destinationPath = join(parent.path, basename(input.destinationPath));
  const destinationPaths = windowsSqliteFileSetPaths(destinationPath);
  const sourceIdentity = input.sourcePath === ':memory:' ? null : windowsDatabaseSourceIdentity(input.sourcePath);
  const sourcePaths = sourceIdentity === null ? [] : windowsSqliteFileSetPaths(sourceIdentity.path);
  const sourceNames = new Set(sourcePaths.map(foldedPath));
  if (destinationPaths.some((path) => sourceNames.has(foldedPath(path)))) {
    throw invalid('destination path overlaps the source physical file set');
  }

  const sourceIdentities = sourcePaths.flatMap((path) => {
    if (pathIsAbsent(path)) return [];
    const current = lstatSync(path, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink()) throw invalid('source physical member is invalid');
    return [{ path, dev: current.dev, ino: current.ino, size: safeFileSize(current.size), mtimeNs: current.mtimeNs, changeNs: current.ctimeNs }];
  });

  let mainIdentity: NativeRegularFileIdentity;
  if (input.reservedTarget === undefined) {
    if (destinationPaths.some((path) => !pathIsAbsent(path))) throw invalid('destination physical file set already exists');
    mainIdentity = reserveTarget(parent, basename(destinationPath));
  } else {
    if (foldedPath(input.reservedTarget.path) !== foldedPath(destinationPath)) throw invalid('reserved target path differs');
    if (destinationPaths.slice(1).some((path) => !pathIsAbsent(path))) throw invalid('reserved target sidecar already exists');
    mainIdentity = assertWindowsSqliteReservedBackupTarget(input.reservedTarget);
  }
  if (sourceIdentities.some((source) => sameFile(source, mainIdentity))) throw invalid('destination aliases a source physical member');

  let completed = false;
  return Object.freeze({
    destinationPath,
    reservedIdentity: Object.freeze({ ...mainIdentity }),
    complete(): WindowsSqliteBackupTargetReceipt {
      if (completed) throw invalid('target was already completed');
      const physicalFiles = destinationPaths.flatMap((path) => {
        const identity = inspectPhysicalFile(path, mainIdentity, sourceIdentities, security);
        return identity === null ? [] : [Object.freeze({ ...identity })];
      });
      if (physicalFiles.length !== 1 || foldedPath(physicalFiles[0]!.path) !== foldedPath(mainIdentity.path)) {
        throw invalid('completed backup retained sidecars or lost its main file');
      }
      completed = true;
      return Object.freeze({ destinationPath, physicalFiles: Object.freeze(physicalFiles) });
    },
    cleanup(): void {
      if (completed) throw invalid('completed target cannot be discarded');
      runAllCleanups(
        'Windows SQLite backup target cleanup failed',
        destinationPaths.map((path) => () => {
          const identity = inspectPhysicalFile(path, mainIdentity, sourceIdentities, security);
          if (identity === null) return;
          secureNativeFiles.removeOwnerOnlyRegularFile(identity.path, identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.changeNs);
        }),
      );
    },
  });
}
