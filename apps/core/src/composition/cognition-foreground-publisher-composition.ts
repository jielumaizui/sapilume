import { scheduler } from 'node:timers/promises';
import {
  SerialCognitionForegroundPublisher,
  type CognitionForegroundAdmission,
  type CognitionForegroundPublisher,
} from '../application/cognition-foreground-publisher.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import { CognitionCommandInvalid, CognitionTargetBusy, type CognitionSubmitRequest } from '../modules/cognition/cognition-contract.js';
import type { OwnerWorkClaim } from '../support/durable-work/owner-work-contract.js';

export const WINDOWS_COGNITION_FOREGROUND_BATCH_LIMIT = 64;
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

/** Windows same-turn group commit with explicit batch and queue bounds. */
export class WindowsCognitionForegroundPublisher implements CognitionForegroundPublisher {
  private readonly admissions: BoundedTurnBatch<CognitionSubmitRequest, CognitionForegroundAdmission>;
  private readonly deliveries: BoundedTurnBatch<string, void>;

  constructor(
    private readonly cognition: Cognition,
    transaction: CognitionForegroundTransaction,
  ) {
    this.admissions = new BoundedTurnBatch(
      (requests) =>
        transaction.transaction(() =>
          requests.map((request) => {
            try {
              const receipt = cognition.submit(request);
              return { value: { receipt, claim: cognition.claimSpecific(receipt.operationId) } };
            } catch (error) {
              if (error instanceof CognitionCommandInvalid || error instanceof CognitionTargetBusy) return { error };
              throw error;
            }
          }),
        ),
      WINDOWS_COGNITION_FOREGROUND_BATCH_LIMIT,
      WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT,
    );
    this.deliveries = new BoundedTurnBatch<string, void>(
      (commandIds) =>
        transaction.transaction(() =>
          commandIds.map((commandId) => {
            cognition.markNotificationDelivered(commandId);
            return { value: undefined };
          }),
        ),
      WINDOWS_COGNITION_FOREGROUND_BATCH_LIMIT,
      WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT,
    );
  }

  admit(request: CognitionSubmitRequest): Promise<CognitionForegroundAdmission> {
    return this.admissions.enqueue(request);
  }

  drive(operationId: string, deadlineMs: number, initialClaim: OwnerWorkClaim | null) {
    return this.cognition.driveInteractive(operationId, deadlineMs, initialClaim);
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
  return platform === 'win32' ? new WindowsCognitionForegroundPublisher(cognition, transaction) : new SerialCognitionForegroundPublisher(cognition);
}
