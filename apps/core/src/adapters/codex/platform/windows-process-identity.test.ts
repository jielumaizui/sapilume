import { describe, expect, it } from 'vitest';
import { parseWindowsProcessMarkers, WindowsProcessStartMarkerProbe } from './windows-process-identity.js';

describe('Windows Codex process start marker probe', () => {
  it('parses exact creation-time identities and rejects malformed or duplicate records', () => {
    expect(parseWindowsProcessMarkers(JSON.stringify([{ pid: 123456, startedAt: '2026-08-16T04:00:00.0000000Z' }])).get(123456)).toBe(
      '2026-08-16T04:00:00.0000000Z',
    );
    expect(() => parseWindowsProcessMarkers('{}')).toThrow('WINDOWS_PROCESS_MARKERS_INVALID');
    expect(() =>
      parseWindowsProcessMarkers(
        JSON.stringify([
          { pid: 42, startedAt: 'same' },
          { pid: 42, startedAt: 'same' },
        ]),
      ),
    ).toThrow('WINDOWS_PROCESS_MARKER_DUPLICATE');
    expect(() => parseWindowsProcessMarkers(JSON.stringify([{ pid: 0x1_0000_0000, startedAt: '2026-08-16T04:00:00.0000000Z' }]))).toThrow(
      'WINDOWS_PROCESS_MARKER_INVALID',
    );
  });

  it.skipIf(process.platform !== 'win32')('reads the current Windows process identity', async () => {
    const markers = await new WindowsProcessStartMarkerProbe(5_000).readStartMarkers([process.pid]);
    expect(markers.get(process.pid)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
