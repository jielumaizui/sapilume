import { expect, it, vi } from 'vitest';
import {
  completeRetirement,
  createWindowsRestoreHarness,
  failedRetirement,
  runRestoreExclusive,
  unsafeRetirement,
} from '../test-support/windows-online-backup-restore-test-support.js';
import { type CoreStack, CoreStackStartupFailure } from './core-stack-contract.js';
import { createOnlineBackupRestore } from './online-backup-restore.js';

type WindowsRestoreHarness = ReturnType<typeof createWindowsRestoreHarness>;

const restore = (harness: WindowsRestoreHarness) => harness.routes.restore({ path: 'restore.sapbk' }, runRestoreExclusive);

async function expectExactRetirementTransfer(harness: WindowsRestoreHarness, stack: CoreStack) {
  const index = harness.restoreSwitch.retireStackDatabase.mock.calls.reduce((last, [target], current) => (target === stack ? current : last), -1);
  expect(index).toBeGreaterThanOrEqual(0);
  const receipt = await harness.restoreSwitch.retireStackDatabase.mock.results[index]!.value;
  expect(harness.retainRetirementTarget).toHaveBeenCalledWith(stack, receipt);
}

function baselineInput(stack: CoreStack) {
  return {
    backupDeps: {} as never,
    statusAdmission: { openBackupStatusWindow: vi.fn(), closeBackupStatusWindow: vi.fn(async () => {}) },
    live: { stack },
    buildStack: vi.fn(),
    sessionBootstrap: {} as never,
    migrationsDir: 'unused',
    installationId: 'installation',
    activeControlCenterPort: () => 8765,
    durableWorkPollIntervalMs: 321,
    scheduleFailClosedShutdown: vi.fn(),
    retainRetirementTarget: vi.fn(),
    retainDatabaseChild: vi.fn(),
  };
}

it('resumes the unchanged baseline stack after a failed writer pause', async () => {
  const pauseFailure = new Error('PAUSE_FAILED');
  const startBackgroundWork = vi.fn();
  const stack = {
    stopBackgroundWork: vi.fn(async () => {
      throw pauseFailure;
    }),
    startBackgroundWork,
  } as unknown as CoreStack;
  const routes = createOnlineBackupRestore({
    ...baselineInput(stack),
    rewireServerStack: vi.fn(),
  });

  await expect(routes.restore({ path: 'unused' }, runRestoreExclusive)).rejects.toBe(pauseFailure);
  expect(startBackgroundWork).toHaveBeenCalledWith(321);
  expect(routes.status()).toEqual({ state: 'IDLE' });
});

it('fails closed and preserves both errors if the unchanged baseline stack cannot resume', async () => {
  const pauseFailure = new Error('PAUSE_FAILED');
  const resumeFailure = new Error('RESUME_FAILED');
  const stack = {
    stopBackgroundWork: vi.fn(async () => {
      throw pauseFailure;
    }),
    startBackgroundWork: vi.fn(() => {
      throw resumeFailure;
    }),
  } as unknown as CoreStack;
  const input = baselineInput(stack);
  const routes = createOnlineBackupRestore({ ...input, rewireServerStack: vi.fn() });
  await expect(routes.restore({ path: 'unused' }, runRestoreExclusive)).rejects.toMatchObject({
    errors: [pauseFailure, resumeFailure],
  });
  expect(input.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
});

it('resumes the unchanged Windows stack when the restore pause fails', async () => {
  const harness = createWindowsRestoreHarness();
  const failure = new Error('CHECKPOINT_OBSERVATION_FAILED');
  harness.old.stop.mockRejectedValueOnce(failure);

  await expect(restore(harness)).rejects.toBe(failure);
  expect(harness.old.start).toHaveBeenCalledWith(321);
  expect(harness.scheduleFailClosedShutdown).not.toHaveBeenCalled();
  expect(harness.restoreSwitch.stage).not.toHaveBeenCalled();
});

it('keeps Windows admission fail-closed when a failed pause cannot resume', async () => {
  const harness = createWindowsRestoreHarness();
  const pauseFailure = new Error('PAUSE_FAILED');
  const resumeFailure = new Error('RESUME_FAILED');
  harness.old.stop.mockRejectedValueOnce(pauseFailure);
  harness.old.start.mockImplementationOnce(() => {
    throw resumeFailure;
  });

  await expect(restore(harness)).rejects.toMatchObject({
    message: 'restore failed and owner work could not resume',
    errors: [pauseFailure, resumeFailure],
  });
  expect(harness.retainRetirementTarget).toHaveBeenCalledWith(harness.old.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
});

it('keeps Windows admission fail-closed when staging fails and the unchanged stack cannot resume', async () => {
  const harness = createWindowsRestoreHarness();
  const stageFailure = new Error('STAGE_FAILED');
  const resumeFailure = new Error('RESUME_FAILED');
  harness.restoreSwitch.stage.mockRejectedValueOnce(stageFailure);
  harness.old.start.mockImplementationOnce(() => {
    throw resumeFailure;
  });

  await expect(restore(harness)).rejects.toMatchObject({
    message: 'restore failed and owner work could not resume',
    errors: [stageFailure, resumeFailure],
  });
  expect(harness.retainRetirementTarget).toHaveBeenCalledWith(harness.old.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
});

it.each([
  [
    'reconciliation',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.restoreSwitch.reconcile.mockImplementationOnce(() => {
        throw failure;
      }),
  ],
  ['staged logical validation', (h: WindowsRestoreHarness) => h.restoreSwitch.logicalIssue.mockReturnValueOnce('STAGED_INVALID')],
  [
    'security fence',
    (h: WindowsRestoreHarness, failure: Error) => {
      h.restoreSwitch.reconcile.mockReturnValueOnce({ outcome: 'merged', snapshot: {} as never });
      h.restoreSwitch.assertCurrentFence.mockImplementationOnce(() => {
        throw failure;
      });
    },
  ],
  ['staging seal', (h: WindowsRestoreHarness, failure: Error) => h.restoreSwitch.seal.mockRejectedValueOnce(failure)],
  ['portable writer drain', (h: WindowsRestoreHarness, failure: Error) => h.old.prepare.mockRejectedValueOnce(failure)],
] as const)('resumes the old stack after a pre-retirement %s failure', async (_name, configure) => {
  const harness = createWindowsRestoreHarness();
  configure(harness, new Error('PRE_RETIREMENT_FAILED'));

  await expect(restore(harness)).rejects.toThrow();
  expect(harness.old.start).toHaveBeenCalledWith(321);
  expect(harness.cleanupStaged).toHaveBeenCalledWith('staged.db');
  expect(harness.restoreSwitch.retireStackDatabase).not.toHaveBeenCalled();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
  expect(harness.scheduleFailClosedShutdown).not.toHaveBeenCalled();
});

it.each(['OWNER_CLEANUP_PENDING'] as const)('fails closed without booting fallback when old-stack retirement stops at %s', async (phase) => {
  const harness = createWindowsRestoreHarness();
  const failure = new Error(phase);
  const receipt = failedRetirement(phase, failure);
  harness.restoreSwitch.retireStackDatabase.mockResolvedValueOnce(receipt);

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.retainRetirementTarget).toHaveBeenCalledWith(harness.old.stack, receipt);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  expect(harness.restoreSwitch.open).not.toHaveBeenCalled();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
});

it('reopens the unchanged database after a final WAL checkpoint blocks the switch', async () => {
  const harness = createWindowsRestoreHarness();
  const failure = new Error('CHECKPOINT_DRAIN_FAILED');
  harness.restoreSwitch.retireStackDatabase.mockResolvedValueOnce(failedRetirement('CHECKPOINT_DRAIN_FAILED', failure));
  harness.oldDatabase.database.close();
  harness.restoreSwitch.open.mockReset().mockReturnValue(harness.fallbackDatabase.database);

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.retainRetirementTarget).not.toHaveBeenCalled();
  expect(harness.scheduleFailClosedShutdown).not.toHaveBeenCalled();
  expect(harness.restoreSwitch.adopt).not.toHaveBeenCalled();
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.fallback.stack);
  expect(harness.fallback.start).toHaveBeenCalledWith(321);
});

it.each([
  [
    'candidate open',
    (h: WindowsRestoreHarness, failure: Error) => {
      h.restoreSwitch.open
        .mockReset()
        .mockImplementationOnce(() => {
          throw failure;
        })
        .mockReturnValue(h.fallbackDatabase.database);
    },
  ],
  [
    'candidate migration',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.restoreSwitch.migrate.mockImplementationOnce(() => {
        throw failure;
      }),
  ],
  [
    'candidate construction',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.buildStack.mockImplementationOnce(() => {
        throw failure;
      }),
  ],
  [
    'candidate epoch',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.candidate.beginEpoch.mockImplementationOnce(() => {
        throw failure;
      }),
  ],
  ['candidate catalog sync', (h: WindowsRestoreHarness, failure: Error) => h.candidate.syncCatalog.mockRejectedValueOnce(failure)],
  [
    'candidate catalog commit projection',
    (h: WindowsRestoreHarness, failure: Error) => {
      h.candidate.resolve.mockImplementationOnce(() => {
        throw failure;
      });
      h.candidate.syncCatalog.mockImplementationOnce(async (options: { onCommit?: (agentTypes: string[]) => void }) => {
        options.onCommit?.(['codex']);
      });
    },
  ],
  ['candidate due work', (h: WindowsRestoreHarness, failure: Error) => h.candidate.runDue.mockRejectedValueOnce(failure)],
  [
    'candidate logical validation',
    (h: WindowsRestoreHarness) => h.restoreSwitch.logicalIssue.mockReturnValueOnce(null).mockReturnValueOnce('CANDIDATE_INVALID'),
  ],
  [
    'candidate activity record',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.candidate.record.mockImplementationOnce(() => {
        throw failure;
      }),
  ],
] as const)('rolls back and publishes fallback exactly once after a %s failure', async (_name, configure) => {
  const harness = createWindowsRestoreHarness();
  configure(harness, new Error('CANDIDATE_FAILED'));

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.fallback.stack);
  expect(harness.fallback.start).toHaveBeenCalledWith(321);
  expect(harness.retainRetirementTarget).not.toHaveBeenCalled();
  expect(harness.scheduleFailClosedShutdown).not.toHaveBeenCalled();
});

it('publishes the committed candidate before starting owners and fails closed if owner start rejects', async () => {
  const harness = createWindowsRestoreHarness();
  harness.candidate.start.mockImplementationOnce(() => {
    throw new Error('CANDIDATE_START_FAILED');
  });

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_COMMITTED_COMPLETION_FAILED', committed: true });
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.candidate.stack);
  expect(harness.retainRetirementTarget).toHaveBeenCalledWith(harness.candidate.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  expect(harness.fallback.start).not.toHaveBeenCalled();
});

it('retains a live staging handle and refuses file cleanup or owner resume after close fails', async () => {
  const harness = createWindowsRestoreHarness();
  const primary = new Error('RECONCILIATION_FAILED');
  const closeFailure = new Error('STAGING_CLOSE_FAILED');
  harness.restoreSwitch.reconcile.mockImplementationOnce(() => {
    throw primary;
  });
  harness.stagedDatabase.close.mockImplementationOnce(() => {
    throw closeFailure;
  });
  await expect(restore(harness)).rejects.toMatchObject({
    code: 'RESTORE_SWITCH_FAILED',
    cause: { errors: [primary, closeFailure] },
  });
  expect(harness.retainUnattachedDatabase).toHaveBeenCalledWith(harness.stagedDatabase.database);
  expect(harness.cleanupStaged).not.toHaveBeenCalled();
  expect(harness.old.start).not.toHaveBeenCalled();
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
});

it('rolls back a validated candidate when the Windows file adoption fails after validation', async () => {
  const harness = createWindowsRestoreHarness();
  const adoptionFailure = new Error('ADOPTION_COMMIT_FAILED');
  harness.restoreSwitch.adopt.mockImplementationOnce(async (_dbPath, _stagingPath, validate) => {
    const validation = await validate('live.db');
    if (validation !== undefined) await validation.rollback();
    throw adoptionFailure;
  });

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.restoreSwitch.retireStackDatabase).toHaveBeenCalledWith(harness.candidate.stack, harness.candidateDatabase.database);
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.fallback.stack);
});

it('transfers an unsafe candidate to root retirement and never reopens a fallback', async () => {
  const harness = createWindowsRestoreHarness();
  const validationFailure = new Error('CATALOG_SYNC_FAILED');
  const retirementFailure = new Error('CANDIDATE_CHILD_UNSETTLED');
  harness.candidate.syncCatalog.mockRejectedValueOnce(validationFailure);
  harness.restoreSwitch.retireStackDatabase
    .mockImplementationOnce(async (_stack, database) => completeRetirement(database))
    .mockResolvedValueOnce(unsafeRetirement(retirementFailure));

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  await expectExactRetirementTransfer(harness, harness.candidate.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  expect(harness.restoreSwitch.open).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
});

it.each([false, true])('retires a partially started candidate before rollback (unsettled: %s)', async (unsettled) => {
  const harness = createWindowsRestoreHarness();
  const startupFailure = new CoreStackStartupFailure(harness.candidate.stack, new Error('SECOND_WORKER_FORK_FAILED'));
  harness.buildStack.mockImplementationOnce(() => {
    throw startupFailure;
  });
  harness.restoreSwitch.retireStackDatabase
    .mockImplementationOnce(async (_stack, database) => completeRetirement(database))
    .mockImplementationOnce(async (_stack, database) =>
      unsettled ? unsafeRetirement(new Error('CONTEXT_WORKER_CLOSE_TIMEOUT')) : completeRetirement(database),
    );

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.restoreSwitch.retireStackDatabase).toHaveBeenCalledWith(harness.candidate.stack, harness.candidateDatabase.database);
  expect(harness.candidate.beginEpoch).not.toHaveBeenCalled();
  if (unsettled) {
    await expectExactRetirementTransfer(harness, harness.candidate.stack);
    expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
    expect(harness.restoreSwitch.open).toHaveBeenCalledOnce();
    expect(harness.candidateDatabase.database.isOpen).toBe(true);
    expect(harness.publishLiveStack).not.toHaveBeenCalled();
  } else {
    expect(harness.candidateDatabase.database.isOpen).toBe(false);
    expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.fallback.stack);
    expect(harness.retainRetirementTarget).not.toHaveBeenCalled();
  }
});

it('retains a partially started fallback whose Context children cannot retire', async () => {
  const harness = createWindowsRestoreHarness();
  harness.restoreSwitch.adopt.mockRejectedValueOnce(new Error('ADOPTION_FAILED'));
  harness.restoreSwitch.open.mockReset().mockReturnValue(harness.fallbackDatabase.database);
  harness.buildStack.mockImplementationOnce(() => {
    throw new CoreStackStartupFailure(harness.fallback.stack, new Error('FALLBACK_WORKER_FORK_FAILED'));
  });
  harness.restoreSwitch.retireStackDatabase
    .mockImplementationOnce(async (_stack, database) => completeRetirement(database))
    .mockResolvedValueOnce(unsafeRetirement(new Error('CONTEXT_WORKER_CLOSE_TIMEOUT')));

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.restoreSwitch.retireStackDatabase).toHaveBeenCalledWith(harness.fallback.stack, harness.fallbackDatabase.database);
  await expectExactRetirementTransfer(harness, harness.fallback.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  expect(harness.fallbackDatabase.database.isOpen).toBe(true);
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
});

it('refuses file rollback when a closed candidate has no closed-WAL receipt', async () => {
  const harness = createWindowsRestoreHarness();
  const validationFailure = new Error('CATALOG_SYNC_FAILED');
  const receiptFailure = new Error('WINDOWS_CLOSED_WAL_RECEIPT_MISSING');
  harness.candidate.syncCatalog.mockRejectedValueOnce(validationFailure);
  harness.restoreSwitch.retireStackDatabase
    .mockImplementationOnce(async (_stack, database) => completeRetirement(database))
    .mockImplementationOnce(async (_stack, database) => ({
      ...completeRetirement(database),
      closedWriteAheadLog: null,
      serializationSafe: false,
      failures: [receiptFailure],
    }));

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  await expectExactRetirementTransfer(harness, harness.candidate.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
});

it.each([false, true])('retains split database files and refuses fallback after unsafe adoption (nested error: %s)', async (nested) => {
  const harness = createWindowsRestoreHarness();
  const split = Object.assign(new Error('FILE_SET_ROLLBACK_INCOMPLETE'), { databaseFileRollbackSafe: false });
  harness.restoreSwitch.adopt.mockRejectedValueOnce(nested ? new AggregateError([split], 'adoption failed') : split);

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.cleanupStaged).not.toHaveBeenCalled();
  expect(harness.restoreSwitch.open).not.toHaveBeenCalled();
  expect(harness.buildStack).not.toHaveBeenCalled();
  expect(harness.old.start).not.toHaveBeenCalled();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
});

it('publishes fallback once after an adoption failure before validation', async () => {
  const harness = createWindowsRestoreHarness();
  harness.restoreSwitch.adopt.mockRejectedValueOnce(new Error('ADOPTION_PREPARE_FAILED'));
  harness.restoreSwitch.open.mockReset().mockReturnValue(harness.fallbackDatabase.database);

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.buildStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.fallback.stack);
});

it.each([
  [
    'fallback open',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.restoreSwitch.open.mockImplementation(() => {
        throw failure;
      }),
  ],
  [
    'fallback migration',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.restoreSwitch.migrate.mockImplementation(() => {
        throw failure;
      }),
  ],
  [
    'fallback construction',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.buildStack.mockImplementation(() => {
        throw failure;
      }),
  ],
  [
    'fallback epoch',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.fallback.beginEpoch.mockImplementation(() => {
        throw failure;
      }),
  ],
  ['fallback catalog sync', (h: WindowsRestoreHarness, failure: Error) => h.fallback.syncCatalog.mockRejectedValueOnce(failure)],
  ['fallback due work', (h: WindowsRestoreHarness, failure: Error) => h.fallback.runDue.mockRejectedValueOnce(failure)],
  [
    'fallback publication preparation',
    (h: WindowsRestoreHarness, failure: Error) =>
      h.prepareLiveStackPublication.mockImplementation(() => {
        throw failure;
      }),
  ],
] as const)('fails closed after a %s failure', async (_name, configure) => {
  const harness = createWindowsRestoreHarness();
  harness.restoreSwitch.adopt.mockRejectedValueOnce(new Error('PRIMARY_ADOPTION_FAILED'));
  harness.restoreSwitch.open.mockReset().mockReturnValue(harness.fallbackDatabase.database);
  configure(harness, new Error('FALLBACK_FAILED'));

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  await expectExactRetirementTransfer(harness, harness.old.stack);
  expect(harness.retainRetirementTarget).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
});

it('publishes fallback before starting owners and retains it when owner start rejects', async () => {
  const harness = createWindowsRestoreHarness();
  harness.restoreSwitch.adopt.mockRejectedValueOnce(new Error('PRIMARY_ADOPTION_FAILED'));
  harness.restoreSwitch.open.mockReset().mockReturnValue(harness.fallbackDatabase.database);
  harness.fallback.start.mockImplementationOnce(() => {
    throw new Error('FALLBACK_START_FAILED');
  });

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.fallback.stack);
  expect(harness.retainRetirementTarget).toHaveBeenCalledWith(harness.fallback.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
});

it('transfers an unsafe fallback to root retirement', async () => {
  const harness = createWindowsRestoreHarness();
  const bootFailure = new Error('FALLBACK_SYNC_FAILED');
  harness.restoreSwitch.adopt.mockRejectedValueOnce(new Error('PRIMARY_ADOPTION_FAILED'));
  harness.restoreSwitch.open.mockReset().mockReturnValue(harness.fallbackDatabase.database);
  harness.fallback.syncCatalog.mockRejectedValueOnce(bootFailure);
  harness.restoreSwitch.retireStackDatabase
    .mockImplementationOnce(async (_stack, database) => completeRetirement(database))
    .mockResolvedValueOnce(unsafeRetirement(new Error('FALLBACK_CHILD_UNSETTLED')));

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  await expectExactRetirementTransfer(harness, harness.fallback.stack);
  expect(harness.scheduleFailClosedShutdown).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).not.toHaveBeenCalled();
});

it('rolls back a candidate when fallible publication preparation rejects before the file commit', async () => {
  const harness = createWindowsRestoreHarness();
  harness.prepareLiveStackPublication.mockImplementationOnce(() => {
    throw new Error('PUBLICATION_PREPARATION_FAILED');
  });

  await expect(restore(harness)).rejects.toMatchObject({ code: 'RESTORE_SWITCH_FAILED' });
  expect(harness.restoreSwitch.retireStackDatabase).toHaveBeenCalledWith(harness.candidate.stack, harness.candidateDatabase.database);
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.fallback.stack);
  expect(harness.retainRetiredDatabaseArtifact).not.toHaveBeenCalled();
  expect(harness.scheduleFailClosedShutdown).not.toHaveBeenCalled();
});

it('publishes a validated candidate exactly once and registers committed cleanup', async () => {
  const harness = createWindowsRestoreHarness();
  const cleanup = { path: 'live.db.pre-restore-committed', error: new Error('CLEANUP_BUSY') };
  harness.restoreSwitch.adopt.mockImplementationOnce(async (_dbPath, _stagingPath, validate) => {
    await validate('live.db');
    return { committed: true, cleanupPending: cleanup };
  });

  await expect(restore(harness)).resolves.toMatchObject({ restored: true });
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.publishLiveStack).toHaveBeenCalledWith(harness.candidate.stack);
  expect(harness.candidate.start).toHaveBeenCalledWith(321);
  expect(harness.prepareLiveStackPublication.mock.invocationCallOrder[0]).toBeLessThan(harness.publishLiveStack.mock.invocationCallOrder[0]!);
  expect(harness.publishLiveStack.mock.invocationCallOrder[0]).toBeLessThan(harness.candidate.start.mock.invocationCallOrder[0]!);
  expect(harness.invalidateTickets).toHaveBeenCalledOnce();
  expect(harness.retainRetiredDatabaseArtifact).toHaveBeenCalledWith(cleanup.path);
  expect(harness.candidate.record).toHaveBeenCalledWith(
    'BACKUP_RESTORE_CLEANUP_PENDING',
    'backup',
    cleanup.path,
    expect.stringContaining('previous database cleanup is pending'),
  );
  expect(harness.candidate.openAttention).toHaveBeenCalledWith(
    'BACKGROUND_WORK_FAILED',
    'backup-restore-retired-cleanup',
    expect.stringContaining('committed restore retained recoverable cleanup'),
  );
  expect(harness.scheduleFailClosedShutdown).not.toHaveBeenCalled();
});

it('rejects a concurrent restore and lets the in-flight owner finish once', async () => {
  const harness = createWindowsRestoreHarness();
  let markPaused!: () => void;
  const paused = new Promise<void>((resolve) => {
    markPaused = resolve;
  });
  let releasePause: () => void = () => {};
  harness.old.stop.mockImplementationOnce(() => {
    markPaused();
    return new Promise<void>((resolve) => {
      releasePause = resolve;
    });
  });

  const first = restore(harness);
  void first.catch(() => undefined);
  try {
    await paused;
    await expect(restore(harness)).rejects.toMatchObject({ code: 'BACKUP_OPERATION_IN_PROGRESS' });
  } finally {
    releasePause();
    await first.catch(() => undefined);
  }
  await expect(first).resolves.toMatchObject({ restored: true });
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.routes.status()).toEqual({ state: 'IDLE' });
});

it('releases the restore operation owner after failure so a clean retry can succeed', async () => {
  const harness = createWindowsRestoreHarness();
  harness.restoreSwitch.stage.mockRejectedValueOnce(new Error('FIRST_STAGE_FAILED'));

  await expect(restore(harness)).rejects.toThrow('FIRST_STAGE_FAILED');
  expect(harness.routes.status()).toEqual({ state: 'IDLE' });
  await expect(restore(harness)).resolves.toMatchObject({ restored: true });
  expect(harness.publishLiveStack).toHaveBeenCalledOnce();
  expect(harness.routes.status()).toEqual({ state: 'IDLE' });
});

it('holds Windows physical retirement until the original status window has drained', async () => {
  const harness = createWindowsRestoreHarness();
  let closing!: () => void;
  const reached = new Promise<void>((resolve) => {
    closing = resolve;
  });
  let release!: () => void;
  const drained = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.statusAdmission.closeBackupStatusWindow.mockImplementationOnce(async () => {
    closing();
    await drained;
  });
  const operation = restore(harness);
  void operation.catch(() => undefined);
  try {
    await reached;
    expect(harness.statusAdmission.openBackupStatusWindow).toHaveBeenCalledOnce();
    expect(harness.statusAdmission.openBackupStatusWindow.mock.invocationCallOrder[0]).toBeLessThan(harness.restoreSwitch.stage.mock.invocationCallOrder[0]!);
    expect(harness.old.prepare).toHaveBeenCalledOnce();
    expect(harness.old.prepare.mock.invocationCallOrder[0]).toBeLessThan(harness.statusAdmission.closeBackupStatusWindow.mock.invocationCallOrder[0]!);
    expect(harness.restoreSwitch.retireStackDatabase).not.toHaveBeenCalled();
    expect(harness.oldDatabase.database.isOpen).toBe(true);
    release();
    await operation;
    expect(harness.statusAdmission.closeBackupStatusWindow.mock.invocationCallOrder[0]).toBeLessThan(
      harness.restoreSwitch.retireStackDatabase.mock.invocationCallOrder[0]!,
    );
  } finally {
    release();
    await operation.catch(() => undefined);
  }
});
