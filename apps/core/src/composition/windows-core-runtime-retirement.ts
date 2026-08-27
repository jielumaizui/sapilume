import type { CoreStack } from './core-stack.js';
import { requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import { retireWindowsCoreStackDatabase, type WindowsDatabaseRetirementReceipt } from './windows-core-stack-lifecycle.js';

interface AsyncCloser {
  close(): Promise<void>;
}

export interface WindowsCoreRuntimeRetirementState {
  readonly runtimeCleared: boolean;
  readonly serverClosed: boolean;
  readonly watcherClosed: boolean;
  readonly ownerTargetsSettled: boolean;
  readonly retiredArtifactsClean: boolean;
  readonly serializationReleased: boolean;
  readonly terminalSafe: boolean;
}

/**
 * The single Windows root retirement owner. It never advances from ingress to
 * database owners, or from database owners to serialization, until the prior
 * phase has exact settlement proof.
 */
export class WindowsCoreRuntimeRetirement {
  private runtimeCleared = false;
  private serverClosed = false;
  private watcherClosed = false;
  private serializationReleased = false;
  private attempt: Promise<void> | null = null;
  private readonly retainedTargets = new Set<CoreStack>();
  private readonly retiredDatabaseArtifacts = new Set<string>();
  private readonly targetReceipts = new Map<CoreStack, WindowsDatabaseRetirementReceipt>();

  constructor(
    private readonly input: {
      readonly clearRuntime: () => void;
      readonly server: AsyncCloser;
      readonly watcher: AsyncCloser;
      readonly currentStack: () => CoreStack;
      readonly cleanupRetiredDatabaseArtifact: (path: string) => void;
      readonly releaseSerialization: () => void;
    },
  ) {}

  retainTarget(stack: CoreStack): void {
    this.retainedTargets.add(stack);
  }

  retainRetiredDatabaseArtifact(path: string): void {
    if (!path.endsWith('.pre-restore-committed')) throw new Error('WINDOWS_RETIRED_DATABASE_ARTIFACT_INVALID');
    this.retiredDatabaseArtifacts.add(path);
  }

  state(): WindowsCoreRuntimeRetirementState {
    const targets = this.targets();
    const ownerTargetsSettled = targets.every((stack) => this.targetReceipts.get(stack)?.serializationSafe === true);
    const retiredArtifactsClean = this.retiredDatabaseArtifacts.size === 0;
    return {
      runtimeCleared: this.runtimeCleared,
      serverClosed: this.serverClosed,
      watcherClosed: this.watcherClosed,
      ownerTargetsSettled,
      retiredArtifactsClean,
      serializationReleased: this.serializationReleased,
      terminalSafe: this.serverClosed && this.watcherClosed && ownerTargetsSettled && retiredArtifactsClean && this.serializationReleased,
    };
  }

  close(): Promise<void> {
    if (this.attempt !== null) return this.attempt;
    const attempt = this.retire().finally(() => {
      if (this.attempt === attempt) this.attempt = null;
    });
    this.attempt = attempt;
    return attempt;
  }

  private targets(): CoreStack[] {
    return [...new Set([this.input.currentStack(), ...this.retainedTargets])];
  }

  private async retire(): Promise<void> {
    const failures: unknown[] = [];
    if (!this.runtimeCleared) {
      try {
        this.input.clearRuntime();
        this.runtimeCleared = true;
      } catch (error) {
        failures.push(error);
      }
    }
    if (!this.serverClosed) {
      try {
        await this.input.server.close();
        this.serverClosed = true;
      } catch (error) {
        failures.push(error);
      }
    }
    if (!this.watcherClosed) {
      try {
        await this.input.watcher.close();
        this.watcherClosed = true;
      } catch (error) {
        failures.push(error);
      }
    }

    if (this.serverClosed && this.watcherClosed) {
      for (const stack of this.targets()) {
        const previous = this.targetReceipts.get(stack);
        if (previous?.serializationSafe === true) {
          if (previous.phase !== 'COMPLETE') failures.push(...previous.failures);
          continue;
        }
        const receipt = await retireWindowsCoreStackDatabase(stack, requireWindowsSqliteCheckpointPort(stack.db), previous);
        this.targetReceipts.set(stack, receipt);
        if (receipt.phase !== 'COMPLETE' || !receipt.serializationSafe) failures.push(...receipt.failures);
      }

      const ownerTargetsSettled = this.targets().every((stack) => this.targetReceipts.get(stack)?.serializationSafe === true);
      if (ownerTargetsSettled) {
        try {
          this.cleanupRetiredDatabaseArtifacts();
        } catch (error) {
          failures.push(error);
        }
      }
      if (ownerTargetsSettled && this.retiredDatabaseArtifacts.size === 0 && !this.serializationReleased) {
        try {
          this.input.releaseSerialization();
          this.serializationReleased = true;
        } catch (error) {
          failures.push(error);
        }
      }
    }

    if (failures.length > 0) throw new AggregateError(failures, 'WINDOWS_CORE_RUNTIME_RETIREMENT_FAILED');
    if (!this.state().terminalSafe) throw new Error('WINDOWS_CORE_RUNTIME_RETIREMENT_INCOMPLETE');
  }

  private cleanupRetiredDatabaseArtifacts(): void {
    const failures: unknown[] = [];
    for (const path of this.retiredDatabaseArtifacts) {
      try {
        this.input.cleanupRetiredDatabaseArtifact(path);
        this.retiredDatabaseArtifacts.delete(path);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'WINDOWS_RETIRED_DATABASE_CLEANUP_FAILED');
  }
}
