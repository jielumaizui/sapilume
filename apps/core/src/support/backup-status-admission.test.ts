import { describe, expect, it } from 'vitest';
import { ApplicationAdmissionCancelled, ApplicationAdmissionGate, type ApplicationExclusiveAdmission } from './request-quiescence.js';

describe('backup status window in the original admission gate', () => {
  it('admits only status reads and drains the fixed window set, separately from inherited owner work', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('restore', 'MUTATION');
    let ordinaryEntered = false;
    let lateEntered = false;
    let ordinary!: Promise<void>;
    let late!: Promise<void>;
    let ended!: ApplicationExclusiveAdmission;
    await gate.runExclusive('restore', 'ALL', async (owner) => {
      ended = owner;
      expect(() => gate.openBackupStatusWindow({ ...owner })).toThrow('active ALL');
      await expect(gate.closeBackupStatusWindow({ ...owner })).rejects.toThrow('active ALL');
      await expect(gate.closeBackupStatusWindow(owner)).rejects.toThrow('has not opened');
      ordinary = gate.enter('ordinary', 'READ').then(() => {
        ordinaryEntered = true;
      });
      const status = gate.enter('status', 'READ', undefined, undefined, 'BACKUP_STATUS');
      gate.openBackupStatusWindow(owner);
      await status;
      expect(ordinaryEntered).toBe(false);
      await gate.enter('owner-work', 'MUTATION', undefined, owner);
      let closed = 0;
      const first = gate.closeBackupStatusWindow(owner).then(() => {
        closed += 1;
      });
      const repeated = gate.closeBackupStatusWindow(owner).then(() => {
        closed += 1;
      });
      late = gate.enter('late-status', 'READ', undefined, undefined, 'BACKUP_STATUS').then(() => {
        lateEntered = true;
      });
      await Promise.resolve();
      expect(closed).toBe(0);
      expect(lateEntered).toBe(false);
      gate.leave('status');
      await Promise.all([first, repeated]);
      expect(closed).toBe(2);
      expect(lateEntered).toBe(false);
      expect(() => gate.openBackupStatusWindow(owner)).toThrow('cannot reopen');
      gate.leave('owner-work');
    });
    await Promise.all([ordinary, late]);
    expect(ordinaryEntered && lateEntered).toBe(true);
    expect(() => gate.openBackupStatusWindow(ended)).toThrow('active ALL');
    await expect(gate.closeBackupStatusWindow(ended)).rejects.toThrow('active ALL');
    for (const id of ['restore', 'ordinary', 'late-status']) gate.leave(id);
  });

  it('rechecks a woken waiter after the window closes and removes cancellation before a future release', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('restore', 'MUTATION');
    await gate.runExclusive('restore', 'ALL', async (owner) => {
      const controller = new AbortController();
      const pending = gate.enter('status', 'READ', controller.signal, undefined, 'BACKUP_STATUS');
      const rejected = expect(pending).rejects.toBeInstanceOf(ApplicationAdmissionCancelled);
      gate.openBackupStatusWindow(owner);
      await gate.closeBackupStatusWindow(owner);
      controller.abort();
      await rejected;
    });
    await gate.enter('status', 'READ');
    gate.leave('status');
    gate.leave('restore');
  });

  it('keeps fail-closed admission authoritative even while a status window is open', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('restore', 'MUTATION');
    let entered = false;
    let pending!: Promise<void>;
    await gate.runExclusive('restore', 'ALL', async (owner) => {
      gate.close();
      gate.openBackupStatusWindow(owner);
      pending = gate.enter('status', 'READ', undefined, undefined, 'BACKUP_STATUS').then(() => {
        entered = true;
      });
      await Promise.resolve();
      expect(entered).toBe(false);
      await gate.closeBackupStatusWindow(owner);
    });
    await Promise.resolve();
    expect(entered).toBe(false);
    gate.open();
    await pending;
    gate.leave('status');
    gate.leave('restore');
  });

  it('does not transfer an unfinished old window lease to the next exclusive owner', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('first', 'MUTATION');
    await expect(
      gate.runExclusive('first', 'ALL', async (owner) => {
        gate.openBackupStatusWindow(owner);
        await gate.enter('old-status', 'READ', undefined, undefined, 'BACKUP_STATUS');
        throw new Error('staging failed');
      }),
    ).rejects.toThrow('staging failed');
    gate.leave('first');
    await gate.enter('second', 'MUTATION');
    let entered = false;
    const next = gate.runExclusive('second', 'ALL', async () => {
      entered = true;
    });
    await Promise.resolve();
    expect(entered).toBe(false);
    gate.leave('old-status');
    await next;
    expect(entered).toBe(true);
    gate.leave('second');
  });

  it('rejects a mutation cut, a lost owner, and a status marker on writer or inherited work', async () => {
    const gate = new ApplicationAdmissionGate();
    await gate.enter('cut', 'MUTATION');
    await gate.runExclusive('cut', 'MUTATION', async (owner) => {
      expect(() => gate.openBackupStatusWindow(owner)).toThrow('active ALL');
      await expect(gate.enter('writer', 'MUTATION', undefined, undefined, 'BACKUP_STATUS')).rejects.toThrow('ordinary read');
      await expect(gate.enter('inherited', 'READ', undefined, owner, 'BACKUP_STATUS')).rejects.toThrow('ordinary read');
    });
    await gate.runExclusive('cut', 'ALL', async (owner) => {
      gate.leave('cut');
      expect(() => gate.openBackupStatusWindow(owner)).toThrow('active ALL');
    });
  });
});
