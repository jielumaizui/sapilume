import { describe, expect, it } from 'vitest';
import { ApplicationAdmissionCancelled, ApplicationAdmissionGate } from './request-quiescence.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('ApplicationAdmissionGate', () => {
  it('drains mutations without blocking active or new reads', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('cut', 'MUTATION');
    await gate.enter('existing-mutation', 'MUTATION');
    await gate.enter('existing-read', 'READ');
    const exclusiveEntered = deferred();
    const releaseExclusive = deferred();
    const exclusive = gate.runExclusive('cut', 'MUTATION', async () => {
      exclusiveEntered.resolve();
      await releaseExclusive.promise;
      return 'cut-ready';
    });
    const lateMutationEntered = deferred();
    const lateMutation = gate.enter('late-mutation', 'MUTATION').then(() => lateMutationEntered.resolve());
    await gate.enter('late-read', 'READ');

    await Promise.resolve();
    let entered = false;
    void exclusiveEntered.promise.then(() => {
      entered = true;
    });
    await Promise.resolve();
    expect(entered).toBe(false);

    gate.leave('existing-mutation');
    await exclusiveEntered.promise;
    let lateMutationWasAdmitted = false;
    void lateMutationEntered.promise.then(() => {
      lateMutationWasAdmitted = true;
    });
    await Promise.resolve();
    expect(lateMutationWasAdmitted).toBe(false);

    releaseExclusive.resolve();
    await expect(exclusive).resolves.toBe('cut-ready');
    await lateMutation;
    gate.leave('late-mutation');
    gate.leave('late-read');
    gate.leave('existing-read');
    gate.leave('cut');
  });

  it('drains reads as well for an ALL exclusive operation', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('restore', 'MUTATION');
    await gate.enter('existing-read', 'READ');
    const releaseExclusive = deferred();
    const exclusive = gate.runExclusive('restore', 'ALL', () => releaseExclusive.promise);
    await Promise.resolve();
    gate.leave('existing-read');
    const lateRead = gate.enter('late-read', 'READ');
    let lateReadEntered = false;
    void lateRead.then(() => {
      lateReadEntered = true;
    });
    await Promise.resolve();
    expect(lateReadEntered).toBe(false);
    releaseExclusive.resolve();
    await exclusive;
    await lateRead;
    gate.leave('late-read');
    gate.leave('restore');
  });

  it('admits only gate-issued owner work inside an exclusive operation', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('restore', 'MUTATION');
    let lateMutation: Promise<void> | null = null;
    let lateMutationEntered = false;

    await gate.runExclusive('restore', 'ALL', async (admission) => {
      lateMutation = gate.enter('late-mutation', 'MUTATION').then(() => {
        lateMutationEntered = true;
      });
      await gate.enter('durable-owner-work', 'MUTATION', undefined, admission);
      gate.leave('durable-owner-work');
      await Promise.resolve();
      expect(lateMutationEntered).toBe(false);
    });

    await lateMutation;
    gate.leave('late-mutation');
    gate.leave('restore');
  });

  it('reopens the gate when the exclusive operation fails', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('restore', 'MUTATION');
    await expect(gate.runExclusive('restore', 'ALL', () => Promise.reject(new Error('switch failed')))).rejects.toThrow('switch failed');
    await gate.enter('next', 'MUTATION');
    gate.leave('next');
    gate.leave('restore');
  });

  it('does not admit an aborted request after an exclusive restore reopens', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('restore', 'MUTATION');
    const releaseExclusive = deferred();
    const exclusive = gate.runExclusive('restore', 'ALL', () => releaseExclusive.promise);
    const controller = new AbortController();
    const blocked = gate.enter('aborted', 'MUTATION', controller.signal);

    controller.abort();
    await expect(blocked).rejects.toBeInstanceOf(ApplicationAdmissionCancelled);
    releaseExclusive.resolve();
    await exclusive;

    await gate.enter('next', 'MUTATION');
    gate.leave('next');
    gate.leave('restore');
  });

  it.each(['MUTATION', 'ALL'] as const)('drains every existing %s blocker once while late admission stays excluded', async (scope) => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('owner', 'MUTATION');
    for (let index = 0; index < 64; index += 1) await gate.enter(`writer-${index}`, 'MUTATION');
    await gate.enter('reader', 'READ');
    const release = deferred();
    let starts = 0;
    let lateEntered = false;
    const operation = gate.runExclusive('owner', scope, async () => {
      starts += 1;
      gate.leave('writer-63');
      await release.promise;
      return 'completed';
    });
    const late = gate.enter('late', 'MUTATION').then(() => {
      lateEntered = true;
    });
    if (scope === 'MUTATION') await gate.enter('new-reader', 'READ');
    for (let index = 0; index < 63; index += 1) {
      gate.leave(`writer-${index}`);
      gate.leave(`writer-${index}`);
      await Promise.resolve();
      expect(starts).toBe(0);
    }
    gate.leave('writer-63');
    await Promise.resolve();
    expect(starts).toBe(scope === 'ALL' ? 0 : 1);
    gate.leave('reader');
    await Promise.resolve();
    expect(starts).toBe(1);
    expect(lateEntered).toBe(false);
    release.resolve();
    await expect(operation).resolves.toBe('completed');
    await late;
    expect(lateEntered).toBe(true);
    for (const id of ['new-reader', 'late', 'owner']) gate.leave(id);
  });

  it.each(['MUTATION', 'ALL'] as const)('rejects a lost %s owner after its blockers leave', async (scope) => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('owner', 'MUTATION');
    await gate.enter('writer', 'MUTATION');
    let started = false;
    const operation = gate.runExclusive('owner', scope, async () => {
      started = true;
    });
    const rejected = expect(operation).rejects.toThrow('lost its mutation lease while draining');
    let settled = false;
    void operation.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    gate.leave('owner');
    if (scope === 'MUTATION') await gate.enter('owner', 'READ');
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(() => gate.leave('writer')).not.toThrow();
    await rejected;
    expect(started).toBe(false);
    await gate.enter('next', 'MUTATION');
    await gate.runExclusive('next', 'MUTATION', async () => undefined);
    gate.leave('next');
    gate.leave('owner');
  });

  it('contains a synchronous operation failure during handoff and then admits a queued writer', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('owner', 'MUTATION');
    await gate.enter('writer', 'MUTATION');
    const failure = new Error('synchronous switch failure');
    const operation = gate.runExclusive('owner', 'ALL', () => {
      throw failure;
    });
    const rejected = expect(operation).rejects.toBe(failure);
    const late = gate.enter('late', 'MUTATION');
    expect(() => gate.leave('writer')).not.toThrow();
    await rejected;
    await late;
    gate.leave('owner');
    await gate.runExclusive('late', 'ALL', async () => undefined);
    gate.leave('late');
  });

  it('rejects same-stack owner loss after the last blocking release', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('owner', 'MUTATION');
    await gate.enter('writer', 'MUTATION');
    let started = false;
    const operation = gate.runExclusive('owner', 'ALL', async () => {
      started = true;
    });
    const rejected = expect(operation).rejects.toThrow('lost its mutation lease while draining');
    gate.leave('writer');
    gate.leave('owner');
    await rejected;
    expect(started).toBe(false);
  });

  it('keeps the release continuation ahead of the blocked exclusive operation', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('owner', 'MUTATION');
    await gate.enter('writer', 'MUTATION');
    let releaseReturned = false;
    const operation = gate.runExclusive('owner', 'ALL', async () => releaseReturned);
    gate.leave('writer');
    releaseReturned = true;
    await expect(operation).resolves.toBe(true);
    gate.leave('owner');
  });

  it('keeps exclusive ownership throughout reentrant owner work after draining', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('owner', 'MUTATION');
    await gate.enter('writer', 'MUTATION');
    const operation = gate.runExclusive('owner', 'ALL', async (admission) => {
      await gate.enter('nested', 'MUTATION', undefined, admission);
      await expect(gate.runExclusive('nested', 'ALL', async () => undefined)).rejects.toThrow('already active');
      gate.leave('nested');
      gate.leave('writer');
      await gate.enter('nested', 'READ', undefined, admission);
      gate.leave('nested');
    });
    gate.leave('writer');
    await operation;
    gate.leave('owner');
  });

  it('releases exclusive ownership if the request observer throws before draining', async () => {
    let fail = true;
    const gate = new ApplicationAdmissionGate(true, () => {
      if (fail) throw new Error('observer failed');
    });
    await gate.enter('owner', 'MUTATION');
    await expect(gate.runExclusive('owner', 'ALL', async () => undefined)).rejects.toThrow('observer failed');
    fail = false;
    await gate.runExclusive('owner', 'ALL', async () => undefined);
    gate.leave('owner');
  });

  it('counts surviving inherited writers in the next exclusive operation and rejects stale capabilities', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('first', 'MUTATION');
    let stale: Parameters<ApplicationAdmissionGate['enter']>[3];
    await gate.runExclusive('first', 'MUTATION', async (admission) => {
      stale = admission;
      await gate.enter('inherited', 'MUTATION', undefined, admission);
    });
    gate.leave('first');
    await expect(gate.enter('stale', 'MUTATION', undefined, stale)).rejects.toThrow('not active');
    await gate.enter('second', 'MUTATION');
    let started = false;
    const operation = gate.runExclusive('second', 'MUTATION', async () => {
      started = true;
    });
    await Promise.resolve();
    expect(started).toBe(false);
    gate.leave('inherited');
    await operation;
    expect(started).toBe(true);
    gate.leave('second');
  });

  it('does not retain a writer after duplicate admission, abort or repeated release', async () => {
    const gate = new ApplicationAdmissionGate();
    for (let cycle = 0; cycle < 8; cycle += 1) {
      await gate.enter('owner', 'MUTATION');
      await expect(gate.enter('owner', 'MUTATION')).rejects.toThrow('already exists');
      const release = deferred();
      const operation = gate.runExclusive('owner', 'MUTATION', () => release.promise);
      const controller = new AbortController();
      const waiting = gate.enter('cancelled', 'MUTATION', controller.signal);
      await expect(gate.enter('cancelled', 'MUTATION')).rejects.toThrow('already exists');
      controller.abort();
      await expect(waiting).rejects.toBeInstanceOf(ApplicationAdmissionCancelled);
      gate.leave('cancelled');
      release.resolve();
      await operation;
      gate.leave('owner');
      gate.leave('owner');
      await gate.enter('next', 'MUTATION');
      await gate.runExclusive('next', 'ALL', async () => undefined);
      gate.leave('next');
    }
  });

  it('keeps new requests closed after a restore handoff until the lifecycle owner reopens admission', async () => {
    const gate = new ApplicationAdmissionGate();
    gate.close();
    let entered = false;
    const pending = gate.enter('after-handoff', 'READ').then(() => {
      entered = true;
    });
    await Promise.resolve();
    expect(entered).toBe(false);
    gate.open();
    await pending;
    expect(entered).toBe(true);
    gate.leave('after-handoff');
  });
});
