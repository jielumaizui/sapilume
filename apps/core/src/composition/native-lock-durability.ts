import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { ProcessDirectoryLockDurability } from './process-directory-lock.js';

/** Native durability adapter for permission-constrained Core/installer processes. */
export const nativeLockDurability: ProcessDirectoryLockDurability = {
  createFileIfMissingOrExact: (path, content) => secureNativeFiles.createFileIfMissingOrExact(path, content),
  lockRegularFile: (path, expectedContent) => secureNativeFiles.lockRegularFile(path, expectedContent),
  syncDirectory: (path) => secureNativeFiles.syncDirectory(path),
  syncRegularFile: (path) => secureNativeFiles.syncRegularFile(path),
  windowsProcessIdentity: (pid) => secureNativeFiles.windowsProcessIdentity(pid),
};
