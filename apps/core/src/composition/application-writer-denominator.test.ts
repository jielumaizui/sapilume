import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { buildSessionEndWatcher } from '../adapters/codex/codex-session-end-observation.js';
import type { ProcessStartMarkerProbe } from '../adapters/codex/codex-session-end-watcher.js';
import { installApplicationAdmissionTransport } from '../adapters/loopback-http/application-admission.js';
import type { CoreStack } from './core-stack.js';
import { OWNER_WORK_LANES, type OwnerWorkClaim, type OwnerWorkLane, type OwnerWorkParticipant } from '../support/durable-work/owner-work-contract.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function holdingParticipant(input: { readonly lane: OwnerWorkLane; readonly entered: () => void; readonly release: Promise<void> }): OwnerWorkParticipant {
  let issued = false;
  const claim: OwnerWorkClaim = {
    ownerId: `denominator-${input.lane.toLowerCase()}`,
    workId: 'work-1',
    claimToken: 'claim-1',
    leaseUntilMs: Number.MAX_SAFE_INTEGER,
    deadlineMs: Number.MAX_SAFE_INTEGER,
  };
  return {
    participantId: claim.ownerId,
    lane: input.lane,
    claimDue: () => {
      if (issued) return [];
      issued = true;
      return [claim];
    },
    renewClaim: () => true,
    async executeClaim(): Promise<void> {
      input.entered();
      await input.release;
    },
    failClaim: () => undefined,
  };
}

describe('application writer denominator', () => {
  it('enters mutation-exclusive only after HTTP and every durable lane have left', async () => {
    const gate = new ApplicationAdmissionGate();
    const app = Fastify();
    const httpRelease = deferred();
    const httpEntered = deferred();
    installApplicationAdmissionTransport({ app, admissionGate: gate });
    app.post('/mutation', async () => {
      httpEntered.resolve();
      await httpRelease.promise;
      return { ok: true };
    });

    const registry = new OwnerWorkRegistry();
    const durableReleases = new Map<OwnerWorkLane, ReturnType<typeof deferred>>();
    const durableEntered = new Map<OwnerWorkLane, ReturnType<typeof deferred>>();
    for (const lane of OWNER_WORK_LANES) {
      const release = deferred();
      const entered = deferred();
      durableReleases.set(lane, release);
      durableEntered.set(lane, entered);
      registry.register(holdingParticipant({ lane, entered: entered.resolve, release: release.promise }));
    }
    const runner = new DurableWorkRunner({
      registry,
      admissionGate: gate,
      lanes: {
        CAPTURE: { claimLimit: 1, concurrency: 1 },
        MODEL: { claimLimit: 1, concurrency: 1 },
        MAINTENANCE: { claimLimit: 1, concurrency: 1 },
      },
      onUnexpectedFailure: () => undefined,
    });

    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('test listener has no TCP address');
      const httpMutation = fetch(`http://127.0.0.1:${address.port}/mutation`, { method: 'POST' });
      await httpEntered.promise;

      const durablePasses = OWNER_WORK_LANES.map((lane) => runner.runDueNow({ lanes: [lane] }));
      await Promise.all(OWNER_WORK_LANES.map((lane) => durableEntered.get(lane)!.promise));

      await gate.enter('portable-cut', 'MUTATION');
      const exclusiveEntered = deferred();
      const exclusiveRelease = deferred();
      const exclusive = gate.runExclusive('portable-cut', 'MUTATION', async () => {
        exclusiveEntered.resolve();
        await exclusiveRelease.promise;
      });
      let lateMutationEntered = false;
      const lateMutation = gate.enter('late-mutation', 'MUTATION').then(() => {
        lateMutationEntered = true;
      });
      await gate.enter('read-during-cut', 'READ');
      gate.leave('read-during-cut');
      await Promise.resolve();
      expect(lateMutationEntered).toBe(false);

      httpRelease.resolve();
      for (const release of durableReleases.values()) release.resolve();
      await Promise.all([httpMutation, ...durablePasses]);
      await exclusiveEntered.promise;
      await Promise.resolve();
      expect(lateMutationEntered).toBe(false);

      exclusiveRelease.resolve();
      await exclusive;
      await lateMutation;
      gate.leave('late-mutation');
      gate.leave('portable-cut');
    } finally {
      await app.close();
    }
  });

  it('routes every production session-observer writer through the one mutation gate', async () => {
    const gate = new ApplicationAdmissionGate();
    const markers = new Map<number, string>();
    let probeFailure: Error | null = null;
    const probe: ProcessStartMarkerProbe = {
      readStartMarkers: async (pids) => {
        if (probeFailure !== null) throw probeFailure;
        return new Map(
          pids.flatMap((pid) => {
            const marker = markers.get(pid);
            return marker === undefined ? [] : [[pid, marker] as const];
          }),
        );
      },
    };
    const sessionEnded = vi.fn();
    const record = vi.fn();
    const open = vi.fn();
    const resolveFor = vi.fn();
    const stack = {
      codexAdapter: { handleExtensionSessionEnded: sessionEnded },
      db: { transaction: <T>(operation: () => T): T => operation() },
      activityLog: { record },
      needsAttention: { open, resolveFor },
    } as unknown as CoreStack;
    const watcher = buildSessionEndWatcher(() => stack, gate);
    (watcher as unknown as { probe: ProcessStartMarkerProbe }).probe = probe;
    const enter = vi.spyOn(gate, 'enter');

    try {
      markers.set(1, 'one');
      await watcher.register({
        connectorInstallationId: 'installation',
        nativeSessionId: 'exit',
        hostProcess: { pid: 1, startedAt: 'one' },
      });
      markers.clear();
      await watcher.pollNow();
      expect(sessionEnded).toHaveBeenCalledOnce();

      markers.set(2, 'two');
      await watcher.register({
        connectorInstallationId: 'installation',
        nativeSessionId: 'error',
        hostProcess: { pid: 2, startedAt: 'two' },
      });
      probeFailure = new Error('probe failed');
      await watcher.pollNow();
      expect(open).toHaveBeenCalledOnce();
      probeFailure = null;
      await watcher.pollNow();
      expect(resolveFor).toHaveBeenCalledOnce();

      expect(enter.mock.calls.filter(([, mode]) => mode === 'MUTATION')).toHaveLength(3);
      expect(record).toHaveBeenCalledTimes(2);
    } finally {
      await watcher.close();
    }
  });
});
