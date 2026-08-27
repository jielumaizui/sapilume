import { describe, expect, it } from 'vitest';
import { ProcessStartMarkerProbeFailed } from '../codex-session-end-watcher.js';
import { WindowsProcessStartMarkerProbe } from './windows-process-identity.js';

describe('Windows Codex process start marker probe', () => {
  it('rejects a non-DWORD process id at the probe boundary', async () => {
    await expect(new WindowsProcessStartMarkerProbe().readStartMarkers([0x1_0000_0000])).rejects.toBeInstanceOf(ProcessStartMarkerProbeFailed);
  });

  it.skipIf(process.platform !== 'win32')('reads the current Windows process identity', async () => {
    const markers = await new WindowsProcessStartMarkerProbe().readStartMarkers([process.pid]);
    expect(markers.get(process.pid)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
