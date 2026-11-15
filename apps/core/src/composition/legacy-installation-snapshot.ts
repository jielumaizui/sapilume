import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CAPABILITY_RUNTIME_FENCE_FILENAME } from '../adapters/capability-runtime/quickjs-fence.js';
import { hashBoundedRegularFileNoFollow } from './bounded-file-digest.js';
import { type RootIdentityV1, rootIdentityV1 } from './fs-target-discipline.js';
import { LEGACY_ADOPTION_FENCE_FILENAME } from './legacy-adoption-fence.js';

const MAX_CONTROL_FILE_BYTES = 1024 * 1024;
const MAX_TOP_LEVEL_ENTRIES = 32;
const REQUIRED_DATABASE = 'sapilume.db';
const maximumFileBytes = (name: string): number =>
  name === REQUIRED_DATABASE ? 2 * 1024 ** 3 : name === CAPABILITY_RUNTIME_FENCE_FILENAME ? 0 : MAX_CONTROL_FILE_BYTES;
const DIRECTORY_ENTRIES = new Set(['backups', 'exports', 'codex-marketplace', 'logs']);
const CONTROL_FILES = new Set(['installation.identity.json', 'external-change-inventory.json', 'control-center.runtime.json', 'platform-diagnostics.jsonl']);
const LOCK_DIRECTORIES = new Set(['.sapilume-core.lock', '.sapilume-installer.lock']);
const DATABASE_TRANSIENTS = new Set(['sapilume.db-wal', 'sapilume.db-shm']);
const FORBIDDEN_TRANSIENTS = new Set([
  'sapilume.db-journal',
  'sapilume.db.pre-restore',
  'sapilume.db.pre-restore-committed',
  'sapilume.db.pre-restore-committed-wal',
  'sapilume.db.pre-restore-committed-shm',
  'sapilume.db.pre-restore-committed-journal',
  'uninstall.in-progress',
  '.sapilume-portable-scratch',
  'office-parse-staging',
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

export interface LegacyPermissionRepair {
  readonly path: string;
  readonly type: 'DIRECTORY' | 'REGULAR_FILE';
  readonly observedMode: number;
  readonly targetMode: number;
  readonly deviceIdDecimal: string;
  readonly inodeDecimal: string;
}

export interface LegacyLifecyclePrecursor {
  readonly controlRoot: LegacySnapshotEntry;
  readonly runtimeRoot: LegacySnapshotEntry;
  readonly diagnostics: LegacySnapshotEntry | null;
}

export interface LegacyInstallationSnapshot {
  readonly root: string;
  readonly rootIdentity: RootIdentityV1;
  readonly database: LegacySnapshotEntry;
  readonly databaseTransients: readonly LegacyDatabaseTransient[];
  readonly entries: readonly LegacySnapshotEntry[];
  readonly permissionRepairs: readonly LegacyPermissionRepair[];
  readonly lifecyclePrecursor: LegacyLifecyclePrecursor | null;
}

export interface LegacyDatabaseTransient {
  readonly name: 'sapilume.db-wal' | 'sapilume.db-shm';
  readonly path: string;
  readonly bytes: number;
  readonly deviceIdDecimal: string;
  readonly inodeDecimal: string;
}

function describeDatabaseTransient(path: string, name: LegacyDatabaseTransient['name']): LegacyDatabaseTransient {
  const metadata = lstatSync(path, { bigint: true });
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink !== 1n) {
    throw invalid(`${name} has an unsupported type`);
  }
  const mode = Number(metadata.mode & 0o7777n);
  if (process.platform !== 'win32' && mode !== 0o600 && mode !== 0o644) {
    throw invalid(`${name} is not one historical owner-write transient`);
  }
  const bytes = Number(metadata.size);
  const maximumBytes = name === 'sapilume.db-wal' ? 2 * 1024 ** 3 : 64 * 1024 ** 2;
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maximumBytes) {
    throw invalid(`${name} exceeds the bounded SQLite transient denominator`);
  }
  return Object.freeze({
    name,
    path,
    bytes,
    deviceIdDecimal: metadata.dev.toString(),
    inodeDecimal: metadata.ino.toString(),
  });
}

function setPermission(repair: LegacyPermissionRepair, fromMode: number, toMode: number): boolean {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (repair.type === 'DIRECTORY' ? constants.O_DIRECTORY : 0);
  const descriptor = openSync(repair.path, flags);
  try {
    const before = fstatSync(descriptor, { bigint: true });
    if (
      before.dev.toString() !== repair.deviceIdDecimal ||
      before.ino.toString() !== repair.inodeDecimal ||
      (repair.type === 'DIRECTORY' ? !before.isDirectory() : !before.isFile())
    ) {
      throw invalid(`permission repair identity changed for ${repair.path}`);
    }
    const currentMode = Number(before.mode & 0o7777n);
    if (currentMode === toMode) return false;
    if (currentMode !== fromMode) throw invalid(`permission repair mode changed for ${repair.path}`);
    fchmodSync(descriptor, toMode);
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || Number(after.mode & 0o7777n) !== toMode) {
      throw invalid(`permission repair did not attest for ${repair.path}`);
    }
    return true;
  } finally {
    closeSync(descriptor);
  }
}

/** Narrows only the identity-pinned historical 0755/0644 objects frozen by this owner. */
export function applyLegacyPermissionRepairs(snapshot: LegacyInstallationSnapshot): void {
  const applied: LegacyPermissionRepair[] = [];
  try {
    for (const repair of snapshot.permissionRepairs) {
      if (setPermission(repair, repair.observedMode, repair.targetMode)) applied.push(repair);
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const repair of applied.reverse()) {
      try {
        setPermission(repair, repair.targetMode, repair.observedMode);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) throw new AggregateError([error, ...rollbackErrors], 'legacy permission repair and rollback both failed');
    throw error;
  }
}

/** Restores the exact pre-adoption modes when failure occurs before any external effect mutation. */
export function restoreLegacyPermissionRepairs(snapshot: LegacyInstallationSnapshot): void {
  const failures: unknown[] = [];
  for (const repair of [...snapshot.permissionRepairs].reverse()) {
    try {
      setPermission(repair, repair.targetMode, repair.observedMode);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'legacy permission rollback failed');
}

export function verifyLegacySnapshotEntry(entry: LegacySnapshotEntry): void {
  const metadata = lstatSync(entry.path, { bigint: true });
  if (
    metadata.dev.toString() !== entry.deviceIdDecimal ||
    metadata.ino.toString() !== entry.inodeDecimal ||
    (entry.type === 'DIRECTORY' ? !metadata.isDirectory() : !metadata.isFile()) ||
    metadata.isSymbolicLink()
  ) {
    throw invalid(`${entry.name} identity changed after classification`);
  }
  if (entry.type === 'REGULAR_FILE') {
    const reopened = hashBoundedRegularFileNoFollow(entry.path, maximumFileBytes(entry.name), invalid);
    if (reopened.bytes !== entry.bytes || reopened.sha256 !== entry.sha256) throw invalid(`${entry.name} content changed after classification`);
  }
}

function describe(
  path: string,
  name: string,
  type: 'DIRECTORY' | 'REGULAR_FILE',
  permissionRepairs?: LegacyPermissionRepair[],
  historicalMode?: number,
): LegacySnapshotEntry {
  const metadata = lstatSync(path, { bigint: true });
  if (metadata.isSymbolicLink() || (type === 'DIRECTORY' ? !metadata.isDirectory() : !metadata.isFile())) {
    throw invalid(`${name} has an unsupported type`);
  }
  const expectedMode = type === 'DIRECTORY' ? 0o700 : 0o600;
  const observedMode = Number(metadata.mode & 0o7777n);
  if (process.platform !== 'win32' && observedMode !== expectedMode) {
    if (historicalMode === undefined || observedMode !== historicalMode || permissionRepairs === undefined) {
      throw invalid(`${name} is not owner-only`);
    }
    permissionRepairs.push(
      Object.freeze({
        path,
        type,
        observedMode,
        targetMode: expectedMode,
        deviceIdDecimal: metadata.dev.toString(),
        inodeDecimal: metadata.ino.toString(),
      }),
    );
  }
  const bounded = type === 'REGULAR_FILE' ? hashBoundedRegularFileNoFollow(path, maximumFileBytes(name), invalid) : { bytes: null, sha256: null };
  return Object.freeze({
    name,
    path,
    type,
    ...bounded,
    deviceIdDecimal: metadata.dev.toString(),
    inodeDecimal: metadata.ino.toString(),
  });
}

function describeLifecyclePrecursor(path: string): LegacyLifecyclePrecursor {
  const controlRoot = describe(path, 'control', 'DIRECTORY');
  const controlNames = readdirSync(path);
  if (controlNames.length !== 1 || controlNames[0] !== 'runtime') throw invalid('new lifecycle root control already exists with a foreign entry');
  const runtimePath = join(path, 'runtime');
  const runtimeRoot = describe(runtimePath, 'control/runtime', 'DIRECTORY');
  const runtimeNames = readdirSync(runtimePath);
  if (runtimeNames.length > 1 || (runtimeNames.length === 1 && runtimeNames[0] !== 'platform-diagnostics.jsonl')) {
    throw invalid('new lifecycle root control already exists with a foreign runtime entry');
  }
  const diagnostics =
    runtimeNames.length === 0 ? null : describe(join(runtimePath, 'platform-diagnostics.jsonl'), 'control/runtime/platform-diagnostics.jsonl', 'REGULAR_FILE');
  return Object.freeze({ controlRoot, runtimeRoot, diagnostics });
}

/** Freezes the exact legacy top-level denominator before any E root may be created. */
export function classifyLegacyInstallationRoot(
  requestedRoot: string,
  options: {
    readonly permitOwnedLifecycleRoots?: boolean | undefined;
    readonly permitDatabaseTransients?: boolean | undefined;
  } = {},
): LegacyInstallationSnapshot | null {
  try {
    lstatSync(resolve(requestedRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const root = realpathSync.native(resolve(requestedRoot));
  const rootMetadata = lstatSync(root, { bigint: true });
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw invalid('requested legacy root is not one owner-only direct directory');
  }
  const permissionRepairs: LegacyPermissionRepair[] = [];
  const rootMode = Number(rootMetadata.mode & 0o7777n);
  if (process.platform !== 'win32' && rootMode !== 0o700) {
    if (rootMode !== 0o755) throw invalid('requested legacy root is not one owner-only direct directory');
    permissionRepairs.push(
      Object.freeze({
        path: root,
        type: 'DIRECTORY',
        observedMode: rootMode,
        targetMode: 0o700,
        deviceIdDecimal: rootMetadata.dev.toString(),
        inodeDecimal: rootMetadata.ino.toString(),
      }),
    );
  }
  const names = readdirSync(root).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (names.length === 0) return null;
  if (names.length > MAX_TOP_LEVEL_ENTRIES || new Set(names).size !== names.length) throw invalid('top-level denominator is oversized or duplicated');
  const entries: LegacySnapshotEntry[] = [];
  const databaseTransients: LegacyDatabaseTransient[] = [];
  let lifecyclePrecursor: LegacyLifecyclePrecursor | null = null;
  for (const name of names) {
    if (name === LEGACY_ADOPTION_FENCE_FILENAME) {
      if (options.permitOwnedLifecycleRoots !== true) throw invalid('legacy adoption fence exists without a durable lifecycle operation');
      describe(join(root, name), name, 'REGULAR_FILE');
      continue;
    }
    if (name === 'control' || name === 'generations' || name === 'managed') {
      if (options.permitOwnedLifecycleRoots !== true) {
        if (name !== 'control') throw invalid(`new lifecycle root ${name} already exists`);
        lifecyclePrecursor = describeLifecyclePrecursor(join(root, name));
      } else {
        describe(join(root, name), name, 'DIRECTORY');
      }
      continue;
    }
    if (DATABASE_TRANSIENTS.has(name)) {
      if (options.permitDatabaseTransients !== true) throw invalid(`transient ${name} must be settled by its canonical owner first`);
      databaseTransients.push(describeDatabaseTransient(join(root, name), name as LegacyDatabaseTransient['name']));
      continue;
    }
    if (
      FORBIDDEN_TRANSIENTS.has(name) ||
      name.startsWith('.sapilume-snapshot-') ||
      name.startsWith('.sapilume-restore-') ||
      name.startsWith('.sapilume-export-')
    ) {
      throw invalid(`transient ${name} must be settled by its canonical owner first`);
    }
    const path = join(root, name);
    if (name === REQUIRED_DATABASE) entries.push(describe(path, name, 'REGULAR_FILE', permissionRepairs, 0o644));
    else if (name === CAPABILITY_RUNTIME_FENCE_FILENAME) entries.push(describe(path, name, 'REGULAR_FILE'));
    else if (CONTROL_FILES.has(name)) entries.push(describe(path, name, 'REGULAR_FILE'));
    else if (DIRECTORY_ENTRIES.has(name)) entries.push(describe(path, name, 'DIRECTORY', permissionRepairs, 0o755));
    else if (LOCK_DIRECTORIES.has(name)) entries.push(describe(path, name, 'DIRECTORY'));
    else throw invalid(`foreign top-level entry ${name}`);
  }
  const database = entries.find(({ name }) => name === REQUIRED_DATABASE);
  if (database === undefined) throw invalid('non-empty legacy root has no canonical sapilume.db');
  const after = lstatSync(root, { bigint: true });
  const reopenedNames = readdirSync(root).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (after.dev !== rootMetadata.dev || after.ino !== rootMetadata.ino || JSON.stringify(reopenedNames) !== JSON.stringify(names)) {
    throw invalid('legacy root changed during classification');
  }
  return Object.freeze({
    root,
    rootIdentity: rootIdentityV1(root, invalid, process.platform === 'win32' ? 'win32' : 'darwin'),
    database,
    databaseTransients: Object.freeze(databaseTransients),
    entries: Object.freeze(entries),
    permissionRepairs: Object.freeze(permissionRepairs),
    lifecyclePrecursor,
  });
}
