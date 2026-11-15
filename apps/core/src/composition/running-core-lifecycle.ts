import { openDatabase as openBaselineDatabase } from '../adapters/sqlite/database.js';
import type { BackupRestoreRoutes } from '../adapters/loopback-http/server.js';
import { type DatabaseChildRetirement, pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { BackupCreateDeps } from './backup-restore.js';
import type { CoreStack } from './core-stack.js';
import { createOnlineBackupRestore } from './online-backup-restore.js';
import type { WebSessionBootstrap } from './web-session-bootstrap.js';

export interface AsyncCloser {
  close(): Promise<void>;
}

export interface SerializationOwner {
  release(): void;
}

export interface RunningCore {
  readonly url: string;
  readonly port: number;
  readonly dataDir: string;
  /** The composition's current owner graph. */
  readonly stack: CoreStack;
  close(): Promise<void>;
}

export interface CoreRuntimeIngress {
  readonly server: AsyncCloser;
  readonly watcher: AsyncCloser;
}

export interface CoreRuntimeCompositionInput {
  readonly backupDeps: BackupCreateDeps;
  readonly live: { stack: CoreStack };
  readonly buildStack: (database: CoreStack['db']) => CoreStack;
  readonly rewireServerStack: (stack: CoreStack) => void;
  /** Prepares every fallible binding before a Windows file commit; the returned transition is idempotent and non-throwing. */
  readonly prepareLiveStackPublication: (stack: CoreStack) => () => void;
  readonly sessionBootstrap: WebSessionBootstrap;
  readonly migrationsDir: string;
  readonly installationId: string;
  readonly activeControlCenterPort: () => number;
  readonly durableWorkPollIntervalMs: number;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly clearPublishedRuntime: () => void;
  readonly serialization: SerializationOwner;
  readonly queueServiceRestart?: (() => void) | undefined;
}

export interface CoreRuntimeStartupRetirement {
  readonly failures: readonly unknown[];
  readonly credentialCleanupSafe: boolean;
}

export interface CoreRuntimeComposition {
  readonly backupRestore: BackupRestoreRoutes;
  scheduleGracefulExit(): void;
  schedulePortableRestoreRestart(): void;
  closeFailedIngress(ingress: CoreRuntimeIngress): Promise<void>;
  attachIngress(ingress: CoreRuntimeIngress): void;
  running(input: { readonly url: string; readonly port: number; readonly dataDir: string }): RunningCore;
  retireStartupFailure(): Promise<CoreRuntimeStartupRetirement>;
}

async function closeIngress(ingress: CoreRuntimeIngress): Promise<readonly unknown[]> {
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
  return failures;
}

/** Owns baseline ingress, resource retirement and serialization until cleanup completes. */
export class BaselineCoreRuntimeComposition implements CoreRuntimeComposition {
  readonly backupRestore: BackupRestoreRoutes;
  private ingress: CoreRuntimeIngress | null = null;
  private runtimeCleared = false;
  private serverClosed = false;
  private watcherClosed = false;
  private backgroundStopped = false;
  private databaseClosed = false;
  private serializationReleased = false;
  private fullyClosed = false;
  private closeAttempt: Promise<void> | null = null;
  private gracefulExit: (() => void) | null = null;
  private readonly pendingRetirements = new Map<CoreStack['db'], CoreStack | null>();
  private readonly databaseChildren = new Set<DatabaseChildRetirement>();

  constructor(
    private readonly input: CoreRuntimeCompositionInput,
    openDatabase: typeof openBaselineDatabase = openBaselineDatabase,
  ) {
    this.backupRestore = createOnlineBackupRestore({
      openDatabase,
      backupDeps: input.backupDeps,
      statusAdmission: input.admissionGate,
      live: input.live,
      buildStack: input.buildStack,
      rewireServerStack: input.rewireServerStack,
      sessionBootstrap: input.sessionBootstrap,
      migrationsDir: input.migrationsDir,
      installationId: input.installationId,
      activeControlCenterPort: input.activeControlCenterPort,
      durableWorkPollIntervalMs: input.durableWorkPollIntervalMs,
      retainRetirementTarget: (database, stack) => this.pendingRetirements.set(database, stack),
      retainDatabaseChild: (reader) => this.databaseChildren.add(reader),
      scheduleFailClosedShutdown: () => {
        input.admissionGate.close();
        this.scheduleGracefulExit();
      },
    });
  }

  scheduleGracefulExit(): void {
    this.gracefulExit?.();
  }

  schedulePortableRestoreRestart(): void {
    this.scheduleGracefulExit();
  }

  async closeFailedIngress(ingress: CoreRuntimeIngress): Promise<void> {
    const failures = await closeIngress(ingress);
    if (failures.length > 0) throw new AggregateError(failures, 'CONTROL_CENTER_INGRESS_CLEANUP_FAILED');
  }

  attachIngress(ingress: CoreRuntimeIngress): void {
    if (this.ingress !== null) throw new Error('CORE_RUNTIME_INGRESS_ALREADY_ATTACHED');
    this.ingress = ingress;
  }

  running(input: { readonly url: string; readonly port: number; readonly dataDir: string }): RunningCore {
    if (this.ingress === null) throw new Error('CORE_RUNTIME_INGRESS_ABSENT');
    const close = (): Promise<void> => {
      if (this.fullyClosed) return Promise.resolve();
      if (this.closeAttempt !== null) return this.closeAttempt;
      const attempt = this.closeRuntime().then(
        () => {
          this.fullyClosed = true;
        },
        (error: unknown) => {
          this.closeAttempt = null;
          throw error;
        },
      );
      this.closeAttempt = attempt;
      return attempt;
    };
    this.gracefulExit = () => {
      setImmediate(() => {
        void close().catch((error) => {
          process.stderr.write(`[sapilume] Core graceful exit failed (${error instanceof Error ? error.message : String(error)})\n`);
          const readers = pendingDatabaseChildren(error);
          if (readers.length > 0) {
            void Promise.all(readers.map((reader) => reader.settlement))
              .then(() => close())
              .catch((retryError) => {
                process.stderr.write(
                  `[sapilume] Core retirement after database child close failed (${retryError instanceof Error ? retryError.message : String(retryError)})\n`,
                );
              });
          }
        });
      });
    };
    const owner = this;
    return {
      ...input,
      get stack() {
        return owner.input.live.stack;
      },
      close,
    };
  }

  async retireStartupFailure(): Promise<CoreRuntimeStartupRetirement> {
    const failures: unknown[] = [];
    await this.closeAttachedIngress(failures);
    await this.stopBackgroundWork(failures);
    this.clearRuntime(failures);
    await this.closeDatabase(failures);
    this.checkDatabaseChildren(failures);
    this.releaseSerialization(failures);
    return { failures, credentialCleanupSafe: this.databaseClosed && this.ingressClosed && this.databaseChildren.size === 0 };
  }

  private async closeRuntime(): Promise<void> {
    const failures: unknown[] = [];
    this.clearRuntime(failures);
    await this.closeAttachedIngress(failures);
    await this.stopBackgroundWork(failures);
    await this.closeDatabase(failures);
    this.checkDatabaseChildren(failures);
    this.releaseSerialization(failures);
    if (failures.length > 0) throw new AggregateError(failures, 'CORE_SHUTDOWN_CLEANUP_FAILED');
  }

  private clearRuntime(failures: unknown[]): void {
    if (this.runtimeCleared) return;
    try {
      this.input.clearPublishedRuntime();
      this.runtimeCleared = true;
    } catch (error) {
      failures.push(error);
    }
  }

  private async closeAttachedIngress(failures: unknown[]): Promise<void> {
    if (this.ingress === null) return;
    if (!this.serverClosed) {
      try {
        await this.ingress.server.close();
        this.serverClosed = true;
      } catch (error) {
        failures.push(error);
      }
    }
    if (!this.watcherClosed) {
      try {
        await this.ingress.watcher.close();
        this.watcherClosed = true;
      } catch (error) {
        failures.push(error);
      }
    }
  }

  private async stopBackgroundWork(failures: unknown[]): Promise<void> {
    if (this.backgroundStopped) return;
    try {
      await this.input.live.stack.stopBackgroundWork();
      this.backgroundStopped = true;
    } catch (error) {
      failures.push(error);
    }
  }

  private get ingressClosed(): boolean {
    return this.ingress === null || (this.serverClosed && this.watcherClosed);
  }

  private async closeDatabase(failures: unknown[]): Promise<void> {
    if (this.databaseClosed || !this.ingressClosed) return;
    const targets = new Map(this.pendingRetirements);
    targets.set(this.input.live.stack.db, this.input.live.stack);
    for (const [database, stack] of targets) {
      if (!database.isOpen) {
        this.pendingRetirements.delete(database);
        continue;
      }
      try {
        await stack?.closeForDatabaseReplacement();
        database.close();
        this.pendingRetirements.delete(database);
      } catch (error) {
        this.pendingRetirements.set(database, stack);
        failures.push(error);
      }
    }
    this.databaseClosed = !this.input.live.stack.db.isOpen && this.pendingRetirements.size === 0;
  }

  private releaseSerialization(failures: unknown[]): void {
    if (this.serializationReleased || !this.databaseClosed || !this.ingressClosed || this.databaseChildren.size > 0) return;
    try {
      this.input.serialization.release();
      this.serializationReleased = true;
    } catch (error) {
      failures.push(error);
    }
  }

  private checkDatabaseChildren(failures: unknown[]): void {
    for (const reader of this.databaseChildren) {
      if (reader.terminationConfirmed) this.databaseChildren.delete(reader);
      else failures.push(reader);
    }
  }
}
