import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { ProcessDirectoryLockDurability } from './process-directory-lock.js';

/** Native durability adapter for permission-constrained Core/installer processes. */
export const nativeLockDurability: ProcessDirectoryLockDurability = {
  syncDirectory: (path) => secureNativeFiles.syncDirectory(path),
  syncRegularFile: (path) => secureNativeFiles.syncRegularFile(path),
  windowsProcessIdentity: (pid) => secureNativeFiles.windowsProcessIdentity(pid),
};
