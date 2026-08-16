import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { PosixProcessStartMarkerProbe } from './posix-process-identity.js';

describe.skipIf(process.platform === 'win32')('POSIX Codex process start marker probe', () => {
  it('reads live PIDs in one batch and omits absent PIDs', async () => {
    const probe = new PosixProcessStartMarkerProbe(1000);
    const occupied = new Set(
      execFileSync('/bin/ps', ['-axo', 'pid='], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .map(Number),
    );
    let absentPid = 99_999;
    while (occupied.has(absentPid)) absentPid -= 1;

    const markers = await probe.readStartMarkers([process.pid, absentPid]);

    expect(markers.get(process.pid)).toMatch(
      /^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/,
    );
    expect(markers.has(absentPid)).toBe(false);
  });
});
