import { AGENT_CONNECTOR_CONTRACT_VERSION, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import type { CodexSessionEndWatchRequest } from '@sapilume/contracts/codex-connector-extension-contract';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import { registerAgentConnectorRoutes } from '../loopback-http/agent-connector-routes.js';
import { type ProcessStartMarkerProbe, SessionEndWatcher } from './codex-session-end-watcher.js';

const watchers = new Set<SessionEndWatcher>();
const releases: Array<() => void> = [];

afterEach(async () => {
  if (process.platform !== 'win32') return;
  for (const release of releases.splice(0)) release();
  const closing = [...watchers].map((watcher) => watcher.close());
  watchers.clear();
  const settled = await Promise.allSettled(closing);
  const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason);
  if (failures.length > 0) throw new AggregateError(failures, 'session-end watcher fixture cleanup failed');
});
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
const CODEX_CAPABILITY_FINGERPRINT = agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' });

function sharedSessionEndServer(watcher: SessionEndWatcher, sessionEnded: AgentConnectorPort['sessionEnded']) {
  const app = Fastify();
  const connector = { sessionEnded } as AgentConnectorPort;
  registerAgentConnectorRoutes({
    app,
    options: {
      connectorBootstrapCredential: 'bootstrap-secret',
      connectorFor: (agentType) => (agentType === 'codex' ? connector : null),
      retireSessionObservation: (request) => watcher.cancel(request),
    },
    requestSignal: () => new AbortController().signal,
    sendError: (reply: FastifyReply, statusCode, code) => reply.code(statusCode).send({ error: { code } }),
  });
  return app;
}

async function reportSharedSessionEnd(app: FastifyInstance, nativeSessionId: string) {
  return app.inject({
    method: 'POST',
    url: '/internal/v2/connector/session-ended',
    headers: {
      'x-sapilume-contract-version': String(AGENT_CONNECTOR_CONTRACT_VERSION),
      'x-sapilume-connector-bootstrap': 'bootstrap-secret',
    },
    payload: {
      agentType: 'codex',
      surfaceId: 'tui',
      connectorInstallationId: REQUEST.connectorInstallationId,
      capabilityFingerprint: CODEX_CAPABILITY_FINGERPRINT,
      nativeSessionId,
      reason: 'session_end',
    },
  });
}

function harness() {
  const probe = new FakeProbe();
  probe.markers.set(123, 'start-a');
  const ended: Array<{ connectorInstallationId: string; nativeSessionId: string; reason: string }> = [];
  const watcher = new SessionEndWatcher(probe, 10_000, 2, (request) => {
    ended.push(request);
  });
  if (process.platform === 'win32') watchers.add(watcher);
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

  it('retires only the exact same-PID watch through the real shared SessionEnd route', async () => {
    const { probe, ended, watcher } = harness();
    const second = { ...REQUEST, nativeSessionId: 'session-2' };
    await watcher.register(REQUEST);
    await watcher.register(second);
    const openSessions = new Set([REQUEST.nativeSessionId]);
    let closeMutations = 0;
    const app = sharedSessionEndServer(watcher, (request) => {
      const closed = openSessions.delete(request.nativeSessionId);
      if (closed) closeMutations += 1;
      return {
        contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
        outcome: closed ? 'ENDED' : 'NO_OPEN_TURN',
      };
    });
    try {
      const first = await reportSharedSessionEnd(app, REQUEST.nativeSessionId);
      const duplicate = await reportSharedSessionEnd(app, REQUEST.nativeSessionId);
      expect(first.json()).toMatchObject({ outcome: 'ENDED' });
      expect(duplicate.json()).toMatchObject({ outcome: 'NO_OPEN_TURN' });
      expect(closeMutations).toBe(1);

      probe.calls.length = 0;
      probe.markers.delete(REQUEST.hostProcess.pid);
      await watcher.pollNow();
      expect(probe.calls).toEqual([[REQUEST.hostProcess.pid]]);
      expect(ended).toEqual([
        {
          connectorInstallationId: REQUEST.connectorInstallationId,
          nativeSessionId: second.nativeSessionId,
          reason: 'codex_host_process_exited',
        },
      ]);
      await watcher.pollNow();
      expect(ended).toHaveLength(1);
    } finally {
      if (process.platform === 'win32') {
        try {
          await app.close();
        } finally {
          await watcher.close();
        }
      } else {
        await app.close();
        await watcher.close();
      }
    }
  });

  it('waits for an in-flight host-exit settlement and keeps duplicate cancellation idempotent', async () => {
    const probe = new FakeProbe();
    probe.markers.set(REQUEST.hostProcess.pid, REQUEST.hostProcess.startedAt);
    const ended: Array<{ connectorInstallationId: string; nativeSessionId: string; reason: string }> = [];
    let releaseHostExit!: () => void;
    const hostExitReleased = new Promise<void>((resolve) => {
      releaseHostExit = resolve;
      if (process.platform === 'win32') releases.push(resolve);
    });
    const watcher = new SessionEndWatcher(probe, 10_000, 2, async (request) => {
      ended.push(request);
      await hostExitReleased;
    });
    if (process.platform === 'win32') watchers.add(watcher);
    await watcher.register(REQUEST);
    probe.markers.delete(REQUEST.hostProcess.pid);
    const polling = watcher.pollNow();
    void polling.catch(() => undefined);
    await vi.waitFor(() => expect(ended).toHaveLength(1));

    let cancelSettled = false;
    const cancelling = watcher.cancel(REQUEST).then(() => {
      cancelSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cancelSettled).toBe(false);
    releaseHostExit();
    await Promise.all([polling, cancelling]);

    expect(cancelSettled).toBe(true);
    expect(ended).toHaveLength(1);
    await expect(watcher.cancel(REQUEST)).resolves.toBeUndefined();
    expect(ended).toHaveLength(1);
    await watcher.close();
  });

  it('contains recovery and error-reporter failures while cancellation still settles', async () => {
    const probe = new FakeProbe();
    probe.markers.set(REQUEST.hostProcess.pid, REQUEST.hostProcess.startedAt);
    let errorReports = 0;
    let recoveries = 0;
    const watcher = new SessionEndWatcher(
      probe,
      10_000,
      2,
      () => undefined,
      () => {
        errorReports += 1;
        throw new Error('report failed');
      },
      () => {
        recoveries += 1;
        throw new Error('recovery failed');
      },
    );
    if (process.platform === 'win32') watchers.add(watcher);
    await watcher.register(REQUEST);
    probe.failure = new Error('probe failed');
    await watcher.pollNow();

    await expect(watcher.cancel(REQUEST)).resolves.toBeUndefined();
    expect(errorReports).toBe(2);
    expect(recoveries).toBe(1);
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
    if (process.platform === 'win32') watchers.add(watcher);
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
    if (process.platform === 'win32') watchers.add(watcher);
    await watcher.register(REQUEST);
    probe.failure = new Error('probe failed');
    await watcher.pollNow();

    await watcher.cancel(REQUEST);

    expect(reported).toHaveLength(1);
    expect(recoveries).toBe(1);
    await watcher.close();
  });
});
