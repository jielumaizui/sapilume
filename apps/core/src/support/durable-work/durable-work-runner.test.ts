import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { OwnerWorkClaim, OwnerWorkLane, OwnerWorkParticipant } from './owner-work-contract.js';
import { OwnerWorkRegistry } from './owner-work-registry.js';
import { DurableWorkRunner } from './durable-work-runner.js';
import { ApplicationAdmissionGate } from '../request-quiescence.js';

const runners: DurableWorkRunner[] = [];
const releases: Array<() => void> = [];

const lanes = {
  CAPTURE: { claimLimit: 100, concurrency: 1 },
  MODEL: { claimLimit: 1, concurrency: 1 },
  MAINTENANCE: { claimLimit: 100, concurrency: 1 },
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

function participant(input: {
  id: string;
  lane: OwnerWorkLane;
  work?: readonly string[];
  execute?: (claim: OwnerWorkClaim, signal: AbortSignal) => Promise<void>;
  fail?: (claim: OwnerWorkClaim, errorCode: string) => void;
}): OwnerWorkParticipant {
  let next = 0;
  const work = input.work ?? ['one'];
  return {
    participantId: input.id,
    lane: input.lane,
    recoverExpiredClaims: () => 0,
    claimDue: (_nowMs, limit) => {
      const selected = work.slice(next, next + limit);
      next += selected.length;
      return selected.map((workId) => claim(input.id, workId));
    },
    renewClaim: () => true,
    executeClaim: input.execute ?? (() => Promise.resolve()),
    failClaim: (held, failure) => input.fail?.(held, failure.errorCode),
  };
}

function runner(
  participants: readonly OwnerWorkParticipant[],
  onUnexpectedFailure: (lane: OwnerWorkLane, errorCode: string) => void = () => undefined,
  admissionGate = new ApplicationAdmissionGate(),
): DurableWorkRunner {
  const registry = new OwnerWorkRegistry();
  participants.forEach((entry) => registry.register(entry));
  const scheduler = new DurableWorkRunner({
    registry,
    admissionGate,
    lanes,
    onUnexpectedFailure,
  });
  if (process.platform === 'win32') runners.push(scheduler);
  return scheduler;
}

afterEach(async () => {
  try {
    if (process.platform === 'win32') {
      for (const release of releases.splice(0)) release();
      const settled = await Promise.allSettled(runners.splice(0).map((runner) => runner.stop()));
      const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason);
      if (failures.length > 0) throw new AggregateError(failures, 'durable work fixture cleanup failed');
    }
  } finally {
    vi.useRealTimers();
  }
});

describe('DurableWorkRunner scheduling only', () => {
  it('keeps a user-woken MODEL claim single and abortable after the polling lane starts', async () => {
    let enter!: (signal: AbortSignal) => void;
    const entered = new Promise<AbortSignal>((resolve) => {
      enter = resolve;
    });
    const failures: string[] = [];
    let sends = 0;
    const work = runner([
      participant({
        id: 'cognition',
        lane: 'MODEL',
        work: ['first', 'second'],
        execute: async (_claim, signal) => {
          sends += 1;
          enter(signal);
          await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        },
        fail: (_claim, errorCode) => failures.push(errorCode),
      }),
    ]);
    work.wake('MODEL');
    const signal = await entered;
    try {
      work.start(1_000, { lanes: ['MODEL'] });
      work.wake('MODEL');
      expect(await work.runDueNow({ lanes: ['MODEL'] })).toBe(0);
      expect(sends).toBe(1);
      expect(signal.aborted).toBe(false);
    } finally {
      await work.stop();
    }
    expect(signal.aborted).toBe(true);
    expect(failures).toEqual(['AbortError']);
    expect(sends).toBe(1);
  });

  it('recovers claims that expire after restart before asking the owner for due work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_100);
    let held = true;
    let executed = 0;
    const work = participant({
      id: 'restarted-owner',
      lane: 'MODEL',
      work: [],
      execute: async () => {
        executed += 1;
      },
    });
    work.recoverExpiredClaims = (nowMs) => {
      if (!held || nowMs < 2_000) return 0;
      held = false;
      return 1;
    };
    work.claimDue = () => (held || executed > 0 ? [] : [claim('restarted-owner', 'expired-work')]);
    const scheduler = runner([work]);
    scheduler.start(1_000, { lanes: ['MODEL'] });

    await vi.advanceTimersByTimeAsync(0);
    expect(executed).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(executed).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(executed).toBe(1);
    await scheduler.stop();
  });

  it('runs only the requested owner lane and never creates a generic work truth', async () => {
    const trace: string[] = [];
    const work = runner([
      participant({
        id: 'source-capture',
        lane: 'CAPTURE',
        execute: async () => {
          trace.push('capture');
        },
      }),
      participant({
        id: 'read-models',
        lane: 'MAINTENANCE',
        execute: async () => {
          trace.push('maintenance');
        },
      }),
    ]);

    expect(await work.runDueNow({ lanes: ['CAPTURE'] })).toBe(1);
    expect(trace).toEqual(['capture']);
  });

  it('waits for an admitted foreground MODEL claim before shutdown closes its database', async () => {
    let entered!: () => void;
    const claimEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const claimReleased = new Promise<void>((resolve) => {
      release = resolve;
      if (process.platform === 'win32') releases.push(resolve);
    });
    const work = runner([
      participant({
        id: 'evolution-model',
        lane: 'MODEL',
        execute: async () => {
          entered();
          await claimReleased;
        },
      }),
    ]);
    const foreground = work.runDueNow({ lanes: ['MODEL'] });
    await claimEntered;
    let stopped = false;
    const stopping = work.stop().then(() => {
      stopped = true;
    });
    try {
      await Promise.resolve();
      expect(stopped).toBe(false);
    } finally {
      release();
    }
    await Promise.all([foreground, stopping]);
    expect(stopped).toBe(true);
  });

  it('holds every claim behind the same mutation-exclusive admission owner', async () => {
    const admissionGate = new ApplicationAdmissionGate();
    await admissionGate.enter('portable-cut', 'MUTATION');
    let releaseCut!: () => void;
    const cutReleased = new Promise<void>((resolve) => {
      releaseCut = resolve;
      if (process.platform === 'win32') releases.push(resolve);
    });
    const cut = admissionGate.runExclusive('portable-cut', 'MUTATION', () => cutReleased);
    const trace: string[] = [];
    const due = runner(
      [
        participant({
          id: 'capture',
          lane: 'CAPTURE',
          execute: async () => {
            trace.push('executed');
          },
        }),
      ],
      () => undefined,
      admissionGate,
    ).runDueNow();

    await Promise.resolve();
    expect(trace).toEqual([]);
    releaseCut();
    await cut;
    await due;
    expect(trace).toEqual(['executed']);
    admissionGate.leave('portable-cut');
  });

  it('runs explicitly inherited owner claims inside the gate-issued exclusive admission', async () => {
    const admissionGate = new ApplicationAdmissionGate();
    await admissionGate.enter('restore', 'MUTATION');
    const trace: string[] = [];
    const work = runner(
      [
        participant({
          id: 'capture',
          lane: 'CAPTURE',
          execute: async () => {
            trace.push('executed');
          },
        }),
      ],
      () => undefined,
      admissionGate,
    );

    await admissionGate.runExclusive('restore', 'ALL', async (admission) => {
      expect(await work.runDueNow({ inheritedExclusive: admission })).toBe(1);
    });

    expect(trace).toEqual(['executed']);
    admissionGate.leave('restore');
  });

  it('suspends new claims and drains an active lane before a portable cut', async () => {
    let releaseClaim!: () => void;
    let claimStarted = false;
    const work = runner([
      participant({
        id: 'maintenance',
        lane: 'MAINTENANCE',
        work: ['one', 'two'],
        execute: async (held) => {
          if (held.workId !== 'one') return;
          claimStarted = true;
          await new Promise<void>((resolve) => {
            releaseClaim = resolve;
            if (process.platform === 'win32') releases.push(resolve);
          });
        },
      }),
    ]);

    const firstPass = work.runDueNow({ lanes: ['MAINTENANCE'] });
    void firstPass.catch(() => undefined);
    await vi.waitFor(() => expect(claimStarted).toBe(true));
    let exclusiveEntered = false;
    const suspended = work.withClaimsSuspended(async () => {
      exclusiveEntered = true;
      expect(await work.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(0);
    });
    await Promise.resolve();
    expect(exclusiveEntered).toBe(false);
    releaseClaim();
    await suspended;
    expect(await firstPass).toBe(1);
    expect(exclusiveEntered).toBe(true);
    expect(await work.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(1);
  });

  it('keeps MODEL concurrency fixed at one', () => {
    const registry = new OwnerWorkRegistry();
    expect(
      () =>
        new DurableWorkRunner({
          registry,
          admissionGate: new ApplicationAdmissionGate(),
          lanes: { ...lanes, MODEL: { claimLimit: 2, concurrency: 2 } },
          onUnexpectedFailure: () => undefined,
        }),
    ).toThrow('MODEL lane concurrency is fixed at 1');
  });

  it('advances Cognition before one Evolution call on each MODEL pass', async () => {
    const trace: string[] = [];
    const work = runner([
      participant({
        id: 'cognition',
        lane: 'MODEL',
        work: ['cg-1', 'cg-2'],
        execute: async (held) => {
          trace.push(held.workId);
        },
      }),
      participant({
        id: 'evolution',
        lane: 'MODEL',
        work: ['ev-1', 'ev-2'],
        execute: async (held) => {
          trace.push(held.workId);
        },
      }),
    ]);
    expect(await work.runDueNow({ lanes: ['MODEL'] })).toBe(2);
    expect(trace).toEqual(['cg-1', 'ev-1']);
    expect(await work.runDueNow({ lanes: ['MODEL'] })).toBe(2);
    expect(trace).toEqual(['cg-1', 'ev-1', 'cg-2', 'ev-2']);
  });

  it.each([false, true])('yields after releasing a CAPTURE claim when its time slice expires, including owner failure (%s)', async (fails) => {
    let elapsedMs = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs);
    onTestFinished(() => clock.mockRestore());
    const trace: string[] = [];
    const gate = new ApplicationAdmissionGate();
    const leave = vi.spyOn(gate, 'leave');
    const capture = participant({
      id: 'capture',
      lane: 'CAPTURE',
      work: ['one', 'two'],
      execute: async (held) => {
        trace.push(held.workId);
        elapsedMs = 5;
        if (held.workId === 'one') {
          setImmediate(() => {
            trace.push(leave.mock.calls.some(([id]) => id === 'durable-work:capture:claim-one') ? 'released-loopback' : 'held-loopback');
          });
          if (fails) throw new Error('capture failed');
        }
      },
      fail: (held) => trace.push(`failed-${held.workId}`),
    });

    expect(await runner([capture], undefined, gate).runDueNow({ lanes: ['CAPTURE'] })).toBe(2);
    // Flush the callback on both implementations so a failing assertion leaves no pending work.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(trace).toEqual(fails ? ['one', 'failed-one', 'released-loopback', 'two'] : ['one', 'released-loopback', 'two']);
  });

  it('finishes a short CAPTURE batch without yielding after every claim', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    onTestFinished(() => clock.mockRestore());
    const trace: string[] = [];
    const work = runner([
      participant({
        id: 'capture',
        lane: 'CAPTURE',
        work: ['one', 'two'],
        execute: async (held) => {
          trace.push(held.workId);
          if (held.workId === 'one') setImmediate(() => trace.push('loopback'));
        },
      }),
    ]);
    expect(await work.runDueNow({ lanes: ['CAPTURE'] })).toBe(2);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(trace).toEqual(['one', 'two', 'loopback']);
  });

  it('honors background CAPTURE stop between already claimed items', async () => {
    let elapsedMs = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs);
    onTestFinished(() => clock.mockRestore());
    const trace: string[] = [];
    let stopped!: () => void;
    const stopping = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const work = runner([
      participant({
        id: 'capture',
        lane: 'CAPTURE',
        work: ['one', 'two', 'three'],
        execute: async (held) => {
          trace.push(held.workId);
          elapsedMs = 5;
          if (held.workId === 'one')
            setImmediate(() => {
              void work.stop().then(stopped);
            });
        },
        fail: (held) => trace.push(`failed-${held.workId}`),
      }),
    ]);
    work.wake('CAPTURE');
    await stopping;
    expect(trace).toEqual(['one']);
  });

  it('drains the admitted CAPTURE batch before an exclusive cut despite yielding', async () => {
    let elapsedMs = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs);
    onTestFinished(() => clock.mockRestore());
    const trace: string[] = [];
    let cut: Promise<void> | undefined;
    const work = runner([
      participant({
        id: 'capture',
        lane: 'CAPTURE',
        work: ['one', 'two', 'three'],
        execute: async (held) => {
          trace.push(held.workId);
          elapsedMs = 5;
          if (held.workId === 'one') {
            setImmediate(() => {
              trace.push('suspend');
              cut = work.withClaimsSuspended(async () => {
                trace.push('cut');
              });
            });
          }
        },
      }),
    ]);
    expect(await work.runDueNow({ lanes: ['CAPTURE'] })).toBe(3);
    await cut;
    expect(trace).toEqual(['one', 'suspend', 'two', 'three', 'cut']);
  });

  it('yields between maintenance claims so loopback work can run during a backlog', async () => {
    const trace: string[] = [];
    const maintenance = participant({
      id: 'maintenance',
      lane: 'MAINTENANCE',
      work: ['one', 'two'],
      execute: async (held) => {
        trace.push(held.workId);
        if (held.workId === 'one') setImmediate(() => trace.push('loopback'));
      },
    });

    expect(await runner([maintenance]).runDueNow()).toBe(2);
    expect(trace).toEqual(['one', 'loopback', 'two']);
  });

  it('yields between maintenance claim and apply transactions', async () => {
    const trace: string[] = [];
    const maintenance = participant({
      id: 'maintenance',
      lane: 'MAINTENANCE',
      work: ['one'],
      execute: async () => {
        trace.push('apply');
      },
    });
    const claimDue = maintenance.claimDue.bind(maintenance);
    maintenance.claimDue = (...args) => {
      const claims = claimDue(...args);
      setImmediate(() => trace.push('loopback'));
      return claims;
    };

    expect(await runner([maintenance]).runDueNow()).toBe(1);
    expect(trace).toEqual(['loopback', 'apply']);
  });

  it('serves loopback work after a full maintenance quantum before recovering the next owner', async () => {
    const trace: string[] = [];
    const first = participant({
      id: 'first',
      lane: 'MAINTENANCE',
      work: Array.from({ length: lanes.MAINTENANCE.claimLimit }, (_, index) => String(index)),
      execute: async (held) => {
        if (held.workId === String(lanes.MAINTENANCE.claimLimit - 1)) {
          trace.push('last-apply');
          setImmediate(() => trace.push('loopback'));
        }
      },
    });
    const next = participant({ id: 'next', lane: 'MAINTENANCE', work: [] });
    next.recoverExpiredClaims = () => {
      trace.push('next-recover');
      return 0;
    };
    expect(await runner([first, next]).runDueNow({ lanes: ['MAINTENANCE'] })).toBe(lanes.MAINTENANCE.claimLimit);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(trace).toEqual(['last-apply', 'loopback', 'next-recover']);
  });

  it('drains each maintenance owner in a local quantum without preclaiming its backlog', async () => {
    const trace: string[] = [];
    const maximumClaimedAhead = new Map<string, number>();
    const maintenanceParticipant = (id: string): OwnerWorkParticipant => {
      let next = 0;
      let claimedAhead = 0;
      return {
        participantId: id,
        lane: 'MAINTENANCE',
        recoverExpiredClaims: () => 0,
        claimDue: (_nowMs, limit) => {
          trace.push(`claim:${id}:${limit}`);
          const claims = Array.from({ length: Math.min(limit, 3 - next) }, () => claim(id, `${id}-${next++}`));
          claimedAhead += claims.length;
          maximumClaimedAhead.set(id, Math.max(maximumClaimedAhead.get(id) ?? 0, claimedAhead));
          return claims;
        },
        renewClaim: () => true,
        executeClaim: async (held) => {
          trace.push(`execute:${held.workId}`);
          claimedAhead -= 1;
        },
        failClaim: () => undefined,
      };
    };

    expect(
      await runner([maintenanceParticipant('exact'), maintenanceParticipant('read-model')]).runDueNow({
        lanes: ['MAINTENANCE'],
      }),
    ).toBe(6);
    expect(maximumClaimedAhead).toEqual(
      new Map([
        ['exact', 1],
        ['read-model', 1],
      ]),
    );
    expect(trace.filter((entry) => entry.startsWith('execute:'))).toEqual([
      'execute:exact-0',
      'execute:exact-1',
      'execute:exact-2',
      'execute:read-model-0',
      'execute:read-model-1',
      'execute:read-model-2',
    ]);
  });

  it('keeps draining full timer batches without paying the polling interval between them', async () => {
    let next = 0;
    let executed = 0;
    let finish!: () => void;
    const completed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const backlog: OwnerWorkParticipant = {
      participantId: 'backlog',
      lane: 'MAINTENANCE',
      recoverExpiredClaims: () => 0,
      claimDue: (_nowMs, limit) => Array.from({ length: Math.min(limit, 201 - next) }, () => claim('backlog', String(next++))),
      renewClaim: () => true,
      executeClaim: async () => {
        executed += 1;
        if (executed === 201) finish();
      },
      failClaim: () => undefined,
    };
    const registry = new OwnerWorkRegistry();
    registry.register(backlog);
    const work = new DurableWorkRunner({
      registry,
      admissionGate: new ApplicationAdmissionGate(),
      lanes,
      onUnexpectedFailure: () => undefined,
    });
    if (process.platform === 'win32') runners.push(work);
    work.start(1, { lanes: ['MAINTENANCE'] });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('backlog did not drain')), 1_000);
      void completed.then(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
    await work.stop();
    expect(next).toBe(201);
    expect(executed).toBe(201);
  });

  it('finishes an admitted maintenance claim, then resumes immediately after a finite foreground burst', async () => {
    const executed: string[] = [];
    let releaseFirst!: () => void;
    let secondFinished!: () => void;
    const second = new Promise<void>((resolve) => {
      secondFinished = resolve;
    });
    const work = runner([
      participant({
        id: 'maintenance',
        lane: 'MAINTENANCE',
        work: ['one', 'two'],
        execute: async (held) => {
          executed.push(held.workId);
          if (held.workId === 'one') {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
              if (process.platform === 'win32') releases.push(resolve);
            });
          } else {
            secondFinished();
          }
        },
      }),
    ]);

    work.start(60_000, { lanes: ['MAINTENANCE'] });
    await vi.waitFor(() => expect(executed).toEqual(['one']));
    let releaseForeground!: () => void;
    const foreground = work.withForegroundPriority(
      () =>
        new Promise<void>((resolve) => {
          releaseForeground = resolve;
          if (process.platform === 'win32') releases.push(resolve);
        }),
    );
    releaseFirst();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(executed).toEqual(['one']);

    releaseForeground();
    await foreground;
    await Promise.race([
      second,
      new Promise<never>((_resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('maintenance did not resume')), 1_000);
        timeout.unref();
        if (process.platform === 'win32') releases.push(() => clearTimeout(timeout));
      }),
    ]);
    await work.stop();
    expect(executed).toEqual(['one', 'two']);
  });

  it('releases foreground priority after failure without hiding the error', async () => {
    const work = runner([participant({ id: 'maintenance', lane: 'MAINTENANCE' })]);
    const failure = Object.assign(new Error('foreground failed'), { code: 'FOREGROUND_FAILED' });

    await expect(work.withForegroundPriority(() => Promise.reject(failure))).rejects.toBe(failure);
    expect(await work.runDueNow({ lanes: ['MAINTENANCE'] })).toBe(1);
  });

  it('admits due owner work immediately when the live runtime starts', async () => {
    vi.useFakeTimers();
    const trace: string[] = [];
    const work = runner([
      participant({
        id: 'startup-capture',
        lane: 'CAPTURE',
        execute: async () => {
          trace.push('captured');
        },
      }),
    ]);

    work.start(60_000, { lanes: ['CAPTURE'] });
    await vi.waitFor(() => expect(trace).toEqual(['captured']));
    expect(vi.getTimerCount()).toBe(1);
    await work.stop();
  });

  it('defers a registered lane until its first normal poll without losing due work', async () => {
    vi.useFakeTimers();
    const trace: string[] = [];
    const work = runner([
      participant({
        id: 'startup-maintenance',
        lane: 'MAINTENANCE',
        execute: async () => {
          trace.push('maintained');
        },
      }),
    ]);

    work.start(60_000, { lanes: ['MAINTENANCE'], initialPass: false });
    await Promise.resolve();
    expect(trace).toEqual([]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(trace).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // MAINTENANCE deliberately crosses a setImmediate boundary between its
    // claim and apply transactions; let the fake clock enter that turn.
    await vi.waitFor(() => expect(trace).toEqual(['maintained']));
    await work.stop();
  });

  it('returns the original owner claim to failClaim without mutating owner state itself', async () => {
    const failures: Array<{ workId: string; errorCode: string }> = [];
    const failing = participant({
      id: 'cognition',
      lane: 'MODEL',
      execute: () => Promise.reject(Object.assign(new Error('failed'), { code: 'MODEL_FAILED' })),
      fail: (held, errorCode) => failures.push({ workId: held.workId, errorCode }),
    });

    expect(await runner([failing]).runDueNow()).toBe(1);
    expect(failures).toEqual([{ workId: 'one', errorCode: 'MODEL_FAILED' }]);
  });

  it('rejects a claim whose declared owner is foreign before executing it', async () => {
    let executed = false;
    const foreignClaim = participant({
      id: 'cognition',
      lane: 'MODEL',
      execute: async () => {
        executed = true;
      },
    });
    foreignClaim.claimDue = () => [claim('read-models', 'one')];

    await expect(runner([foreignClaim]).runDueNow()).rejects.toMatchObject({
      code: 'OWNER_WORK_CLAIM_INVALID',
    });
    expect(executed).toBe(false);
  });

  it('contains a structurally broken participant while letting its lane siblings advance', async () => {
    const trace: string[] = [];
    const broken: OwnerWorkParticipant = {
      participantId: 'broken',
      lane: 'CAPTURE',
      recoverExpiredClaims: () => 0,
      claimDue: () => {
        throw Object.assign(new Error('broken'), { code: 'BROKEN_OWNER' });
      },
      renewClaim: () => false,
      executeClaim: () => Promise.resolve(),
      failClaim: () => undefined,
    };
    const healthy = participant({
      id: 'healthy',
      lane: 'CAPTURE',
      execute: async () => {
        trace.push('healthy');
      },
    });

    await expect(runner([broken, healthy]).runDueNow()).rejects.toMatchObject({ code: 'BROKEN_OWNER' });
    expect(trace).toEqual(['healthy']);
  });

  it('aborts admitted ticks and waits for their owner work before shutdown resolves', async () => {
    vi.useFakeTimers();
    let observedAbort = false;
    let release: (() => void) | null = null;
    const blocked = participant({
      id: 'blocked',
      lane: 'CAPTURE',
      execute: (_held, signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              observedAbort = true;
            },
            { once: true },
          );
          release = resolve;
          if (process.platform === 'win32') releases.push(resolve);
        }),
    });
    const work = runner([blocked]);
    work.start(10, { lanes: ['CAPTURE'] });
    await vi.advanceTimersByTimeAsync(10);
    let stopped = false;
    const stopping = work.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(observedAbort).toBe(true);
    expect(stopped).toBe(false);
    (release as (() => void) | null)?.();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('reports one timer failure streak without stopping another lane', async () => {
    vi.useFakeTimers();
    const failures: Array<[OwnerWorkLane, string]> = [];
    let maintenanceRan = false;
    const broken: OwnerWorkParticipant = {
      participantId: 'broken-capture',
      lane: 'CAPTURE',
      recoverExpiredClaims: () => 0,
      claimDue: () => {
        throw Object.assign(new Error('broken'), { code: 'CAPTURE_BROKEN' });
      },
      renewClaim: () => false,
      executeClaim: () => Promise.resolve(),
      failClaim: () => undefined,
    };
    const maintenance = participant({
      id: 'maintenance',
      lane: 'MAINTENANCE',
      execute: async () => {
        maintenanceRan = true;
      },
    });
    const work = runner([broken, maintenance], (lane, code) => failures.push([lane, code]));
    work.start(10, { lanes: ['CAPTURE', 'MAINTENANCE'] });
    await vi.advanceTimersByTimeAsync(20);
    await work.stop();

    expect(maintenanceRan).toBe(true);
    expect(failures).toEqual([['CAPTURE', 'CAPTURE_BROKEN']]);
  });
});
