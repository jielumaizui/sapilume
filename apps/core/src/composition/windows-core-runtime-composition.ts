import type { BackupRestoreRoutes } from '../adapters/loopback-http/server.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { type DatabaseChildRetirement, pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import { requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import { supportErrorCode } from '../support/error-code.js';
import type {
  CoreRuntimeComposition,
  CoreRuntimeCompositionInput,
  CoreRuntimeIngress,
  CoreRuntimeStartupRetirement,
  RunningCore,
  SerializationOwner,
} from './running-core-lifecycle.js';
import { WindowsCoreRuntimeRetirement } from './windows-core-runtime-retirement.js';
import { retireUnattachedWindowsDatabase, retireWindowsCoreStackDatabase, type WindowsDatabaseRetirementReceipt } from './windows-core-stack-lifecycle.js';
import { cleanupRetiredWindowsDatabaseArtifact } from './windows-database-switch.js';
import { createWindowsOnlineBackupRestore, windowsOnlineRestoreSwitchPort } from './windows-online-backup-restore.js';

interface WindowsRunningCoreShutdownPort {
  readonly closed: Promise<void>;
  requestShutdown(): void;
}

export function requireWindowsRunningCoreShutdown(core: RunningCore): WindowsRunningCoreShutdownPort {
  const candidate = core as RunningCore & Partial<WindowsRunningCoreShutdownPort>;
  if (!(candidate.closed instanceof Promise) || typeof candidate.requestShutdown !== 'function') {
    throw new Error('WINDOWS_CORE_SHUTDOWN_PORT_REQUIRED');
  }
  return candidate as RunningCore & WindowsRunningCoreShutdownPort;
}

function appendUnique(target: unknown[], values: readonly unknown[]): void {
  for (const value of values) if (!target.includes(value)) target.push(value);
}

/** Canonical retirement for startup failures before an ingress owner exists. */
export async function retireUnattachedWindowsCoreRuntime(input: {
  readonly database: SqliteDatabase;
  readonly stack: CoreRuntimeCompositionInput['live']['stack'] | null;
  readonly serialization: SerializationOwner;
}): Promise<CoreRuntimeStartupRetirement> {
  const failures: unknown[] = [];
  if (input.stack !== null) {
    const database = requireWindowsSqliteCheckpointPort(input.database);
    let receipt: WindowsDatabaseRetirementReceipt | undefined;
    for (let attempt = 0; attempt < 2 && receipt?.serializationSafe !== true; attempt += 1) {
      receipt = await retireWindowsCoreStackDatabase(input.stack, database, receipt);
      appendUnique(failures, receipt.failures);
    }
    if (receipt?.serializationSafe !== true) {
      appendUnique(failures, [new Error('WINDOWS_CORE_STARTUP_RETIREMENT_INCOMPLETE')]);
      return { failures, credentialCleanupSafe: false };
    }
  } else {
    const database = requireWindowsSqliteCheckpointPort(input.database);
    let receipt: WindowsDatabaseRetirementReceipt | undefined;
    for (let attempt = 0; attempt < 2 && receipt?.serializationSafe !== true; attempt += 1) {
      receipt = await retireUnattachedWindowsDatabase(database, receipt);
      appendUnique(failures, receipt.failures);
    }
    if (receipt?.serializationSafe !== true) {
      appendUnique(failures, [new Error('WINDOWS_CORE_STARTUP_RETIREMENT_INCOMPLETE')]);
      return { failures, credentialCleanupSafe: false };
    }
  }
  try {
    input.serialization.release();
    return { failures, credentialCleanupSafe: true };
  } catch (error) {
    appendUnique(failures, [error]);
    return { failures, credentialCleanupSafe: false };
  }
}

/**
 * Windows runtime composition only. Retirement, restore switching and database
 * cleanup remain with their existing canonical owners.
 */
export class WindowsCoreRuntimeComposition implements CoreRuntimeComposition {
  readonly backupRestore: BackupRestoreRoutes;
  private retirement: WindowsCoreRuntimeRetirement | null = null;
  private ingressCleanupBlocked = false;
  private readonly pendingTargets = new Map<CoreRuntimeCompositionInput['live']['stack'], WindowsDatabaseRetirementReceipt | undefined>();
  private readonly pendingDatabases = new Map<SqliteDatabase, WindowsDatabaseRetirementReceipt | undefined>();
  private readonly pendingArtifacts = new Set<string>();
  private readonly pendingDatabaseChildren = new Set<DatabaseChildRetirement>();
  private shutdown: (() => void) | null = null;
  private shutdownPending = false;

  constructor(private readonly input: CoreRuntimeCompositionInput) {
    this.backupRestore = createWindowsOnlineBackupRestore({
      backupDeps: input.backupDeps,
      statusAdmission: input.admissionGate,
      live: input.live,
      buildStack: input.buildStack,
      prepareLiveStackPublication: input.prepareLiveStackPublication,
      migrationsDir: input.migrationsDir,
      installationId: input.installationId,
      activeControlCenterPort: input.activeControlCenterPort,
      durableWorkPollIntervalMs: input.durableWorkPollIntervalMs,
      restoreSwitch: windowsOnlineRestoreSwitchPort,
      retainRetirementTarget: (stack, receipt) => this.retainTarget(stack, receipt),
      retainUnattachedDatabase: (database, receipt) => this.retainDatabase(database, receipt),
      retainDatabaseChild: (reader) => {
        if (this.retirement === null) this.pendingDatabaseChildren.add(reader);
        else this.retirement.retainDatabaseChild(reader);
      },
      retainRetiredDatabaseArtifact: (path) => this.retainArtifact(path),
      scheduleFailClosedShutdown: () => {
        input.admissionGate.close();
        this.scheduleGracefulExit();
      },
    });
  }

  scheduleGracefulExit(): void {
    if (this.shutdown === null) {
      this.shutdownPending = true;
      return;
    }
    this.shutdown();
  }

  schedulePortableRestoreRestart(): void {
    try {
      this.input.queueServiceRestart?.();
    } catch (error) {
      process.stderr.write(`[sapilume] portable restore service restart could not queue (${supportErrorCode(error)})\n`);
    }
    this.scheduleGracefulExit();
  }

  async closeFailedIngress(ingress: CoreRuntimeIngress): Promise<void> {
    const failures: unknown[] = [];
    try {
      await ingress.server.close();
    } catch (error) {
      failures.push(error);
    }
    try {
      await ingress.watcher.close();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) {
      this.ingressCleanupBlocked = true;
      throw new AggregateError(failures, 'CONTROL_CENTER_INGRESS_CLEANUP_FAILED');
    }
  }

  attachIngress(ingress: CoreRuntimeIngress): void {
    if (this.retirement !== null) throw new Error('CORE_RUNTIME_INGRESS_ALREADY_ATTACHED');
    const retirement = new WindowsCoreRuntimeRetirement({
      clearRuntime: this.input.clearPublishedRuntime,
      server: ingress.server,
      watcher: ingress.watcher,
      currentStack: () => this.input.live.stack,
      cleanupRetiredDatabaseArtifact: cleanupRetiredWindowsDatabaseArtifact,
      releaseSerialization: () => this.input.serialization.release(),
    });
    for (const [target, receipt] of this.pendingTargets) retirement.retainTarget(target, receipt);
    for (const [database, receipt] of this.pendingDatabases) retirement.retainUnattachedDatabase(database, receipt);
    for (const path of this.pendingArtifacts) retirement.retainRetiredDatabaseArtifact(path);
    for (const reader of this.pendingDatabaseChildren) retirement.retainDatabaseChild(reader);
    this.pendingTargets.clear();
    this.pendingDatabases.clear();
    this.pendingArtifacts.clear();
    this.pendingDatabaseChildren.clear();
    this.retirement = retirement;
  }

  running(input: { readonly url: string; readonly port: number; readonly dataDir: string }): RunningCore {
    const retirement = this.retirement;
    if (retirement === null) throw new Error('CORE_RUNTIME_INGRESS_ABSENT');
    let fullyClosed = false;
    let closeAttempt: Promise<void> | null = null;
    let resolveClosed!: () => void;
    let rejectClosed!: (error: unknown) => void;
    const closed = new Promise<void>((resolve, reject) => {
      resolveClosed = resolve;
      rejectClosed = reject;
    });
    void closed.catch(() => undefined);
    const close = (): Promise<void> => {
      if (fullyClosed) return Promise.resolve();
      if (closeAttempt !== null) return closeAttempt;
      const attempt = retirement.close().then(
        () => {
          fullyClosed = true;
          resolveClosed();
        },
        (error: unknown) => {
          closeAttempt = null;
          throw error;
        },
      );
      closeAttempt = attempt;
      return attempt;
    };
    let shutdownRequested = false;
    const requestShutdown = (): void => {
      if (shutdownRequested) return;
      shutdownRequested = true;
      setImmediate(() => {
        void (async () => {
          let terminalError: unknown;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              await close();
              return;
            } catch (error) {
              terminalError = error;
            }
          }
          if (!retirement.state().terminalSafe) {
            process.stderr.write(`[sapilume] graceful shutdown remains fail-closed (${supportErrorCode(terminalError)})\n`);
          }
          const readers = pendingDatabaseChildren(terminalError);
          if (readers.length > 0) {
            void Promise.all(readers.map((reader) => reader.settlement)).then(() => {
              shutdownRequested = false;
              requestShutdown();
            });
            return;
          }
          rejectClosed(terminalError);
        })();
      });
    };
    this.shutdown = requestShutdown;
    if (this.shutdownPending) requestShutdown();
    const owner = this;
    return {
      ...input,
      closed,
      requestShutdown,
      get stack() {
        return owner.input.live.stack;
      },
      close,
    } as RunningCore & WindowsRunningCoreShutdownPort;
  }

  async retireStartupFailure(): Promise<CoreRuntimeStartupRetirement> {
    const failures: unknown[] = [];
    if (this.retirement !== null) {
      for (let attempt = 0; attempt < 2 && !this.retirement.state().terminalSafe; attempt += 1) {
        try {
          await this.retirement.close();
        } catch (error) {
          appendUnique(failures, [error]);
        }
      }
      const terminalSafe = this.retirement.state().terminalSafe;
      if (!terminalSafe) appendUnique(failures, [new Error('WINDOWS_CORE_STARTUP_RETIREMENT_INCOMPLETE')]);
      return { failures, credentialCleanupSafe: terminalSafe };
    }
    if (this.ingressCleanupBlocked) {
      return { failures: [new Error('WINDOWS_CORE_STARTUP_RETIREMENT_INCOMPLETE')], credentialCleanupSafe: false };
    }

    return retireUnattachedWindowsCoreRuntime({
      database: this.input.live.stack.db,
      stack: this.input.live.stack,
      serialization: this.input.serialization,
    });
  }

  private retainTarget(stack: CoreRuntimeCompositionInput['live']['stack'], receipt?: WindowsDatabaseRetirementReceipt): void {
    if (this.retirement === null) this.pendingTargets.set(stack, receipt ?? this.pendingTargets.get(stack));
    else this.retirement.retainTarget(stack, receipt);
  }

  private retainDatabase(database: SqliteDatabase, receipt?: WindowsDatabaseRetirementReceipt): void {
    if (this.retirement === null) this.pendingDatabases.set(database, receipt ?? this.pendingDatabases.get(database));
    else this.retirement.retainUnattachedDatabase(database, receipt);
  }

  private retainArtifact(path: string): void {
    if (this.retirement === null) this.pendingArtifacts.add(path);
    else this.retirement.retainRetiredDatabaseArtifact(path);
  }
}
