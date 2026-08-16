import { describe, expect, it } from 'vitest';
import type { CodexSessionEndWatchRequest } from '@sapilume/contracts/codex-connector-extension-contract';
import { SessionEndWatcher, type ProcessStartMarkerProbe } from './codex-session-end-watcher.js';

class FakeProbe implements ProcessStartMarkerProbe {
  readonly markers = new Map<number, string>();
  readonly calls: number[][] = [];
  failure: Error | null = null;

  readStartMarkers(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
    this.calls.push([...pids]);
    if (this.failure !== null) return Promise.reject(this.failure);
    return Promise.resolve(
      new Map(
        pids.flatMap((pid) => {
          const marker = this.markers.get(pid);
          return marker === undefined ? [] : [[pid, marker] as const];
        }),
      ),
    );
  }
}

const REQUEST: CodexSessionEndWatchRequest = {
  connectorInstallationId: 'installation-1',
  nativeSessionId: 'session-1',
  hostProcess: { pid: 123, startedAt: 'start-a' },
};

function harness() {
  const probe = new FakeProbe();
  probe.markers.set(123, 'start-a');
  const ended: Array<{ connectorInstallationId: string; nativeSessionId: string; reason: string }> = [];
  const watcher = new SessionEndWatcher(probe, 10_000, 2, (request) => {
    ended.push(request);
  });
  return { probe, ended, watcher };
}

describe('SessionEndWatcher', () => {
  it('coalesces repeated Stop observations and closes only after exact host exit', async () => {
    const { probe, ended, watcher } = harness();

    await expect(watcher.register(REQUEST)).resolves.toMatchObject({ outcome: 'WATCHING' });
    await expect(watcher.register(REQUEST)).resolves.toMatchObject({ outcome: 'ALREADY_WATCHING' });
    await watcher.pollNow();
    expect(ended).toHaveLength(0);

    probe.markers.delete(123);
    await watcher.pollNow();
    expect(ended).toEqual([
      {
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        reason: 'codex_host_process_exited',
      },
    ]);
    await watcher.pollNow();
    expect(ended).toHaveLength(1);
    await watcher.close();
  });

  it('lets real SessionEnd cancel the process fallback', async () => {
    const { probe, ended, watcher } = harness();
    await watcher.register(REQUEST);

    await watcher.cancel(REQUEST);
    probe.markers.delete(123);
    await watcher.pollNow();

    expect(ended).toHaveLength(0);
    await watcher.close();
  });

  it('replaces a stale host identity when a later Stop proves a new host', async () => {
    const { probe, ended, watcher } = harness();
    await watcher.register(REQUEST);
    probe.markers.set(456, 'start-b');
    const replacement: CodexSessionEndWatchRequest = {
      ...REQUEST,
      hostProcess: { pid: 456, startedAt: 'start-b' },
    };

    await expect(watcher.register(replacement)).resolves.toMatchObject({
      outcome: 'WATCH_REPLACED',
    });
    probe.markers.delete(123);
    await watcher.pollNow();
    expect(ended).toHaveLength(0);
    probe.markers.delete(456);
    await watcher.pollNow();
    expect(ended).toHaveLength(1);
    await watcher.close();
  });

  it('reads every watched PID in one bounded platform batch', async () => {
    const { probe, watcher } = harness();
    probe.markers.set(456, 'start-b');
    await watcher.register(REQUEST);
    await watcher.register({
      ...REQUEST,
      nativeSessionId: 'session-2',
      hostProcess: { pid: 456, startedAt: 'start-b' },
    });
    probe.calls.length = 0;

    await watcher.pollNow();

    expect(probe.calls).toEqual([[123, 456]]);
    await watcher.close();
  });

  it('bounds distinct sessions without rejecting an idempotent refresh', async () => {
    const { probe, watcher } = harness();
    probe.markers.set(456, 'start-b');
    probe.markers.set(789, 'start-c');
    await watcher.register(REQUEST);
    await watcher.register({
      ...REQUEST,
      nativeSessionId: 'session-2',
      hostProcess: { pid: 456, startedAt: 'start-b' },
    });

    await expect(watcher.register(REQUEST)).resolves.toMatchObject({
      outcome: 'ALREADY_WATCHING',
    });
    await expect(
      watcher.register({
        ...REQUEST,
        nativeSessionId: 'session-3',
        hostProcess: { pid: 789, startedAt: 'start-c' },
      }),
    ).rejects.toMatchObject({ code: 'SESSION_END_WATCH_CAPACITY_EXCEEDED' });
    await watcher.close();
  });

  it('reports an already-exited host so the guarded route can close it in its own lease', async () => {
    const { probe, ended, watcher } = harness();
    probe.markers.delete(123);

    await expect(watcher.register(REQUEST)).resolves.toMatchObject({ outcome: 'ENDED' });
    expect(ended).toHaveLength(0);
    await watcher.close();
  });

  it('ends error deduplication after a fully successful poll so a later recurrence is visible', async () => {
    const probe = new FakeProbe();
    probe.markers.set(123, 'start-a');
    const reported: string[] = [];
    let recoveries = 0;
    const activeErrorCodes = new Set<string>();
    const watcher = new SessionEndWatcher(
      probe,
      10_000,
      2,
      () => undefined,
      (error) => {
        const code = error instanceof Error ? error.message : String(error);
        if (!activeErrorCodes.has(code)) reported.push(code);
        activeErrorCodes.add(code);
      },
      () => {
        activeErrorCodes.clear();
        recoveries += 1;
      },
    );
    await watcher.register(REQUEST);

    probe.failure = new Error('probe failed');
    await watcher.pollNow();
    await watcher.pollNow();
    expect(reported).toEqual(['probe failed']);

    probe.failure = null;
    await watcher.pollNow();
    await watcher.pollNow();
    expect(recoveries).toBe(1);

    probe.failure = new Error('probe failed');
    await watcher.pollNow();
    expect(reported).toEqual(['probe failed', 'probe failed']);
    await watcher.close();
  });

  it('ends a failure episode when real SessionEnd removes the final affected watch', async () => {
    const probe = new FakeProbe();
    probe.markers.set(123, 'start-a');
    const reported: unknown[] = [];
    let recoveries = 0;
    const watcher = new SessionEndWatcher(
      probe,
      10_000,
      2,
      () => undefined,
      (error) => {
        reported.push(error);
      },
      () => {
        recoveries += 1;
      },
    );
    await watcher.register(REQUEST);
    probe.failure = new Error('probe failed');
    await watcher.pollNow();

    await watcher.cancel(REQUEST);

    expect(reported).toHaveLength(1);
    expect(recoveries).toBe(1);
    await watcher.close();
  });
});
