import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnerWorkClaim, OwnerWorkLane, OwnerWorkParticipant } from './owner-work-contract.js';
import { OwnerWorkRegistry } from './owner-work-registry.js';
import { DurableWorkRunner } from './durable-work-runner.js';
import { ApplicationAdmissionGate } from '../request-quiescence.js';

const lanes = {
  CAPTURE: { claimLimit: 100, concurrency: 1 },
  MODEL: { claimLimit: 1, concurrency: 1 },
  MAINTENANCE: { claimLimit: 16, concurrency: 1 },
} as const;

function claim(ownerId: string, workId: string): OwnerWorkClaim {
  return {
    ownerId,
    workId,
    claimToken: `claim-${workId}`,
    leaseUntilMs: 10,
    deadlineMs: 10,
  };
}

function createRunner(
  participants: readonly OwnerWorkParticipant[],
  onUnexpectedFailure: (lane: OwnerWorkLane, errorCode: string) => void = () => undefined,
): DurableWorkRunner {
  const registry = new OwnerWorkRegistry();
  for (const participant of participants) registry.register(participant);
  return new DurableWorkRunner({
    registry,
    admissionGate: new ApplicationAdmissionGate(),
    lanes,
    onUnexpectedFailure,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DurableWorkRunner baseline golden behavior', () => {
  it('invokes direct work synchronously to its first await and keeps direct APIs open after stop', async () => {
    let claimed = false;
    let executed = false;
    const participant: OwnerWorkParticipant = {
      participantId: 'capture',
      lane: 'CAPTURE',
      recoverExpiredClaims: () => 0,
      claimDue: () => {
        claimed = true;
        return [claim('capture', 'one')];
      },
      renewClaim: () => true,
      executeClaim: async () => {
        executed = true;
      },
      failClaim: () => undefined,
    };
    const work = createRunner([participant]);
    await work.stop();
    const pass = work.runDueNow({ lanes: ['CAPTURE'] });
    expect(claimed).toBe(true);
    expect(await pass).toBe(1);
    expect(executed).toBe(true);

    let foregroundEntered = false;
    const foreground = work.withForegroundPriority(async () => {
      foregroundEntered = true;
      return 7;
    });
    expect(foregroundEntered).toBe(true);
    await expect(foreground).resolves.toBe(7);
  });

  it('keeps baseline stop limited to timer ticks and permits lifecycle calls from a foreground callback', async () => {
    let releaseForeground!: () => void;
    const work = createRunner([]);
    const foreground = work.withForegroundPriority(
      () =>
        new Promise<void>((resolve) => {
          releaseForeground = resolve;
        }),
    );

    await expect(work.stop()).resolves.toBeUndefined();
    let foregroundSettled = false;
    void foreground.then(() => {
      foregroundSettled = true;
    });
    await Promise.resolve();
    expect(foregroundSettled).toBe(false);
    releaseForeground();
    await foreground;

    await expect(work.withForegroundPriority(() => work.stop())).resolves.toBeUndefined();
    await expect(work.withForegroundPriority(() => work.withClaimsSuspended(async () => 'nested'))).resolves.toBe('nested');
  });

  it('preserves baseline suspension fail-fast behavior while a different admitted pass is still active', async () => {
    let releaseModel!: () => void;
    let modelStarted!: () => void;
    const activeModel = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    const model: OwnerWorkParticipant = {
      participantId: 'model',
      lane: 'MODEL',
      recoverExpiredClaims: () => 0,
      claimDue: () => [claim('model', 'one')],
      renewClaim: () => true,
      executeClaim: () =>
        new Promise<void>((resolve) => {
          releaseModel = resolve;
          modelStarted();
        }),
      failClaim: () => undefined,
    };
    const failure = Object.assign(new Error('broken capture'), { code: 'BROKEN_CAPTURE' });
    const broken: OwnerWorkParticipant = {
      participantId: 'broken',
      lane: 'CAPTURE',
      recoverExpiredClaims: () => 0,
      claimDue: () => {
        throw failure;
      },
      renewClaim: () => true,
      executeClaim: () => Promise.resolve(),
      failClaim: () => undefined,
    };
    const work = createRunner([model, broken]);
    const modelPass = work.runDueNow({ lanes: ['MODEL'] });
    await activeModel;
    const brokenPass = work.runDueNow({ lanes: ['CAPTURE'] });
    const brokenResult = brokenPass.catch((error: unknown) => error);
    let cutEntered = false;
    const cut = work.withClaimsSuspended(async () => {
      cutEntered = true;
    });

    expect(await brokenResult).toBe(failure);
    await expect(cut).rejects.toBe(failure);
    expect(cutEntered).toBe(false);
    releaseModel();
    await modelPass;
  });

  it('attempts exactly the configured sixteen independent maintenance roots per foreground pass', async () => {
    let next = 0;
    const executed: number[] = [];
    const maintenance: OwnerWorkParticipant = {
      participantId: 'maintenance',
      lane: 'MAINTENANCE',
      recoverExpiredClaims: () => 0,
      claimDue: () => (next < 20 ? [claim('maintenance', String(next++))] : []),
      renewClaim: () => true,
      executeClaim: async (held) => {
        executed.push(Number(held.workId));
      },
      failClaim: () => undefined,
    };
    const work = createRunner([maintenance]);

    expect(await work.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(16);
    expect(executed).toEqual(Array.from({ length: 16 }, (_, index) => index));
    expect(await work.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(4);
  });

  it('carries a lane failure streak across stop and restart until one successful pass clears it', async () => {
    vi.useFakeTimers();
    let broken = true;
    const diagnostics: string[] = [];
    const participant: OwnerWorkParticipant = {
      participantId: 'maintenance',
      lane: 'MAINTENANCE',
      recoverExpiredClaims: () => 0,
      claimDue: () => {
        if (broken) throw Object.assign(new Error('broken'), { code: 'BROKEN_OWNER' });
        return [];
      },
      renewClaim: () => true,
      executeClaim: () => Promise.resolve(),
      failClaim: () => undefined,
    };
    const work = createRunner([participant], (_lane, errorCode) => diagnostics.push(errorCode));

    work.start(10, { lanes: ['MAINTENANCE'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics).toEqual(['BROKEN_OWNER']);
    await work.stop();
    work.start(10, { lanes: ['MAINTENANCE'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics).toEqual(['BROKEN_OWNER']);

    broken = false;
    await vi.advanceTimersByTimeAsync(10);
    broken = true;
    await vi.advanceTimersByTimeAsync(10);
    expect(diagnostics).toEqual(['BROKEN_OWNER', 'BROKEN_OWNER']);
    await work.stop();
  });

  it('does not manufacture a lost foreground wake before a deferred timer lane is started', async () => {
    vi.useFakeTimers();
    let ran = 0;
    const maintenance: OwnerWorkParticipant = {
      participantId: 'maintenance',
      lane: 'MAINTENANCE',
      recoverExpiredClaims: () => 0,
      claimDue: () => (ran === 0 ? [claim('maintenance', 'one')] : []),
      renewClaim: () => true,
      executeClaim: async () => {
        ran += 1;
      },
      failClaim: () => undefined,
    };
    const work = createRunner([maintenance]);
    await work.withForegroundPriority(async () => undefined);
    work.start(100, { lanes: ['MAINTENANCE'], initialPass: false });

    await vi.advanceTimersByTimeAsync(99);
    expect(ran).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(ran).toBe(1));
    await work.stop();
  });
});
