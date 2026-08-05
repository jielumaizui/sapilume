import { describe, expect, it } from 'vitest';
import { RequestQuiescenceGate } from './request-quiescence.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('RequestQuiescenceGate', () => {
  it('waits for existing leases and blocks new requests for the whole exclusive section', async () => {
    const gate = new RequestQuiescenceGate();
    await gate.enter('restore');
    await gate.enter('existing');
    const exclusiveEntered = deferred();
    const releaseExclusive = deferred();
    const exclusive = gate.runExclusive('restore', async () => {
      exclusiveEntered.resolve();
      await releaseExclusive.promise;
      return 'switched';
    });
    const lateEntered = deferred();
    const late = gate.enter('late').then(() => lateEntered.resolve());

    await Promise.resolve();
    let entered = false;
    void exclusiveEntered.promise.then(() => {
      entered = true;
    });
    await Promise.resolve();
    expect(entered).toBe(false);

    gate.leave('existing');
    await exclusiveEntered.promise;
    let lateWasAdmitted = false;
    void lateEntered.promise.then(() => {
      lateWasAdmitted = true;
    });
    await Promise.resolve();
    expect(lateWasAdmitted).toBe(false);

    releaseExclusive.resolve();
    await expect(exclusive).resolves.toBe('switched');
    await late;
    gate.leave('late');
    gate.leave('restore');
  });

  it('reopens the gate when the exclusive operation fails', async () => {
    const gate = new RequestQuiescenceGate();
    await gate.enter('restore');
    await expect(
      gate.runExclusive('restore', () => Promise.reject(new Error('switch failed'))),
    ).rejects.toThrow('switch failed');
    await gate.enter('next');
    gate.leave('next');
    gate.leave('restore');
  });

  it('does not admit an aborted request after an exclusive restore reopens', async () => {
    const gate = new RequestQuiescenceGate();
    await gate.enter('restore');
    const releaseExclusive = deferred();
    const exclusive = gate.runExclusive('restore', () => releaseExclusive.promise);
    const controller = new AbortController();
    const blocked = gate.enter('aborted', controller.signal);

    controller.abort();
    await expect(blocked).rejects.toMatchObject({ code: 'REQUEST_LEASE_CANCELLED' });
    releaseExclusive.resolve();
    await exclusive;

    await gate.enter('next');
    gate.leave('next');
    gate.leave('restore');
  });
});
