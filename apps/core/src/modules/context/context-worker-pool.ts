import { type ChildProcess, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { type LiveRetrievalVectorState, type PreRerankCandidateSelection } from './context-contract.js';
import { ContextDeadlineExceeded, ContextIndexStale, ContextSelectionRejected, ContextSelectionUnavailable } from './context-errors.js';
import type { PreparedEmbeddingQuery } from './embedding-query-stage.js';
import {
  CONTEXT_WORKER_IPC_MAX_BYTES,
  CONTEXT_WORKER_POOL_DEFAULT_SIZE,
  CONTEXT_WORKER_POOL_MAX_SIZE,
  type ContextWorkerRequest,
  type ContextWorkerResponse,
  ContextWorkerResponseSchema,
  ipcBytes,
} from './worker/context-worker-protocol.js';

interface PendingRequest {
  readonly requestId: string;
  readonly generation: number;
  readonly resolve: (response: ContextWorkerResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface WorkerSlot {
  readonly child: ChildProcess;
  readonly closed: Promise<void>;
  readonly generation: number;
  exited: boolean;
  killTimer: NodeJS.Timeout | null;
  readonly terminationFailures: unknown[];
  pending: PendingRequest | null;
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

type RetrievalWorkerIdentity =
  | {
      readonly consumer: 'CONTEXT';
      readonly userId: string;
      readonly agentRegistrationId: string;
      readonly contextPermissionGeneration: number;
      readonly weightMode?: 'EQUAL' | 'LEXICAL_HEAVY' | 'VECTOR_HEAVY';
    }
  | { readonly consumer: 'GLOBAL_SEARCH'; readonly userId: string }
  | {
      readonly consumer: 'WORKSHOP_ANALYSIS';
      readonly userId: string;
      readonly executionId: string;
      readonly inputCutDigest: string;
      readonly permissionId: string;
      readonly permissionGeneration: number;
      readonly weightMode?: 'EQUAL' | 'LEXICAL_HEAVY' | 'VECTOR_HEAVY';
    };

export type RetrievalWorkerSelectionInput = {
  readonly terms: readonly string[];
  readonly evaluatedAtMs: number;
  readonly limit: number;
  readonly deadlineMs: number;
  readonly vectorState: LiveRetrievalVectorState;
  readonly vectorQuery: PreparedEmbeddingQuery | null;
} & RetrievalWorkerIdentity;

export type RetrievalWorkerPairSelectionInput = Omit<Extract<RetrievalWorkerSelectionInput, { consumer: 'CONTEXT' }>, 'weightMode'> & {
  readonly arms: readonly [
    { readonly weightMode: 'EQUAL' | 'LEXICAL_HEAVY' | 'VECTOR_HEAVY'; readonly vectorEnabled: boolean },
    { readonly weightMode: 'EQUAL' | 'LEXICAL_HEAVY' | 'VECTOR_HEAVY'; readonly vectorEnabled: boolean },
  ];
};

export type RetrievalWorkerRecheckInput = {
  readonly selection: PreRerankCandidateSelection;
  readonly recheckedAtMs: number;
  readonly deadlineMs: number;
  readonly exactCutOnly?: boolean;
} & RetrievalWorkerIdentity;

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
  private windowsCloseAttempt: Promise<void> | null = null;
  private readonly replenishmentFailures: unknown[] = [];

  constructor(private readonly options: ContextWorkerPoolOptions) {
    this.entryPath = options.workerEntryPath ?? fileURLToPath(new URL('./worker/context-worker-entry.js', import.meta.url));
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
    this.replenish();
  }

  select(input: RetrievalWorkerSelectionInput): Promise<PreRerankCandidateSelection> {
    let available: { slot: WorkerSlot; remainingMs: number };
    try {
      available = this.availableSlot(input.deadlineMs);
    } catch (error) {
      return Promise.reject(
        error instanceof ContextSelectionUnavailable || error instanceof ContextDeadlineExceeded ? error : new ContextSelectionUnavailable(error),
      );
    }
    const { slot, remainingMs } = available;
    const vectorQuery = wireVectorQuery(input.vectorQuery);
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
    const request: ContextWorkerRequest =
      input.consumer === 'CONTEXT'
        ? {
            ...common,
            consumer: 'CONTEXT',
            agentRegistrationId: input.agentRegistrationId,
            contextPermissionGeneration: input.contextPermissionGeneration,
            ...(input.weightMode === undefined ? {} : { weightMode: input.weightMode }),
          }
        : input.consumer === 'WORKSHOP_ANALYSIS'
          ? {
              ...common,
              consumer: 'WORKSHOP_ANALYSIS',
              executionId: input.executionId,
              inputCutDigest: input.inputCutDigest,
              permissionId: input.permissionId,
              permissionGeneration: input.permissionGeneration,
              ...(input.weightMode === undefined ? {} : { weightMode: input.weightMode }),
            }
          : { ...common, consumer: 'GLOBAL_SEARCH' };
    if (ipcBytes(request) > CONTEXT_WORKER_IPC_MAX_BYTES) {
      return Promise.reject(new ContextSelectionUnavailable());
    }
    return this.dispatch(slot, request, remainingMs, (response) => {
      if (response.outcome !== 'READY') {
        if (response.outcome === 'INDEX_STALE') throw new ContextIndexStale();
        if (response.outcome === 'REJECTED') throw new ContextSelectionRejected();
        throw new ContextSelectionUnavailable();
      }
      return decodeSelection(response);
    });
  }

  selectPair(input: RetrievalWorkerPairSelectionInput): Promise<readonly [PreRerankCandidateSelection, PreRerankCandidateSelection]> {
    let available: { slot: WorkerSlot; remainingMs: number };
    try {
      available = this.availableSlot(input.deadlineMs);
    } catch (error) {
      return Promise.reject(
        error instanceof ContextSelectionUnavailable || error instanceof ContextDeadlineExceeded ? error : new ContextSelectionUnavailable(error),
      );
    }
    const { slot, remainingMs } = available;
    const request: ContextWorkerRequest = {
      kind: 'SELECT_PAIR',
      requestId: randomUUID(),
      generation: slot.generation,
      consumer: 'CONTEXT',
      userId: input.userId,
      agentRegistrationId: input.agentRegistrationId,
      contextPermissionGeneration: input.contextPermissionGeneration,
      terms: [...input.terms],
      evaluatedAtMs: input.evaluatedAtMs,
      limit: input.limit,
      vectorState: input.vectorState,
      vectorQuery: wireVectorQuery(input.vectorQuery),
      arms: [...input.arms],
    };
    if (input.limit > 80 || ipcBytes(request) > CONTEXT_WORKER_IPC_MAX_BYTES) {
      return Promise.reject(new ContextSelectionUnavailable());
    }
    return this.dispatch(slot, request, remainingMs, (response) => {
      if (response.outcome !== 'PAIR_READY') {
        if (response.outcome === 'INDEX_STALE') throw new ContextIndexStale();
        if (response.outcome === 'REJECTED') throw new ContextSelectionRejected();
        throw new ContextSelectionUnavailable();
      }
      return [decodeSelection(response.baseline), decodeSelection(response.candidate)] as const;
    });
  }

  recheck(input: RetrievalWorkerRecheckInput): Promise<boolean> {
    let available: { slot: WorkerSlot; remainingMs: number };
    try {
      available = this.availableSlot(input.deadlineMs);
    } catch (error) {
      return Promise.reject(
        error instanceof ContextSelectionUnavailable || error instanceof ContextDeadlineExceeded ? error : new ContextSelectionUnavailable(error),
      );
    }
    const { slot, remainingMs } = available;
    const common = {
      kind: 'RECHECK' as const,
      requestId: randomUUID(),
      generation: slot.generation,
      userId: input.userId,
      recheckedAtMs: input.recheckedAtMs,
      cognitionWatermark: Number(input.selection.cognitionWatermark),
      contextWatermark: input.selection.contextWatermark,
      deletionGeneration: input.selection.retrievalTrace.deletionGeneration,
      candidateRefs: [...input.selection.candidateRefs],
      ...(input.exactCutOnly === undefined ? {} : { exactCutOnly: input.exactCutOnly }),
    };
    const request: ContextWorkerRequest =
      input.consumer === 'CONTEXT'
        ? {
            ...common,
            consumer: 'CONTEXT',
            agentRegistrationId: input.agentRegistrationId,
            contextPermissionGeneration: input.contextPermissionGeneration,
          }
        : input.consumer === 'WORKSHOP_ANALYSIS'
          ? {
              ...common,
              consumer: 'WORKSHOP_ANALYSIS',
              executionId: input.executionId,
              inputCutDigest: input.inputCutDigest,
              permissionId: input.permissionId,
              permissionGeneration: input.permissionGeneration,
            }
          : { ...common, consumer: 'GLOBAL_SEARCH' };
    if (ipcBytes(request) > CONTEXT_WORKER_IPC_MAX_BYTES) {
      return Promise.reject(new ContextSelectionUnavailable());
    }
    return this.dispatch(slot, request, remainingMs, (response) => {
      if (response.outcome === 'CURRENT') return true;
      if (response.outcome === 'STALE') return false;
      throw new ContextSelectionUnavailable();
    });
  }

  async close(): Promise<void> {
    if (process.platform === 'win32') {
      this.windowsCloseAttempt ??= this.closeWindows();
      return this.windowsCloseAttempt;
    }
    const slots = [...this.slots];
    this.shutdown();
    await Promise.all(
      slots.map(
        (slot) =>
          new Promise<void>((resolve) => {
            slot.child.once('close', () => resolve());
          }),
      ),
    );
  }

  private async closeWindows(): Promise<void> {
    const slots = [...this.slots];
    this.shutdown();
    const results = await Promise.allSettled(
      slots.map(async (slot) => {
        let deadline: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            slot.closed,
            new Promise<never>((_resolve, reject) => {
              deadline = setTimeout(() => reject(new Error('CONTEXT_WORKER_CLOSE_TIMEOUT')), 5_000);
            }),
          ]);
        } catch (error) {
          throw new AggregateError([error, ...slot.terminationFailures], 'CONTEXT_WORKER_TERMINATION_FAILED');
        } finally {
          clearTimeout(deadline);
        }
      }),
    );
    const failures = [...this.replenishmentFailures, ...results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))];
    if (failures.length > 0) throw new AggregateError(failures, 'CONTEXT_WORKER_RETIREMENT_FAILED');
  }

  /** Initiates retirement; close() owns asynchronous settlement. */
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
      closed: new Promise<void>((resolve) => child.once('close', () => resolve())),
      generation: this.nextGeneration,
      exited: false,
      killTimer: null,
      terminationFailures: [],
      pending: null,
      retiring: false,
      faulted: false,
    };
    this.nextGeneration += 1;
    this.slots.add(slot);
    child.on('message', (message: unknown) => this.receive(slot, message));
    child.once('error', (error) => this.fail(slot, new ContextSelectionUnavailable(error)));
    // Exit releases service capacity; Windows retains ownership until close.
    child.once('exit', () => this.exited(slot));
    child.once('close', () => {
      this.exited(slot);
      if (process.platform === 'win32') {
        clearTimeout(slot.killTimer ?? undefined);
        slot.killTimer = null;
        this.slots.delete(slot);
        this.replenishAfterRetirement();
      }
    });
    return slot;
  }

  private availableSlot(deadlineMs: number): { slot: WorkerSlot; remainingMs: number } {
    if (this.closing) throw new ContextSelectionUnavailable();
    this.start();
    const remainingMs = deadlineMs - this.deadlineNowMs();
    if (remainingMs <= 0) throw new ContextDeadlineExceeded();
    let slot = [...this.slots].find((candidate) => candidate.pending === null && !candidate.retiring);
    if (slot === undefined && this.activeSlotCount() < this.maxSize && this.canSpawn()) slot = this.spawn();
    if (slot === undefined) throw new ContextSelectionUnavailable();
    return { slot, remainingMs };
  }

  private dispatch<T>(slot: WorkerSlot, request: ContextWorkerRequest, remainingMs: number, decode: (response: ContextWorkerResponse) => T): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.timeout(slot, request.requestId), remainingMs);
      slot.pending = {
        requestId: request.requestId,
        generation: slot.generation,
        resolve: (response) => {
          try {
            resolve(decode(response));
          } catch (error) {
            reject(error);
          }
        },
        reject,
        timer,
      };
      slot.child.send(request, (error) => {
        if (error !== null) this.fail(slot, new ContextSelectionUnavailable(error));
      });
    });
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
    if (parsed.data.requestId !== pending.requestId || parsed.data.generation !== pending.generation) return;
    clearTimeout(pending.timer);
    slot.pending = null;
    this.consecutiveUnexpectedExits = 0;
    this.replenishmentBlocked = false;
    this.restartNotBeforeMs = 0;
    pending.resolve(parsed.data);
  }

  private timeout(slot: WorkerSlot, requestId: string): void {
    if (slot.pending?.requestId !== requestId) return;
    const pending = slot.pending;
    slot.pending = null;
    slot.retiring = true;
    pending.reject(new ContextDeadlineExceeded());
    this.terminate(slot);
    this.replenishAfterRetirement();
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
    if (!this.slots.has(slot) || slot.exited) return;
    slot.exited = true;
    const pending = slot.pending;
    const unexpected = !slot.retiring || slot.faulted;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending.reject(new ContextSelectionUnavailable());
    }
    slot.pending = null;
    if (process.platform === 'win32') slot.retiring = true;
    else this.slots.delete(slot);
    if (unexpected) {
      this.consecutiveUnexpectedExits += 1;
      if (this.consecutiveUnexpectedExits >= 2) {
        this.replenishmentBlocked = true;
        this.restartNotBeforeMs = this.deadlineNowMs() + ContextWorkerPool.RESTART_BACKOFF_MS;
      }
    }
    this.replenishAfterRetirement();
  }

  private activeSlotCount(): number {
    let count = 0;
    for (const slot of this.slots) {
      if (!slot.retiring) count += 1;
    }
    return count;
  }

  private replenish(): void {
    if (this.closing || this.replenishmentBlocked) return;
    while (this.activeSlotCount() < this.defaultSize && this.canSpawn()) this.spawn();
  }

  private replenishAfterRetirement(): void {
    if (process.platform !== 'win32') {
      this.replenish();
      return;
    }
    try {
      this.replenish();
    } catch (error) {
      this.replenishmentFailures.push(error);
      this.shutdown();
    }
  }

  private canSpawn(): boolean {
    // Permit one retiring generation alongside the live pool, never unlimited replacements.
    return process.platform !== 'win32' || this.slots.size < this.maxSize * 2;
  }

  private terminate(slot: WorkerSlot): void {
    if (slot.child.exitCode !== null || slot.child.signalCode !== null) return;
    if (process.platform === 'win32') {
      if (slot.killTimer !== null) return;
      const kill = (signal: NodeJS.Signals): void => {
        try {
          if (!slot.child.kill(signal)) slot.terminationFailures.push(new Error(`CONTEXT_WORKER_${signal}_FAILED`));
        } catch (error) {
          slot.terminationFailures.push(error);
        }
      };
      kill('SIGTERM');
      slot.killTimer = setTimeout(() => {
        slot.killTimer = null;
        if (slot.child.exitCode === null && slot.child.signalCode === null) kill('SIGKILL');
      }, 100);
      slot.killTimer.unref();
      return;
    }
    slot.child.kill('SIGTERM');
    const kill = setTimeout(() => {
      if (slot.child.exitCode === null && slot.child.signalCode === null) {
        slot.child.kill('SIGKILL');
      }
    }, 100);
    kill.unref();
  }
}

function wireVectorQuery(query: PreparedEmbeddingQuery | null) {
  return query === null
    ? null
    : {
        vectorBase64: Buffer.from(query.vector.buffer, query.vector.byteOffset, query.vector.byteLength).toString('base64'),
        ...query.admission,
        queryPurpose: query.queryPurpose,
        queryPermissionId: query.queryPermissionId,
        queryPermissionGeneration: query.queryPermissionGeneration,
        ...(query.inputPermissions === undefined ? {} : { inputPermissions: [...query.inputPermissions] }),
      };
}

function decodeSelection(
  response: Extract<ContextWorkerResponse, { outcome: 'READY' }> | Extract<ContextWorkerResponse, { outcome: 'PAIR_READY' }>['baseline'],
): PreRerankCandidateSelection {
  return {
    cognitionWatermark: String(response.trace.cognitionWatermark),
    contextWatermark: response.trace.contextWatermark,
    candidateRefs: response.candidateRefs,
    protectedCount: response.protectedCount,
    candidateRanks: response.candidateRanks ?? [],
    retrievalTrace: { ...response.trace, cognitionWatermark: String(response.trace.cognitionWatermark) },
  };
}
