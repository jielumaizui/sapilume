import { describe, expect, it, vi } from 'vitest';

import { PortableArchiveOperationActivity } from './portable-archive-operation-activity.js';

describe('portable archive operation activity', () => {
  it('owns the complete OPEN to STOPPING to STOPPED lifecycle without treating a deferred child as an active executor', async () => {
    const conflict = vi.fn(() => new Error('PORTABLE_ACTIVITY_CONFLICT'));
    const activity = new PortableArchiveOperationActivity(conflict);
    const controller = new AbortController();
    activity.activate('active', controller);
    activity.activate('deferred', null);
    activity.defer('deferred');

    let activeIdle = false;
    const activeDrain = activity.waitForActiveIdle().then(() => {
      activeIdle = true;
    });
    await Promise.resolve();
    expect(activeIdle).toBe(false);

    activity.beginStopping();
    expect(controller.signal.aborted).toBe(true);
    expect(() => activity.activate('late', null)).toThrow('PORTABLE_ACTIVITY_CONFLICT');
    expect(() => activity.finishStopping()).toThrow('PORTABLE_ACTIVITY_CONFLICT');

    activity.deactivate('active');
    await activeDrain;
    expect(activeIdle).toBe(true);

    let allIdle = false;
    const fullDrain = activity.waitForAllIdle().then(() => {
      allIdle = true;
    });
    await Promise.resolve();
    expect(allIdle).toBe(false);
    activity.deactivate('deferred');
    await fullDrain;

    activity.finishStopping();
    expect(() => activity.assertStopped()).not.toThrow();
    expect(() => activity.assertOpen()).toThrow('PORTABLE_ACTIVITY_CONFLICT');

    activity.resume();
    expect(() => activity.assertOpen()).not.toThrow();
    activity.activate('after-resume', null);
    activity.deactivate('after-resume');
  });

  it('rejects resume while a STOPPING owner still has unsettled work', () => {
    const activity = new PortableArchiveOperationActivity(() => new Error('PORTABLE_ACTIVITY_CONFLICT'));
    activity.activate('active', null);
    activity.beginStopping();

    expect(() => activity.resume()).toThrow('PORTABLE_ACTIVITY_CONFLICT');
    expect(() => activity.activate('late', null)).toThrow('PORTABLE_ACTIVITY_CONFLICT');
  });

  it('hands one active executor to its cancellation settlement without an unowned interval', async () => {
    const activity = new PortableArchiveOperationActivity(() => new Error('PORTABLE_ACTIVITY_CONFLICT'));
    activity.activate('one', null);
    expect(activity.retainSettlement('one')).toBe(true);

    const primaryIdle = activity.waitForPrimaryIdle('one');
    activity.deactivate('one');
    activity.deactivate('one');

    await expect(primaryIdle).resolves.toBeUndefined();
    let settlementIdle = false;
    const settlementDrain = activity.waitForActiveIdle().then(() => {
      settlementIdle = true;
    });
    await Promise.resolve();
    expect(settlementIdle).toBe(false);
    activity.releaseSettlement('one');
    await settlementDrain;
    expect(activity.has('one')).toBe(false);
  });

  it('keeps a cancellation settlement behind a deferred child until the child owner releases', async () => {
    const activity = new PortableArchiveOperationActivity(() => new Error('PORTABLE_ACTIVITY_CONFLICT'));
    activity.activate('operation', null);
    expect(activity.retainSettlement('operation')).toBe(true);
    activity.defer('operation');
    const primaryIdle = activity.waitForPrimaryIdle('operation');
    let settled = false;
    void primaryIdle.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await expect(activity.waitForActiveIdle()).resolves.toBeUndefined();

    activity.deactivate('operation');
    await primaryIdle;
    let settlementIdle = false;
    const settlementDrain = activity.waitForActiveIdle().then(() => {
      settlementIdle = true;
    });
    await Promise.resolve();
    expect(settlementIdle).toBe(false);
    activity.releaseSettlement('operation');
    await settlementDrain;
    expect(activity.has('operation')).toBe(false);
  });
});
