import { fstatSync } from 'node:fs';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { ownerOnlyDirectoryIdentity } from './fs-target-discipline.js';
import type { ActivePair } from './installation-lifecycle-contract.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { installContainerPath, installLogPath, type InstallLayout } from './install-layout.js';
import { decodeInstallOwnedActions } from './lifecycle-install-artifact.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import type { StableLauncherStoreView } from './stable-launcher-store.js';
import { WINDOWS_CLI_CANCELLATION_SETTLEMENT_MAX_MS } from '../adapters/agent-connector/cli-process-runner.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { requireSqliteCheckpointPort } from '../adapters/sqlite/database-checkpoint-contract.js';
import { pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import { requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import type { DirectoryFileReadPort } from '../modules/source-evidence/source-directory-contract.js';
import { readDirectoryFileAtCut } from '../modules/source-evidence/source-directory-scan-fs.js';
import type { CoreStack } from './core-stack.js';
import type { CoreStackLifecycleFactory, CoreStackLifecycleFactoryInput } from './core-stack-contract.js';
import { createCoreStackLifecycle } from './core-stack-lifecycle.js';
import {
  baselineDatabasePlatformPolicy,
  macOSDatabasePlatformPolicy,
  type DatabasePlatformPolicy,
  windowsDatabasePlatformPolicy,
} from './database-platform-policy.js';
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

interface InitialInstallLogAttestation {
  readonly layout: InstallLayout;
  readonly control: StableLauncherStoreView['launcherControl'];
  readonly pair: ActivePair;
  readonly operationToken: string | null;
}

function attestBaselineInitialInstallLogs({ layout, control, pair, operationToken }: InitialInstallLogAttestation): void {
  const invalid = (detail: string): Error => new Error(detail);
  const storePath = layout.lifecycleStorePath;
  if (control.operationControl?.kindToken === 'INSTALL' && control.launcherView?.launchAttempt?.phase === 'TARGET') {
    const fullStore = new InstallationLifecycleStore(storePath).read();
    const operation = fullStore?.coordinatorPayload.currentOperation;
    if (
      fullStore === null ||
      canonicalJsonScj1(fullStore.launcherControl, invalid) !== canonicalJsonScj1(control, invalid) ||
      operation?.kind !== 'INSTALL' ||
      operation.operationId !== operationToken ||
      operation.phasePayload.phase !== 'RESTART_VERIFYING' ||
      operation.phasePayload.operationArtifact === null
    ) {
      throw new Error('INSTALL_INITIAL_LOG_LAUNCH_CONTEXT_STALE');
    }
    const artifactContext = {
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: 'INSTALL' as const,
      operationsRoot: fullStore.coordinatorPayload.roots.operationsRoot,
    };
    const facts = readLifecycleOperationFacts(artifactContext);
    if (canonicalJsonScj1(facts['targetPair'], invalid) !== canonicalJsonScj1(pair, invalid)) throw new Error('INSTALL_INITIAL_LOG_PAIR_STALE');
    const actions = readLifecycleActionPlan({ ...artifactContext, planRef: facts['cleanupPlanRef'] });
    const ownership = decodeInstallOwnedActions(actions, layout, 'darwin');
    for (const log of ownership.initialLogs) {
      ownerOnlyDirectoryIdentity(installContainerPath(layout, 'LOGS_PARENT'), invalid, log.logsRootIdentity);
      const file = secureNativeFiles.describeOwnerOnlyRegularFile(installLogPath(layout, log.stream), true);
      const descriptor = fstatSync(log.stream === 'STDOUT' ? 1 : 2, { bigint: true });
      if (
        !descriptor.isFile() ||
        descriptor.nlink !== 1n ||
        descriptor.dev !== file.dev ||
        descriptor.ino !== file.ino ||
        file.ino.toString() !== log.fileIdentity.inodeDecimal
      ) {
        throw new Error('INSTALL_INITIAL_LOG_DESCRIPTOR_MISMATCH');
      }
    }
  }
}

export interface CoreRuntimePlatformPolicy {
  attestInitialInstallLogs(input: InitialInstallLogAttestation): void;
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
  let close!: () => void;
  try {
    await new Promise<void>((resolveShutdown, rejectShutdown) => {
      let closing = false;
      close = (): void => {
        if (closing) return;
        closing = true;
        void core.close().then(resolveShutdown, (error: unknown) => {
          const readers = pendingDatabaseChildren(error);
          if (readers.length === 0) {
            rejectShutdown(error);
            return;
          }
          process.stderr.write('[sapilume] Core shutdown retained its lock while database children retire\n');
          void Promise.all(readers.map((reader) => reader.settlement))
            .then(() => core.close())
            .then(resolveShutdown, rejectShutdown);
        });
      };
      process.on('SIGINT', close);
      process.on('SIGTERM', close);
    });
  } finally {
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
  }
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
  attestInitialInstallLogs: attestBaselineInitialInstallLogs,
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

export const macOSCoreRuntimePlatformPolicy: CoreRuntimePlatformPolicy = Object.freeze({
  ...baselineCoreRuntimePlatformPolicy,
  database: macOSDatabasePlatformPolicy,
  createStackLifecycle: (input: CoreStackLifecycleFactoryInput) =>
    createCoreStackLifecycle({ ...input, databasePublication: requireSqliteCheckpointPort(input.database) }),
  startDatabasePublication: (database: SqliteDatabase) => requireSqliteCheckpointPort(database).enableAutomaticWriteAheadLogCheckpoints(),
  createComposition: (input: CoreRuntimeCompositionInput) => new BaselineCoreRuntimeComposition(input, macOSDatabasePlatformPolicy.openDatabase),
});

export const windowsCoreRuntimePlatformPolicy: CoreRuntimePlatformPolicy = Object.freeze({
  // Windows service startup does not redirect process stdout/stderr to INSTALL-owned logs.
  attestInitialInstallLogs: () => undefined,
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
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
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
  if (platformKind === 'windows') return windowsCoreRuntimePlatformPolicy;
  if (platformKind === 'macos' || platformKind === 'darwin') return macOSCoreRuntimePlatformPolicy;
  return baselineCoreRuntimePlatformPolicy;
}
