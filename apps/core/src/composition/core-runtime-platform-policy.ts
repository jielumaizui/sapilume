import { WINDOWS_CLI_CANCELLATION_SETTLEMENT_MAX_MS } from '../adapters/agent-connector/cli-process-runner.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import type { DirectoryFileReadPort } from '../modules/source-evidence/source-directory-contract.js';
import { readDirectoryFileAtCut } from '../modules/source-evidence/source-directory-scan-fs.js';
import type { CoreStack } from './core-stack.js';
import type { CoreStackLifecycleFactory, CoreStackLifecycleFactoryInput } from './core-stack-contract.js';
import { createCoreStackLifecycle } from './core-stack-lifecycle.js';
import { baselineDatabasePlatformPolicy, type DatabasePlatformPolicy, windowsDatabasePlatformPolicy } from './database-platform-policy.js';
import {
  baselineDatabaseSwitchPlatformPolicy,
  type DatabaseSwitchPlatformPolicy,
  windowsDatabaseSwitchPlatformPolicy,
} from './database-switch-platform-policy.js';
import {
  baselinePortableArchivePlatformPolicy,
  type PortableArchivePlatformPolicy,
  windowsPortableArchivePlatformPolicy,
} from './portable-archive-platform-policy.js';
import { baselineReadModelPublication, type ReadModelPublicationStrategy } from './read-model-publication.js';
import {
  BaselineCoreRuntimeComposition,
  type CoreRuntimeComposition,
  type CoreRuntimeCompositionInput,
  type CoreRuntimeStartupRetirement,
  type RunningCore,
  type SerializationOwner,
} from './running-core-lifecycle.js';
import { requireWindowsRunningCoreShutdown, retireUnattachedWindowsCoreRuntime, WindowsCoreRuntimeComposition } from './windows-core-runtime-composition.js';
import { createWindowsCoreStackLifecycle } from './windows-core-stack-lifecycle.js';
import { windowsReadModelPublication } from './windows-read-model-publication.js';

export interface CoreRuntimePlatformPolicy {
  readonly database: DatabasePlatformPolicy;
  readonly databaseSwitch: DatabaseSwitchPlatformPolicy;
  readonly portableArchive: PortableArchivePlatformPolicy;
  readonly readModelPublication: ReadModelPublicationStrategy;
  readonly createStackLifecycle: CoreStackLifecycleFactory;
  createDirectoryFileRead(database: SqliteDatabase): DirectoryFileReadPort;
  readonly readerCancellationSettlementMs?: number | undefined;
  startDatabasePublication(database: SqliteDatabase): void;
  createComposition(input: CoreRuntimeCompositionInput): CoreRuntimeComposition;
  retireUncomposedStartup(database: SqliteDatabase, serialization: SerializationOwner, stack: CoreStack | null): Promise<CoreRuntimeStartupRetirement>;
  waitForShutdown(core: RunningCore): Promise<void>;
}

async function waitForBaselineShutdown(core: RunningCore): Promise<void> {
  await new Promise<void>((resolveShutdown, rejectShutdown) => {
    let closing = false;
    const close = (): void => {
      if (closing) return;
      closing = true;
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
      void core.close().then(resolveShutdown, rejectShutdown);
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  });
}

async function retireBaselineUncomposedStartup(
  database: SqliteDatabase,
  serialization: SerializationOwner,
  stack: CoreStack | null,
): Promise<CoreRuntimeStartupRetirement> {
  const failures: unknown[] = [];
  try {
    await stack?.stopBackgroundWork();
  } catch (error) {
    failures.push(error);
  }
  if (database.isOpen) {
    try {
      await stack?.closeForDatabaseReplacement();
      database.close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (!database.isOpen) {
    try {
      serialization.release();
    } catch (error) {
      failures.push(error);
    }
  }
  return { failures, credentialCleanupSafe: !database.isOpen };
}

export const baselineCoreRuntimePlatformPolicy: CoreRuntimePlatformPolicy = Object.freeze({
  database: baselineDatabasePlatformPolicy,
  databaseSwitch: baselineDatabaseSwitchPlatformPolicy,
  portableArchive: baselinePortableArchivePlatformPolicy,
  readModelPublication: baselineReadModelPublication,
  createStackLifecycle: createCoreStackLifecycle,
  createDirectoryFileRead: () => ({ read: readDirectoryFileAtCut }),
  startDatabasePublication: (database: SqliteDatabase) => database.checkpointWriteAheadLog(),
  createComposition: (input: CoreRuntimeCompositionInput) => new BaselineCoreRuntimeComposition(input),
  retireUncomposedStartup: retireBaselineUncomposedStartup,
  waitForShutdown: waitForBaselineShutdown,
});

export const windowsCoreRuntimePlatformPolicy: CoreRuntimePlatformPolicy = Object.freeze({
  readerCancellationSettlementMs: WINDOWS_CLI_CANCELLATION_SETTLEMENT_MAX_MS,
  database: windowsDatabasePlatformPolicy,
  databaseSwitch: windowsDatabaseSwitchPlatformPolicy,
  portableArchive: windowsPortableArchivePlatformPolicy,
  readModelPublication: windowsReadModelPublication,
  createStackLifecycle: (input: CoreStackLifecycleFactoryInput) =>
    createWindowsCoreStackLifecycle({ ...input, database: requireWindowsSqliteCheckpointPort(input.database) }),
  createDirectoryFileRead: (database: SqliteDatabase): DirectoryFileReadPort => {
    const checkpoint = requireWindowsSqliteCheckpointPort(database);
    return {
      read: async (request) => {
        await checkpoint.waitForActiveWriteAheadLogCheckpoint(request.signal);
        return readDirectoryFileAtCut(request);
      },
    };
  },
  startDatabasePublication: (database: SqliteDatabase) => requireWindowsSqliteCheckpointPort(database).enableAutomaticWriteAheadLogCheckpoints(),
  createComposition: (input: CoreRuntimeCompositionInput) => new WindowsCoreRuntimeComposition(input),
  retireUncomposedStartup: (database: SqliteDatabase, serialization: SerializationOwner, stack: CoreStack | null) =>
    retireUnattachedWindowsCoreRuntime({ database, stack, serialization }),
  waitForShutdown: async (core: RunningCore) => {
    const shutdown = requireWindowsRunningCoreShutdown(core);
    let closing = false;
    const close = (): void => {
      if (closing) return;
      closing = true;
      shutdown.requestShutdown();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    try {
      await shutdown.closed;
    } finally {
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
    }
  },
});

/** The only runtime owner selector used by production composition. */
export function coreRuntimePlatformPolicyFor(platformKind: string): CoreRuntimePlatformPolicy {
  return platformKind === 'windows' ? windowsCoreRuntimePlatformPolicy : baselineCoreRuntimePlatformPolicy;
}
