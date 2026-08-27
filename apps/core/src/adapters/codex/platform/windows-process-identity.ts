import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { ProcessStartMarkerProbeFailed, type ProcessStartMarkerProbe } from '../codex-session-end-watcher.js';

const WINDOWS_PID_MAX = 0xffff_ffff;

export class WindowsProcessStartMarkerProbe implements ProcessStartMarkerProbe {
  readStartMarkers(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
    const requested = [...new Set(pids)];
    if (requested.length === 0) return Promise.resolve(new Map());
    if (requested.some((pid) => !Number.isInteger(pid) || pid < 2 || pid > WINDOWS_PID_MAX)) {
      return Promise.reject(new ProcessStartMarkerProbeFailed('invalid process id'));
    }
    try {
      const markers = new Map<number, string>();
      for (const pid of requested) {
        const marker = secureNativeFiles.windowsProcessIdentity(pid);
        if (marker !== null) markers.set(pid, marker);
      }
      return Promise.resolve(markers);
    } catch (error) {
      return Promise.reject(new ProcessStartMarkerProbeFailed(error));
    }
  }
}
