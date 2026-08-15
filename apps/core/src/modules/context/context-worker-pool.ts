import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ContextDeadlineExceeded,
  ContextIndexStale,
  ContextSelectionRejected,
  ContextSelectionUnavailable,
  type ContextCandidateSelection,
  type LiveRetrievalVectorState,
} from './context-contract.js';
import type { PreparedEmbeddingQuery } from './embedding-query-stage.js';
import {
  CONTEXT_WORKER_IPC_MAX_BYTES,
  CONTEXT_WORKER_POOL_DEFAULT_SIZE,
  CONTEXT_WORKER_POOL_MAX_SIZE,
  ContextWorkerResponseSchema,
  ipcBytes,
  type ContextWorkerRequest,
} from './worker/context-worker-protocol.js';

interface PendingSelection {
  readonly requestId: string;
  readonly generation: number;
  readonly resolve: (selection: ContextCandidateSelection) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface WorkerSlot {
  readonly child: ChildProcess;
  readonly generation: number;
  pending: PendingSelection | null;
  retiring: boolean;
  faulted: boolean;
}

export interface ContextWorkerPoolOptions {
  readonly databasePath: string;
  readonly workerEntryPath?: string | undefined;
  readonly defaultSize?: number | undefined;
  readonly maxSize?: number | undefined;
  readonly deadlineNowMs?: (() => number) | undefined;
}

type RetrievalWorkerSelectionInput = {
  readonly userId: string;
  readonly terms: readonly string[];
  readonly evaluatedAtMs: number;
  readonly limit: number;
  readonly deadlineMs: number;
  readonly vectorState: LiveRetrievalVectorState;
  readonly vectorQuery: PreparedEmbeddingQuery | null;
} & (
  | {
      readonly consumer: 'CONTEXT';
      readonly agentRegistrationId: string;
      readonly contextPermissionGeneration: number;
    }
  | { readonly consumer: 'GLOBAL_SEARCH' }
);

/** Core-owned bounded child pool; no request ever falls back to the main thread. */
export class ContextWorkerPool {
  private static readonly RESTART_BACKOFF_MS = 100;
  private readonly slots = new Set<WorkerSlot>();
  private readonly entryPath: string;
  private readonly defaultSize: number;
  private readonly maxSize: number;
  private readonly deadlineNowMs: () => number;
  private nextGeneration = 1;
  private closing = false;
  private consecutiveUnexpectedExits = 0;
  private replenishmentBlocked = false;
  private restartNotBeforeMs = 0;

  constructor(private readonly options: ContextWorkerPoolOptions) {
    this.entryPath = options.workerEntryPath
      ?? fileURLToPath(new URL('./worker/context-worker-entry.js', import.meta.url));
    this.defaultSize = options.defaultSize ?? CONTEXT_WORKER_POOL_DEFAULT_SIZE;
    this.maxSize = options.maxSize ?? CONTEXT_WORKER_POOL_MAX_SIZE;
    this.deadlineNowMs = options.deadlineNowMs ?? (() => performance.now());
    if (this.defaultSize < 1 || this.maxSize < this.defaultSize || this.maxSize > 2) {
      throw new ContextSelectionUnavailable();
    }
  }

  start(): void {
    if (this.closing) throw new ContextSelectionUnavailable();
    if (this.replenishmentBlocked) {
      if (this.deadlineNowMs() < this.restartNotBeforeMs) {
        throw new ContextSelectionUnavailable();
      }
      this.replenishmentBlocked = false;
      this.consecutiveUnexpectedExits = 0;
    }
    while (this.slots.size < this.defaultSize) this.spawn();
  }

  select(input: RetrievalWorkerSelectionInput): Promise<ContextCandidateSelection> {
    if (this.closing) return Promise.reject(new ContextSelectionUnavailable());
    try {
      this.start();
    } catch (error) {
      return Promise.reject(
        error instanceof ContextSelectionUnavailable
          ? error
          : new ContextSelectionUnavailable(error),
      );
    }
    const remainingMs = input.deadlineMs - this.deadlineNowMs();
    if (remainingMs <= 0) return Promise.reject(new ContextDeadlineExceeded());
    let slot = [...this.slots].find((candidate) => candidate.pending === null && !candidate.retiring);
    if (slot === undefined && this.slots.size < this.maxSize) slot = this.spawn();
    if (slot === undefined) return Promise.reject(new ContextSelectionUnavailable());
    const vectorQuery = input.vectorQuery === null ? null : {
      vectorBase64: Buffer.from(
        input.vectorQuery.vector.buffer,
        input.vectorQuery.vector.byteOffset,
        input.vectorQuery.vector.byteLength,
      ).toString('base64'),
      ...input.vectorQuery.admission,
      queryPermissionId: input.vectorQuery.queryPermissionId,
      queryPermissionGeneration: input.vectorQuery.queryPermissionGeneration,
    };
    const common = {
      kind: 'SELECT' as const,
      requestId: randomUUID(),
      generation: slot.generation,
      userId: input.userId,
      terms: [...input.terms],
      evaluatedAtMs: input.evaluatedAtMs,
      limit: input.limit,
      vectorQuery,
      vectorState: input.vectorState,
    };
    const request: ContextWorkerRequest = input.consumer === 'CONTEXT'
      ? {
          ...common,
          consumer: 'CONTEXT',
          agentRegistrationId: input.agentRegistrationId,
          contextPermissionGeneration: input.contextPermissionGeneration,
        }
      : { ...common, consumer: 'GLOBAL_SEARCH' };
    if (ipcBytes(request) > CONTEXT_WORKER_IPC_MAX_BYTES) {
      return Promise.reject(new ContextSelectionUnavailable());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.timeout(slot!, request.requestId), remainingMs);
      slot!.pending = { requestId: request.requestId, generation: slot!.generation, resolve, reject, timer };
      slot!.child.send(request, (error) => {
        if (error !== null) this.fail(slot!, new ContextSelectionUnavailable(error));
      });
    });
  }

  async close(): Promise<void> {
    const slots = [...this.slots];
    this.shutdown();
    await Promise.all(slots.map((slot) => new Promise<void>((resolve) => {
      slot.child.once('close', () => resolve());
    })));
  }

  /** Starts deterministic child retirement synchronously for constructor rollback. */
  shutdown(): void {
    if (this.closing) return;
    this.closing = true;
    const slots = [...this.slots];
    for (const slot of slots) {
      const pending = slot.pending;
      if (pending !== null) {
        clearTimeout(pending.timer);
        slot.pending = null;
        pending.reject(new ContextSelectionUnavailable());
      }
      slot.retiring = true;
      this.terminate(slot);
    }
  }

  private spawn(): WorkerSlot {
    const child = fork(this.entryPath, [this.options.databasePath], {
      env: {
        LANG: 'C',
        NODE_ENV: 'production',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
      },
      execArgv: ['--max-old-space-size=192'],
      serialization: 'json',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const slot: WorkerSlot = {
      child,
      generation: this.nextGeneration,
      pending: null,
      retiring: false,
      faulted: false,
    };
    this.nextGeneration += 1;
    this.slots.add(slot);
    child.on('message', (message: unknown) => this.receive(slot, message));
    child.once('error', (error) => this.fail(slot, new ContextSelectionUnavailable(error)));
    // `exit` releases capacity promptly; `close` also covers spawn errors that
    // never produce an exit event. `exited` is idempotent across both signals.
    child.once('exit', () => this.exited(slot));
    child.once('close', () => this.exited(slot));
    return slot;
  }

  private receive(slot: WorkerSlot, message: unknown): void {
    const pending = slot.pending;
    if (pending === null) return;
    if (ipcBytes(message) > CONTEXT_WORKER_IPC_MAX_BYTES) {
      this.fail(slot, new ContextSelectionUnavailable());
      return;
    }
    const parsed = ContextWorkerResponseSchema.safeParse(message);
    if (!parsed.success) {
      this.fail(slot, new ContextSelectionUnavailable());
      return;
    }
    if (parsed.data.requestId !== pending.requestId
      || parsed.data.generation !== pending.generation) return;
    clearTimeout(pending.timer);
    slot.pending = null;
    this.consecutiveUnexpectedExits = 0;
    this.replenishmentBlocked = false;
    this.restartNotBeforeMs = 0;
    if (parsed.data.outcome !== 'READY') {
      return pending.reject(
        parsed.data.outcome === 'INDEX_STALE'
          ? new ContextIndexStale()
          : new ContextSelectionRejected(),
      );
    }
    const result = parsed.data;
    pending.resolve({
      cognitionWatermark: String(result.trace.cognitionWatermark),
      contextWatermark: result.trace.contextWatermark,
      candidateRefs: result.candidateRefs,
      retrievalTrace: {
        ...result.trace,
        cognitionWatermark: String(result.trace.cognitionWatermark),
      },
    });
  }

  private timeout(slot: WorkerSlot, requestId: string): void {
    if (slot.pending?.requestId !== requestId) return;
    const pending = slot.pending;
    slot.pending = null;
    slot.retiring = true;
    pending.reject(new ContextDeadlineExceeded());
    this.terminate(slot);
  }

  private fail(slot: WorkerSlot, error: ContextSelectionUnavailable): void {
    slot.faulted = true;
    const pending = slot.pending;
    if (pending !== null) {
      clearTimeout(pending.timer);
      slot.pending = null;
      pending.reject(error);
    }
    if (!slot.retiring) {
      slot.retiring = true;
      this.terminate(slot);
    }
  }

  private exited(slot: WorkerSlot): void {
    if (!this.slots.has(slot)) return;
    const pending = slot.pending;
    const unexpected = !slot.retiring || slot.faulted;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending.reject(new ContextSelectionUnavailable());
    }
    slot.pending = null;
    this.slots.delete(slot);
    if (unexpected) {
      this.consecutiveUnexpectedExits += 1;
      if (this.consecutiveUnexpectedExits >= 2) {
        this.replenishmentBlocked = true;
        this.restartNotBeforeMs = this.deadlineNowMs() + ContextWorkerPool.RESTART_BACKOFF_MS;
      }
    }
    if (!this.closing && !this.replenishmentBlocked && this.slots.size < this.defaultSize) {
      this.spawn();
    }
  }

  private terminate(slot: WorkerSlot): void {
    if (slot.child.exitCode !== null || slot.child.signalCode !== null) return;
    slot.child.kill('SIGTERM');
    const kill = setTimeout(() => {
      if (slot.child.exitCode === null && slot.child.signalCode === null) {
        slot.child.kill('SIGKILL');
      }
    }, 100);
    kill.unref();
  }
}
