import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';

/** Creates and seals every directory level owned by an immutable artifact entry. */
export function ensureLifecycleOperationArtifactParent(root: string, parentComponents: readonly string[]): string {
  const parentPath = join(root, ...parentComponents);
  if (process.platform === 'win32') {
    for (let depth = 1; depth < parentComponents.length; depth += 1) {
      secureNativeFiles.ensureOwnerOnlyDirectory(join(root, ...parentComponents.slice(0, depth)));
    }
  }
  secureNativeFiles.ensureOwnerOnlyDirectory(parentPath);
  return parentPath;
}
