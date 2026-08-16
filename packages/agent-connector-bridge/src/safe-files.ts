import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';

export class ConnectorPathRejected extends Error {
  constructor(readonly code: string, path: string) {
    super(`${code}: ${path}`);
    this.name = 'ConnectorPathRejected';
  }
}

export interface RegularFileSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeMs: number;
}

function snapshot(path: string): RegularFileSnapshot {
  const stat = lstatSync(path, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ConnectorPathRejected('CONNECTOR_PATH_NOT_REGULAR_FILE', path);
  }
  return { dev: stat.dev, ino: stat.ino, size: Number(stat.size), mtimeMs: Number(stat.mtimeMs) };
}

function sameSnapshot(left: RegularFileSnapshot, right: RegularFileSnapshot): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function descriptorSnapshot(fd: number, path: string): RegularFileSnapshot {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isFile()) throw new ConnectorPathRejected('CONNECTOR_PATH_NOT_REGULAR_FILE', path);
  return { dev: stat.dev, ino: stat.ino, size: Number(stat.size), mtimeMs: Number(stat.mtimeMs) };
}

/** Reject a config/data root that is not a directly owned, real directory. */
export function assertNonSymlinkDirectory(path: string): void {
  const stat = lstatSync(path, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ConnectorPathRejected('CONNECTOR_PATH_NOT_DIRECTORY', path);
  }
}

/** Create an adapter-owned root once, then prove that the resulting root is real. */
export function ensureNonSymlinkDirectory(path: string): void {
  try {
    assertNonSymlinkDirectory(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    assertNonSymlinkDirectory(path);
  }
}

/**
 * Reads through one no-follow descriptor and validates the same object before
 * and after the read. A path replacement therefore fails before any content
 * from the replacement is consumed.
 */
export function readUtf8RegularFileNoFollow(path: string, maxBytes: number): {
  readonly content: string;
  readonly identity: RegularFileSnapshot;
} {
  const before = snapshot(path);
  if (before.size > maxBytes) throw new ConnectorPathRejected('CONNECTOR_PATH_TOO_LARGE', path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = descriptorSnapshot(fd, path);
    if (!sameSnapshot(before, opened)) throw new ConnectorPathRejected('CONNECTOR_PATH_CHANGED', path);
    const content = readFileSync(fd, 'utf8');
    const after = descriptorSnapshot(fd, path);
    if (!sameSnapshot(opened, after) || !sameSnapshot(before, after)) {
      throw new ConnectorPathRejected('CONNECTOR_PATH_CHANGED', path);
    }
    return { content, identity: after };
  } finally {
    closeSync(fd);
  }
}

/** Appends only to a real local file, never through a symlink. */
export function appendUtf8RegularFileNoFollow(path: string, content: string): void {
  let before: RegularFileSnapshot | null = null;
  try {
    before = snapshot(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const opened = descriptorSnapshot(fd, path);
    if (before !== null && !sameSnapshot(before, opened)) {
      throw new ConnectorPathRejected('CONNECTOR_PATH_CHANGED', path);
    }
    writeSync(fd, content, undefined, 'utf8');
  } finally {
    closeSync(fd);
  }
}
