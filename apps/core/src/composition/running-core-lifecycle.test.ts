import { expect, it, vi } from 'vitest';
import { DatabaseIntegrityChildUnreapedError } from '../adapters/sqlite/database-integrity.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import * as backup from './backup-restore.js';
import { baselineDatabasePhysicalFiles } from './backup-restore.js';
import type { CoreStack } from './core-stack.js';
import { BaselineCoreRuntimeComposition, type CoreRuntimeCompositionInput } from './running-core-lifecycle.js';
import { WebSessionBootstrap } from './web-session-bootstrap.js';

function baselineOwner(events: string[]): {
  readonly owner: BaselineCoreRuntimeComposition;
  readonly stack: CoreStack;
  readonly admissionGate: ApplicationAdmissionGate;
} {
  const database = {
    isOpen: true,
    close: vi.fn(function (this: { isOpen: boolean }) {
      events.push('database');
      this.isOpen = false;
    }),
  };
  const stack = {
    db: database,
    stopBackgroundWork: vi.fn(async () => {
      events.push('background');
    }),
    closeForDatabaseReplacement: vi.fn(async () => {
      events.push('owners');
    }),
  } as unknown as CoreStack;
  const admissionGate = new ApplicationAdmissionGate(false);
  const input: CoreRuntimeCompositionInput = {
    backupDeps: {
      dataDir: 'data',
      dbPath: 'data/sapilume.db',
      credentials: new InMemorySecureCredentialStore(),
      installationId: 'installation',
      migrationsDir: 'migrations',
      sqliteBusyTimeoutMs: 1,
      physicalFiles: baselineDatabasePhysicalFiles,
    },
    live: { stack },
    buildStack: () => stack,
    rewireServerStack: vi.fn(),
    prepareLiveStackPublication: vi.fn(() => vi.fn()),
    sessionBootstrap: new WebSessionBootstrap('bootstrap', 1_000),
    migrationsDir: 'migrations',
    installationId: 'installation',
    activeControlCenterPort: () => 43119,
    durableWorkPollIntervalMs: 1,
    admissionGate,
    clearPublishedRuntime: () => events.push('runtime'),
    serialization: { release: () => events.push('serialization') },
  };
  return { owner: new BaselineCoreRuntimeComposition(input), stack, admissionGate };
}

it('keeps serialization during an unconfirmed staging reader and retries retirement once at exact close', async () => {
  const events: string[] = [];
  const { owner, admissionGate } = baselineOwner(events);
  owner.attachIngress({ server: { close: async () => undefined }, watcher: { close: async () => undefined } });
  const running = owner.running({ url: 'http://localhost/', port: 43119, dataDir: 'data' });
  let settle!: () => void;
  const reader = new DatabaseIntegrityChildUnreapedError(
    'data/staging.db',
    7331,
    new Promise<void>((resolve) => {
      settle = resolve;
    }),
  );
  const stage = vi.spyOn(backup, 'stageRestoredDatabase').mockRejectedValueOnce(reader);
  const report = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    admissionGate.open();
    await admissionGate.enter('restore', 'MUTATION');
    await expect(
      owner.backupRestore
        .restore({ path: 'owned.sapbk' }, (operation) => admissionGate.runExclusive('restore', 'ALL', operation))
        .finally(() => admissionGate.leave('restore')),
    ).rejects.toMatchObject({
      cause: reader,
    });
    await vi.waitFor(() => expect(report).toHaveBeenCalled());
    await expect(running.close()).rejects.toMatchObject({ errors: [reader] });
    expect(events).not.toContain('serialization');
    settle();
    await reader.settlement;
    await vi.waitFor(() => expect(events.filter((event) => event === 'serialization')).toHaveLength(1));
    await running.close();
    expect(events.filter((event) => event === 'database')).toHaveLength(1);
  } finally {
    stage.mockRestore();
    report.mockRestore();
    settle();
  }
});

it('preserves the baseline normal-close order and commits each successful phase once', async () => {
  const events: string[] = [];
  const { owner } = baselineOwner(events);
  owner.attachIngress({
    server: {
      close: async () => {
        events.push('server');
      },
    },
    watcher: {
      close: async () => {
        events.push('watcher');
      },
    },
  });
  const running = owner.running({ url: 'http://localhost/', port: 43119, dataDir: 'data' });

  await running.close();
  await running.close();

  expect(events).toEqual(['runtime', 'server', 'watcher', 'background', 'owners', 'database', 'serialization']);
});

it('preserves the baseline startup-failure order without inventing a second cleanup path', async () => {
  const events: string[] = [];
  const { owner } = baselineOwner(events);
  owner.attachIngress({
    server: {
      close: async () => {
        events.push('server');
      },
    },
    watcher: {
      close: async () => {
        events.push('watcher');
      },
    },
  });

  const receipt = await owner.retireStartupFailure();

  expect(receipt).toEqual({ failures: [], credentialCleanupSafe: true });
  expect(events).toEqual(['server', 'watcher', 'background', 'runtime', 'owners', 'database', 'serialization']);
});

it('retains serialization after owner retirement fails, then releases it after an explicit close retry', async () => {
  const events: string[] = [];
  const { owner, stack } = baselineOwner(events);
  const failure = new Error('OWNER_RETIREMENT_FAILED');
  vi.mocked(stack.closeForDatabaseReplacement).mockRejectedValueOnce(failure);
  owner.attachIngress({ server: { close: async () => undefined }, watcher: { close: async () => undefined } });
  const running = owner.running({ url: 'http://localhost/', port: 43119, dataDir: 'data' });
  await expect(running.close()).rejects.toMatchObject({ errors: [failure] });
  expect(stack.db.isOpen).toBe(true);
  expect(events).not.toContain('serialization');
  await running.close();
  expect(stack.db.isOpen).toBe(false);
  expect(events.filter((event) => event === 'serialization')).toHaveLength(1);
});

it('does not authorize startup credential cleanup while its database owner is still alive', async () => {
  const events: string[] = [];
  const { owner, stack } = baselineOwner(events);
  const failure = new Error('OWNER_RETIREMENT_FAILED');
  vi.mocked(stack.closeForDatabaseReplacement).mockRejectedValueOnce(failure);
  const receipt = await owner.retireStartupFailure();
  expect(receipt).toEqual({ failures: [failure], credentialCleanupSafe: false });
  expect(stack.db.isOpen).toBe(true);
  expect(events).not.toContain('serialization');
  await expect(owner.retireStartupFailure()).resolves.toEqual({ failures: [], credentialCleanupSafe: true });
});

it('keeps the database and serialization while ingress can still accept work', async () => {
  const events: string[] = [];
  const { owner, stack } = baselineOwner(events);
  const failure = new Error('INGRESS_CLOSE_FAILED');
  owner.attachIngress({ server: { close: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined) }, watcher: { close: async () => undefined } });
  const running = owner.running({ url: 'http://localhost/', port: 43119, dataDir: 'data' });
  await expect(running.close()).rejects.toMatchObject({ errors: [failure] });
  expect(stack.db.isOpen).toBe(true);
  expect(stack.closeForDatabaseReplacement).not.toHaveBeenCalled();
  expect(events).not.toContain('serialization');
  await running.close();
  expect(stack.db.isOpen).toBe(false);
  expect(events.filter((event) => event === 'serialization')).toHaveLength(1);
});
