import { scheduler } from 'node:timers/promises';
import type { CognitionForegroundPublisher } from '../application/cognition-foreground-publisher.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import {
  CognitionCommandInvalid,
  CognitionCommandReplayConflict,
  CognitionTargetBusy,
  type CognitionSubmitReceipt,
  type CognitionSubmitRequest,
} from '../modules/cognition/cognition-contract.js';

export const COGNITION_FOREGROUND_BATCH_LIMIT = 64;
export const WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT = 1_024;

export class CognitionForegroundOverloaded extends Error {
  readonly code = 'COGNITION_FOREGROUND_OVERLOADED';

  constructor() {
    super('the bounded cognition foreground queue is full');
    this.name = 'CognitionForegroundOverloaded';
  }
}

type BatchResult<T> = { readonly value: T } | { readonly error: unknown };

export interface CognitionForegroundTransaction {
  transaction<T>(operation: () => T): T;
}

class BoundedTurnBatch<Input, Output> {
  private readonly pending: Array<{
    readonly input: Input;
    readonly resolve: (value: Output) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  private scheduled = false;

  constructor(
    private readonly flushBatch: (inputs: readonly Input[]) => readonly BatchResult<Output>[],
    private readonly batchLimit: number,
    private readonly queueLimit: number,
  ) {}

  enqueue(input: Input): Promise<Output> {
    if (this.pending.length >= this.queueLimit) return Promise.reject(new CognitionForegroundOverloaded());
    return new Promise((resolve, reject) => {
      this.pending.push({ input, resolve, reject });
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    void scheduler.yield().then(
      () => this.flush(),
      (error: unknown) => this.rejectPending(error),
    );
  }

  private flush(): void {
    this.scheduled = false;
    const batch = this.pending.splice(0, this.batchLimit);
    let results: readonly BatchResult<Output>[];
    try {
      results = this.flushBatch(batch.map(({ input }) => input));
    } catch (error) {
      for (const item of batch) item.reject(error);
      this.scheduleRemaining();
      return;
    }
    if (results.length !== batch.length) {
      const error = new Error('COGNITION_FOREGROUND_BATCH_CARDINALITY_MISMATCH');
      for (const item of batch) item.reject(error);
      this.scheduleRemaining();
      return;
    }
    for (let index = 0; index < batch.length; index += 1) {
      const item = batch[index]!;
      const result = results[index]!;
      if ('error' in result) item.reject(result.error);
      else item.resolve(result.value);
    }
    this.scheduleRemaining();
  }

  private scheduleRemaining(): void {
    if (this.pending.length > 0) this.schedule();
  }

  private rejectPending(error: unknown): void {
    this.scheduled = false;
    for (const item of this.pending.splice(0)) item.reject(error);
  }
}

/** Same-turn publication shares a commit; each command retains its domain savepoint. */
export class GroupedCognitionForegroundPublisher implements CognitionForegroundPublisher {
  private readonly admissions: BoundedTurnBatch<CognitionSubmitRequest, CognitionSubmitReceipt>;
  private readonly deliveries: BoundedTurnBatch<string, void>;

  constructor(cognition: Cognition, transaction: CognitionForegroundTransaction, queueLimit: number) {
    this.admissions = new BoundedTurnBatch(
      (requests) =>
        transaction.transaction(() =>
          requests.map((request) => {
            try {
              return { value: cognition.submit(request) };
            } catch (error) {
              if (error instanceof CognitionCommandInvalid || error instanceof CognitionTargetBusy || error instanceof CognitionCommandReplayConflict)
                return { error };
              throw error;
            }
          }),
        ),
      COGNITION_FOREGROUND_BATCH_LIMIT,
      queueLimit,
    );
    this.deliveries = new BoundedTurnBatch<string, void>(
      (commandIds) =>
        transaction.transaction(() =>
          commandIds.map((commandId) => {
            cognition.markNotificationDelivered(commandId);
            return { value: undefined };
          }),
        ),
      COGNITION_FOREGROUND_BATCH_LIMIT,
      queueLimit,
    );
  }

  admit(request: CognitionSubmitRequest): Promise<CognitionSubmitReceipt> {
    return this.admissions.enqueue(request);
  }

  markNotificationDelivered(commandId: string): Promise<void> {
    return this.deliveries.enqueue(commandId);
  }
}

export function createCognitionForegroundPublisher(
  cognition: Cognition,
  transaction: CognitionForegroundTransaction,
  platform: NodeJS.Platform = process.platform,
): CognitionForegroundPublisher {
  // Preserve the existing Windows admission bound and other platforms' waiting
  // capacity. Only the number committed per event-loop turn changes on macOS.
  const queueLimit = platform === 'win32' ? WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT : Number.POSITIVE_INFINITY;
  return new GroupedCognitionForegroundPublisher(cognition, transaction, queueLimit);
}
