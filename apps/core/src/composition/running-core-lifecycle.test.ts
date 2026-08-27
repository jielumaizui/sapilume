import { expect, it, vi } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { baselineDatabasePhysicalFiles } from './backup-restore.js';
import type { CoreStack } from './core-stack.js';
import { BaselineCoreRuntimeComposition, type CoreRuntimeCompositionInput } from './running-core-lifecycle.js';
import { WebSessionBootstrap } from './web-session-bootstrap.js';

function baselineOwner(events: string[]): { readonly owner: BaselineCoreRuntimeComposition; readonly stack: CoreStack } {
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
    admissionGate: new ApplicationAdmissionGate(false),
    clearPublishedRuntime: () => events.push('runtime'),
    serialization: { release: () => events.push('serialization') },
  };
  return { owner: new BaselineCoreRuntimeComposition(input), stack };
}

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
