import { execFile } from 'node:child_process';
import { canonicalProcessStartMarker } from '@sapilume/contracts/connector-contract';
import type { ProcessStartMarkerProbe } from '../support/session-end-watcher.js';

export class ProcessStartMarkerProbeFailed extends Error {
  readonly code = 'PROCESS_START_MARKER_PROBE_FAILED';

  constructor(cause: unknown) {
    super('the Codex host process start marker could not be read', { cause });
    this.name = 'ProcessStartMarkerProbeFailed';
  }
}

export class MacosProcessStartMarkerProbe implements ProcessStartMarkerProbe {
  constructor(private readonly timeoutMs: number) {}

  readStartMarkers(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
    if (pids.length === 0) return Promise.resolve(new Map());
    return new Promise((resolve, reject) => {
      execFile(
        '/bin/ps',
        ['-o', 'pid=', '-o', 'lstart=', '-p', [...new Set(pids)].join(',')],
        { timeout: this.timeoutMs },
        (error, stdout) => {
          if (error !== null) {
            const code = (error as { code?: string | number }).code;
            if (code === 1 || code === '1') {
              resolve(new Map());
              return;
            }
            reject(new ProcessStartMarkerProbeFailed(error));
            return;
          }
          const markers = new Map<number, string>();
          for (const line of stdout.split('\n')) {
            const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
            if (match === null) continue;
            const pid = Number(match[1]);
            const marker = canonicalProcessStartMarker(match[2] ?? '');
            if (Number.isInteger(pid) && marker.length > 0) markers.set(pid, marker);
          }
          resolve(markers);
        },
      );
    });
  }
}
