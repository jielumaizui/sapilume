import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CoreServiceController } from '@sapilume/agent-connector-bridge/core-service';
import { assertCapabilityRuntimeQuiescent } from '../adapters/capability-runtime/quickjs-fence.js';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { CoreInstanceLock } from './core-instance-lock.js';
import type { InstallLayout } from './install-layout.js';
import { assertInstallationLifecycleIdle } from './installation-lifecycle-lock.js';
import { InstallationResetRefused } from './installation-reset-errors.js';
import { nativeLockDurability } from './native-lock-durability.js';

const invalid = (detail: string): InstallationResetRefused => new InstallationResetRefused('INSTALLATION_RESET_TARGET_REFUSED', detail);

export interface InstallationResetFile {
  readonly path: string;
  readonly bytes: number;
  readonly mode: number;
  readonly sha256: string;
}

function hashFile(path: string, expected: BigIntStats, chunk: Buffer): string {
  const digest = createHash('sha256');
  const descriptor = openRegularFileNoFollowSync(path);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino ||
      opened.size !== expected.size ||
      opened.mtimeNs !== expected.mtimeNs ||
      opened.ctimeNs !== expected.ctimeNs
    ) {
      throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_BUSY', `file identity changed before hashing: ${path}`);
    }
    for (let position = 0; position < Number(opened.size); ) {
      const bytesRead = readSync(descriptor, chunk, 0, Math.min(chunk.length, Number(opened.size) - position), position);
      if (bytesRead <= 0) throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_BUSY', `file hashing made no progress: ${path}`);
      digest.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    closeSync(descriptor);
  }
  const after = lstatSync(path, { bigint: true });
  if (
    after.dev !== expected.dev ||
    after.ino !== expected.ino ||
    after.size !== expected.size ||
    after.mtimeNs !== expected.mtimeNs ||
    after.ctimeNs !== expected.ctimeNs
  ) {
    throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_BUSY', `file identity changed during hashing: ${path}`);
  }
  return digest.digest('hex');
}

export function inventory(root: string): readonly InstallationResetFile[] {
  const files: InstallationResetFile[] = [];
  const pending = [root];
  let chunk = Buffer.alloc(0);
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory).sort((left, right) => Buffer.compare(Buffer.from(right), Buffer.from(left)))) {
      if (directory === root && name === '.sapilume-core.lock') continue;
      const path = join(directory, name);
      const metadata = lstatSync(path, { bigint: true });
      if (metadata.isSymbolicLink()) throw invalid(`symlink is not allowed: ${path}`);
      if (metadata.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > 2n * 1024n ** 3n) {
        throw invalid(`unsupported, linked or oversized object: ${path}`);
      }
      const normalized = relative(root, path).split(sep).join('/');
      if (normalized.length === 0 || normalized.startsWith('../') || isAbsolute(normalized)) throw invalid(`path escaped the installation root: ${path}`);
      const required = Math.min(Number(metadata.size), 1024 * 1024);
      if (chunk.length < required) chunk = Buffer.allocUnsafe(2 ** Math.ceil(Math.log2(required)));
      files.push({ path: normalized, bytes: Number(metadata.size), mode: Number(metadata.mode & 0o7777n), sha256: hashFile(path, metadata, chunk) });
    }
  }
  return Object.freeze(files.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path))).map((file) => Object.freeze(file)));
}

export function savedRecoveryPath(dataDir: string, digest: string): string {
  return join(dirname(dataDir), `${basename(dataDir)}.reset-recovery-${digest.slice('sha256:'.length)}`);
}

export function target(
  owners: {
    readonly layout: Pick<InstallLayout, 'dataDir' | 'installationRoot'>;
    readonly defaultDataDir: string;
    readonly launcher: Pick<CoreServiceController, 'serviceKind'>;
  },
  savedDigest?: string,
): string {
  const { dataDir, installationRoot } = owners.layout;
  if (owners.launcher.serviceKind !== 'macos-launch-agent') throw invalid('production reset is supported only by the macOS native owner');
  if (!isAbsolute(dataDir)) throw invalid('target must be one existing absolute directory');
  const metadata = lstatSync(dataDir, { throwIfNoEntry: false });
  if (metadata !== undefined && !metadata.isDirectory()) throw invalid('target must be one direct directory');
  if (metadata === undefined && (savedDigest === undefined || !directDirectory(savedRecoveryPath(dataDir, savedDigest)))) {
    throw invalid('absent target has no recovery directory for the authorized digest');
  }
  const canonical = metadata === undefined ? join(realpathSync.native(dirname(dataDir)), basename(dataDir)) : realpathSync.native(dataDir);
  const defaultPath = resolve(owners.defaultDataDir);
  const expected = existsSync(defaultPath) ? realpathSync.native(defaultPath) : join(realpathSync.native(dirname(defaultPath)), basename(defaultPath));
  if (canonical !== expected || resolve(installationRoot) !== resolve(dataDir) || canonical === '/' || basename(canonical).length === 0) {
    throw invalid('target is not the current-user default installation root');
  }
  return canonical;
}

export function directFile(path: string): boolean {
  try {
    const metadata = lstatSync(path);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function directDirectory(path: string): boolean {
  try {
    const metadata = lstatSync(path);
    return metadata.isDirectory() && !metadata.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function writePlan(path: string, plan: unknown): BigIntStats {
  const bytes = Buffer.from(canonicalJsonScj1(plan, invalid), 'utf8');
  const descriptor = openSync(path, 'wx+', 0o600);
  try {
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.size !== BigInt(bytes.length) || !readPlanBytes(path, descriptor, opened).equals(bytes)) {
      throw new InstallationResetRefused('INSTALLATION_RESET_EXECUTION_FAILED', 'recovery plan readback differed');
    }
    return opened;
  } finally {
    closeSync(descriptor);
  }
}

export function readPlanBytes(path: string, fd: number, opened: BigIntStats): Buffer {
  const bytes = Buffer.alloc(Number(opened.size));
  for (let offset = 0; offset < bytes.length; ) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (count === 0) throw invalid('saved reset plan was truncated');
    offset += count;
  }
  const current = lstatSync(path, { bigint: true });
  if (current.dev !== opened.dev || current.ino !== opened.ino || current.size !== opened.size || current.ctimeNs !== opened.ctimeNs) {
    throw invalid('saved reset plan changed while reading');
  }
  return bytes;
}

export function assertEmptyPublishedRoot(path: string, expected: { readonly dev: bigint; readonly ino: bigint }): void {
  const current = nativeLockDurability.describeDirectory(path, true);
  if (current.dev !== expected.dev || current.ino !== expected.ino || nativeLockDurability.ownerOnlyDirectoryEntries(path, 1).length !== 0) {
    throw invalid('published fresh-install root identity or contents changed');
  }
}

export function assertResetWritersIdle(lock: CoreInstanceLock): void {
  assertInstallationLifecycleIdle(lock, nativeLockDurability);
  assertCapabilityRuntimeQuiescent(lock.dataDir, nativeLockDurability);
  assertCapabilityRuntimeQuiescent(join(lock.dataDir, 'control', 'runtime'), nativeLockDurability);
}

export function retireEmptyFilesystemOnlyStage(plan: { readonly stagingDirectory: string }, parent: { readonly dev: bigint; readonly ino: bigint }): void {
  // Filesystem-only recovery without a staging inode may retire only an empty residue;
  // exclusively create the authorized default name without replacing any arrival.
  if (lstatSync(plan.stagingDirectory, { throwIfNoEntry: false }) !== undefined) {
    const stage = nativeLockDurability.describeDirectory(plan.stagingDirectory, true);
    assertEmptyPublishedRoot(plan.stagingDirectory, stage);
    nativeLockDurability.removeOwnerOnlyDirectory(stage.path, stage.dev, stage.ino, parent.dev, parent.ino);
  }
}
