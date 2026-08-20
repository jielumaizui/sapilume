import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { rootIdentityV1, type RootIdentityV1 } from './fs-target-discipline.js';
import { LEGACY_ADOPTION_FENCE_FILENAME } from './legacy-adoption-fence.js';

const MAX_CONTROL_FILE_BYTES = 1024 * 1024;
const MAX_TOP_LEVEL_ENTRIES = 32;
const REQUIRED_DATABASE = 'sapilume.db';
const DIRECTORY_ENTRIES = new Set(['backups', 'exports', 'codex-marketplace', 'logs']);
const CONTROL_FILES = new Set([
  'installation.identity.json',
  'external-change-inventory.json',
  'control-center.runtime.json',
  'platform-diagnostics.jsonl',
]);
const LOCK_DIRECTORIES = new Set(['.sapilume-core.lock', '.sapilume-installer.lock']);
const FORBIDDEN_TRANSIENTS = new Set([
  'sapilume.db-wal', 'sapilume.db-shm', 'sapilume.db-journal', 'sapilume.db.pre-restore',
  'uninstall.in-progress', '.sapilume-portable-scratch', 'office-parse-staging',
]);

export class LegacyInstallationSnapshotInvalid extends Error {
  readonly code = 'LEGACY_INSTALLATION_SNAPSHOT_INVALID';
  constructor(detail: string) {
    super(`Sapilume legacy installation cannot be adopted: ${detail}`);
    this.name = 'LegacyInstallationSnapshotInvalid';
  }
}

const invalid = (detail: string): LegacyInstallationSnapshotInvalid => new LegacyInstallationSnapshotInvalid(detail);

export interface LegacySnapshotEntry {
  readonly name: string;
  readonly path: string;
  readonly type: 'DIRECTORY' | 'REGULAR_FILE';
  readonly bytes: number | null;
  readonly sha256: string | null;
  readonly deviceIdDecimal: string;
  readonly inodeDecimal: string;
}

export interface LegacyInstallationSnapshot {
  readonly root: string;
  readonly rootIdentity: RootIdentityV1;
  readonly database: LegacySnapshotEntry;
  readonly entries: readonly LegacySnapshotEntry[];
}

export function verifyLegacySnapshotEntry(entry: LegacySnapshotEntry): void {
  const metadata = lstatSync(entry.path, { bigint: true });
  if (metadata.dev.toString() !== entry.deviceIdDecimal || metadata.ino.toString() !== entry.inodeDecimal
    || (entry.type === 'DIRECTORY' ? !metadata.isDirectory() : !metadata.isFile()) || metadata.isSymbolicLink()) {
    throw invalid(`${entry.name} identity changed after classification`);
  }
  if (entry.type === 'REGULAR_FILE') {
    const reopened = hashBoundedRegularFile(entry.path, entry.name === REQUIRED_DATABASE ? 2 * 1024 ** 3 : MAX_CONTROL_FILE_BYTES);
    if (reopened.bytes !== entry.bytes || reopened.sha256 !== entry.sha256) throw invalid(`${entry.name} content changed after classification`);
  }
}

function hashBoundedRegularFile(path: string, maximumBytes: number): { bytes: number; sha256: string } {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximumBytes)) {
    throw invalid(`${path} is not one bounded single-link regular file`);
  }
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      throw invalid(`${path} changed while opening`);
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let position = 0n; position < opened.size;) {
      const length = Number(opened.size - position > BigInt(buffer.length) ? BigInt(buffer.length) : opened.size - position);
      const read = readSync(descriptor, buffer, 0, length, Number(position));
      if (read <= 0) throw invalid(`${path} read stalled`);
      hash.update(buffer.subarray(0, read));
      position += BigInt(read);
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) {
      throw invalid(`${path} changed while hashing`);
    }
    return { bytes: Number(opened.size), sha256: hash.digest('hex') };
  } finally {
    closeSync(descriptor);
  }
}

function describe(path: string, name: string, type: 'DIRECTORY' | 'REGULAR_FILE'): LegacySnapshotEntry {
  const metadata = lstatSync(path, { bigint: true });
  if (metadata.isSymbolicLink() || (type === 'DIRECTORY' ? !metadata.isDirectory() : !metadata.isFile())) {
    throw invalid(`${name} has an unsupported type`);
  }
  const expectedMode = type === 'DIRECTORY' ? 0o700 : 0o600;
  if (process.platform !== 'win32' && Number(metadata.mode & 0o7777n) !== expectedMode) {
    throw invalid(`${name} is not owner-only`);
  }
  const bounded = type === 'REGULAR_FILE'
    ? hashBoundedRegularFile(path, name === REQUIRED_DATABASE ? 2 * 1024 ** 3 : MAX_CONTROL_FILE_BYTES)
    : { bytes: null, sha256: null };
  return Object.freeze({
    name, path, type, ...bounded,
    deviceIdDecimal: metadata.dev.toString(),
    inodeDecimal: metadata.ino.toString(),
  });
}

/** Freezes the exact legacy top-level denominator before any E root may be created. */
export function classifyLegacyInstallationRoot(
  requestedRoot: string,
  options: { readonly permitOwnedLifecycleRoots?: boolean | undefined } = {},
): LegacyInstallationSnapshot | null {
  try { lstatSync(resolve(requestedRoot)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const root = realpathSync.native(resolve(requestedRoot));
  const rootMetadata = lstatSync(root, { bigint: true });
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()
    || (process.platform !== 'win32' && Number(rootMetadata.mode & 0o7777n) !== 0o700)) {
    throw invalid('requested legacy root is not one owner-only direct directory');
  }
  const names = readdirSync(root).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (names.length === 0) return null;
  if (names.length > MAX_TOP_LEVEL_ENTRIES || new Set(names).size !== names.length) throw invalid('top-level denominator is oversized or duplicated');
  const entries: LegacySnapshotEntry[] = [];
  for (const name of names) {
    if (name === LEGACY_ADOPTION_FENCE_FILENAME) {
      if (options.permitOwnedLifecycleRoots !== true) throw invalid('legacy adoption fence exists without a durable lifecycle operation');
      describe(join(root, name), name, 'REGULAR_FILE');
      continue;
    }
    if (name === 'control' || name === 'generations' || name === 'managed') {
      if (options.permitOwnedLifecycleRoots !== true) throw invalid(`new lifecycle root ${name} already exists`);
      describe(join(root, name), name, 'DIRECTORY');
      continue;
    }
    if (FORBIDDEN_TRANSIENTS.has(name) || name.startsWith('.sapilume-snapshot-')
      || name.startsWith('.sapilume-restore-') || name.startsWith('.sapilume-export-')) {
      throw invalid(`transient ${name} must be settled by its canonical owner first`);
    }
    const path = join(root, name);
    if (name === REQUIRED_DATABASE || CONTROL_FILES.has(name)) entries.push(describe(path, name, 'REGULAR_FILE'));
    else if (DIRECTORY_ENTRIES.has(name) || LOCK_DIRECTORIES.has(name)) entries.push(describe(path, name, 'DIRECTORY'));
    else throw invalid(`foreign top-level entry ${name}`);
  }
  const database = entries.find(({ name }) => name === REQUIRED_DATABASE);
  if (database === undefined) throw invalid('non-empty legacy root has no canonical sapilume.db');
  const after = lstatSync(root, { bigint: true });
  const reopenedNames = readdirSync(root).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (after.dev !== rootMetadata.dev || after.ino !== rootMetadata.ino
    || JSON.stringify(reopenedNames) !== JSON.stringify(names)) {
    throw invalid('legacy root changed during classification');
  }
  return Object.freeze({
    root,
    rootIdentity: rootIdentityV1(root, invalid, process.platform === 'win32' ? 'win32' : 'darwin'),
    database,
    entries: Object.freeze(entries),
  });
}
