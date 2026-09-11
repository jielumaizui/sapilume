import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { INSTALLATION_LIFECYCLE_MAX_FILE_BYTES } from './installation-lifecycle-limits.js';
import { encodeStableLauncherStore, readStableLauncherStore, type StableLauncherStoreView } from './stable-launcher-store.js';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

type LauncherControl = InstallationLifecyclePayload['launcherControl'];

export function readStableLauncherStoreFile(path: string): StableLauncherStoreView {
  const metadata = lstatSync(path, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > BigInt(INSTALLATION_LIFECYCLE_MAX_FILE_BYTES)) {
    throw new Error('STABLE_LAUNCHER_STORE_PATH_INVALID');
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let result: StableLauncherStoreView;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.size !== metadata.size) {
      throw new Error('STABLE_LAUNCHER_STORE_IDENTITY_CHANGED');
    }
    const bytes = Buffer.alloc(Number(opened.size));
    for (let offset = 0; offset < bytes.length; ) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read <= 0) throw new Error('STABLE_LAUNCHER_STORE_READ_STALLED');
      offset += read;
    }
    result = readStableLauncherStore(bytes.toString('utf8'));
  } catch (error) {
    return productionResourceCleanupPolicy.rethrow(error, 'stable launcher store read and close failed', [() => closeSync(fd)]);
  }
  closeSync(fd);
  return result;
}

/** Held lifecycle lock makes this checked revision and durable replace one CAS. */
export function writeStableLauncherStoreFile(
  path: string,
  expectedRevision: number,
  nextControl: LauncherControl,
  baton: InstallationLifecycleLockBaton,
): StableLauncherStoreView {
  if (!baton.isHeld() || dirname(path) !== baton.dataDir) {
    throw new Error('STABLE_LAUNCHER_STORE_LOCK_BATON_INVALID');
  }
  const current = readStableLauncherStoreFile(path);
  if (current.launcherControl.storeRevision !== expectedRevision || nextControl.storeRevision !== expectedRevision + 1) {
    throw new Error('STABLE_LAUNCHER_STORE_REVISION_CONFLICT');
  }
  const bytes = Buffer.from(encodeStableLauncherStore(current, nextControl), 'utf8');
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    for (let offset = 0; offset < bytes.length; ) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error('STABLE_LAUNCHER_STORE_WRITE_STALLED');
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (!baton.isHeld()) throw new Error('STABLE_LAUNCHER_STORE_LOCK_BATON_LOST');
    const beforePublish = readStableLauncherStoreFile(path);
    if (beforePublish.launcherControl.storeRevision !== expectedRevision || beforePublish.coordinatorPayloadScj1 !== current.coordinatorPayloadScj1) {
      throw new Error('STABLE_LAUNCHER_STORE_REPLACED_BEFORE_PUBLICATION');
    }
    renameSync(temporary, path);
    baton.syncDirectory(dirname(path));
  } catch (error) {
    return productionResourceCleanupPolicy.rethrow(error, 'stable launcher store publication and cleanup failed', [
      () => {
        if (fd !== null) closeSync(fd);
      },
      () => rmSync(temporary, { force: true }),
    ]);
  }
  const reopened = readStableLauncherStoreFile(path);
  if (reopened.launcherControl.storeRevision !== expectedRevision + 1 || reopened.coordinatorPayloadScj1 !== current.coordinatorPayloadScj1) {
    throw new Error('STABLE_LAUNCHER_STORE_PUBLICATION_INVALID');
  }
  return reopened;
}
