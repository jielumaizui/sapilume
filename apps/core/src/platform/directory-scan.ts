import { join } from 'node:path';
import { type NativeDirectoryScanHandle, secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';

/** One no-follow directory handle. The path is diagnostic; child I/O uses the handle. */
export interface DirectoryScanHandle {
  readonly path: string;
  readonly native: NativeDirectoryScanHandle;
}

export const directoryScan = {
  open(path: string, dev: string, ino: string, parent?: DirectoryScanHandle): DirectoryScanHandle {
    return {
      path: parent === undefined ? path : join(parent.path, path),
      native:
        parent === undefined
          ? secureNativeFiles.openDirectoryScan(path, BigInt(dev), BigInt(ino))
          : secureNativeFiles.openDirectoryScan(path, BigInt(dev), BigInt(ino), parent.native),
    };
  },
  close(handle: DirectoryScanHandle): void {
    secureNativeFiles.closeDirectoryScan(handle.native);
  },
  page(handle: DirectoryScanHandle): readonly (string | Buffer)[] | null {
    return secureNativeFiles.readDirectoryScanPage(handle.native);
  },
  stat(handle: DirectoryScanHandle, leaf: string) {
    return secureNativeFiles.statDirectoryScanEntry(handle.native, leaf);
  },
  watch(root: DirectoryScanHandle, handle: DirectoryScanHandle): void {
    if (process.platform === 'darwin') secureNativeFiles.watchDirectoryScan(root.native, handle.native);
  },
  sawChange(root: DirectoryScanHandle): boolean {
    return process.platform === 'darwin' && secureNativeFiles.directoryScanSawChange(root.native);
  },
  changeTime(handle: DirectoryScanHandle): bigint {
    return secureNativeFiles.directoryScanChangeTime(handle.native);
  },
  generation(handle: DirectoryScanHandle): number | null {
    return secureNativeFiles.directoryScanGeneration(handle.native);
  },
  smbMount(handle: DirectoryScanHandle) {
    return secureNativeFiles.directoryScanSmbMount(handle.native);
  },
};
