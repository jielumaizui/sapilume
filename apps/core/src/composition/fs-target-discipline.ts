import { existsSync, realpathSync, statfsSync, statSync, closeSync, constants, fsyncSync, openSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

/**
 * The one filesystem target discipline for composition-level publishers
 * (backup archives and human-readable exports): directory identity, same-
 * filesystem checks, fsync helpers, free-space preflight and the managed
 * destination rules. Each publisher maps failures to its own typed error
 * family through the injected factories; no publisher re-implements these.
 */
export interface DirectoryIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
}

export function directoryIdentity(
  path: string,
  invalid: (detail: string) => Error,
): DirectoryIdentity {
  const canonical = realpathSync.native(path);
  const metadata = statSync(canonical, { bigint: true });
  if (!metadata.isDirectory()) throw invalid('destination parent is not a directory');
  return { path: canonical, dev: metadata.dev, ino: metadata.ino };
}

export function sameDirectory(
  left: { readonly dev: number | bigint; readonly ino: number | bigint },
  right: { readonly dev: number | bigint; readonly ino: number | bigint },
): boolean {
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

export function ensureFreeSpace(
  path: string,
  requiredBytes: number,
  insufficient: (detail: string) => Error,
): void {
  const filesystem = statfsSync(path);
  const available = Number(filesystem.bavail) * Number(filesystem.bsize);
  if (!Number.isSafeInteger(available) || available < requiredBytes) {
    throw insufficient(`filesystem needs ${requiredBytes} free bytes`);
  }
}

export interface TargetDestination {
  path: string;
  parent: DirectoryIdentity;
  managed: boolean;
}

export function createManagedDestination(input: {
  readonly dataDir: string;
  readonly requested: string | undefined;
  readonly defaultPath: () => string;
  readonly invalid: (detail: string) => Error;
  readonly requiredExtension?: string;
  readonly sameFilesystemAsDataDir?: boolean;
}): TargetDestination {
  const { invalid } = input;
  const destination = input.requested === undefined ? input.defaultPath() : input.requested;
  if (!isAbsolute(destination)) throw invalid('destination must be absolute');
  if (input.requiredExtension !== undefined && !destination.endsWith(input.requiredExtension)) {
    throw invalid(`destination must end with ${input.requiredExtension}`);
  }
  if (existsSync(destination)) throw invalid('destination already exists');
  const parent = directoryIdentity(dirname(destination), invalid);
  const data = directoryIdentity(input.dataDir, invalid);
  const managed = input.requested === undefined;
  if (!managed && inside(parent.path, data.path)) {
    throw invalid('custom destination must be outside the Sapilume data directory');
  }
  // A publisher that renames a staged directory into place cannot cross
  // filesystems; the cross-device case is rejected here with the typed
  // destination error instead of a raw EXDEV at publish time.
  if (input.sameFilesystemAsDataDir === true && parent.dev !== data.dev) {
    throw invalid('destination must be on the same filesystem as the Sapilume data directory');
  }
  const leaf = resolve(destination);
  if (dirname(leaf) !== resolve(dirname(destination))) {
    throw invalid('destination leaf is not stable');
  }
  return { path: leaf, parent, managed };
}
