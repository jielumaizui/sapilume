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
