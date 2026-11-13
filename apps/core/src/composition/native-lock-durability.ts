import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { ProcessDirectoryLockDurability } from './process-directory-lock.js';

/** Native durability adapter for permission-constrained Core/installer processes. */
export const nativeLockDurability: ProcessDirectoryLockDurability = {
  acquireProcessFence: (path) => secureNativeFiles.acquireProcessFence(path),
  createFileIfMissingOrExact: (path, content, ...parentIdentity) => secureNativeFiles.createFileIfMissingOrExact(path, content, ...parentIdentity),
  lockRegularFile: (path, expectedContent) => secureNativeFiles.lockRegularFile(path, expectedContent),
  syncDirectory: (path) => secureNativeFiles.syncDirectory(path),
  syncRegularFile: (path) => secureNativeFiles.syncRegularFile(path),
  describeDirectory: (...args) => secureNativeFiles.describeDirectory(...args),
  describeOwnerOnlyRegularFile: (...args) => secureNativeFiles.describeOwnerOnlyRegularFile(...args),
  openOwnerOnlyRegularFile: (...args) => secureNativeFiles.openOwnerOnlyRegularFile(...args),
  ownerOnlyDirectoryEntries: (...args) => secureNativeFiles.ownerOnlyDirectoryEntries(...args),
  removeOwnerOnlyArtifactRegularFile: (...args) => secureNativeFiles.removeOwnerOnlyArtifactRegularFile(...args),
  removeOwnerOnlyDirectory: (...args) => secureNativeFiles.removeOwnerOnlyDirectory(...args),
  createOwnerOnlyDirectory: (...args) => secureNativeFiles.createOwnerOnlyDirectory(...args),
  createOwnerOnlyRegularFile: (...args) => secureNativeFiles.createOwnerOnlyRegularFile(...args),
  windowsProcessIdentity: (pid) => secureNativeFiles.windowsProcessIdentity(pid),
};
