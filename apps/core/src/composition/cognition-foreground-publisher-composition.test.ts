import { describe, expect, it, vi } from 'vitest';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { CognitionSubmitRequest } from '../modules/cognition/cognition-contract.js';
import {
  CognitionForegroundOverloaded,
  COGNITION_FOREGROUND_BATCH_LIMIT,
  WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT,
  GroupedCognitionForegroundPublisher,
  createCognitionForegroundPublisher,
} from './cognition-foreground-publisher-composition.js';

const request = (ordinal: number): CognitionSubmitRequest => ({
  kind: 'DISTILL',
  channel: 'BROWSER',
  commandText: 'remember this',
  callerIdempotencyKey: `request-${ordinal}`,
  agentRegistrationId: null,
  targetHint: null,
});

describe('Cognition foreground publisher composition', () => {
  const transaction = { transaction: <T>(operation: () => T): T => operation() };

  it('selects the shared owner without consulting the test host', () => {
    const cognition = {} as Cognition;
    expect(createCognitionForegroundPublisher(cognition, transaction, 'darwin')).toBeInstanceOf(GroupedCognitionForegroundPublisher);
    expect(createCognitionForegroundPublisher(cognition, transaction, 'win32')).toBeInstanceOf(GroupedCognitionForegroundPublisher);
  });

  it.each(['darwin', 'win32'] as const)('splits a %s burst at the exact batch limit and preserves every result', async (platform) => {
    const batchSizes: number[] = [];
    let ordinal = 0;
    const cognition = {
      submit: () => {
        ordinal += 1;
        return { commandId: `command-${ordinal}`, operationId: `operation-${ordinal}`, replayed: false };
      },
    } as unknown as Cognition;
    let submittedInTransaction = 0;
    const publisher = createCognitionForegroundPublisher(
      cognition,
      {
        transaction: <T>(operation: () => T): T => {
          const before = ordinal;
          const result = operation();
          submittedInTransaction = ordinal - before;
          if (submittedInTransaction > 0) batchSizes.push(submittedInTransaction);
          return result;
        },
      },
      platform,
    );
    const count = COGNITION_FOREGROUND_BATCH_LIMIT * 2 + 2;

    const admitted = await Promise.all(Array.from({ length: count }, (_, index) => publisher.admit(request(index))));

    expect(batchSizes).toEqual([COGNITION_FOREGROUND_BATCH_LIMIT, COGNITION_FOREGROUND_BATCH_LIMIT, 2]);
    expect(admitted.map((receipt) => receipt.operationId)).toEqual(Array.from({ length: count }, (_, index) => `operation-${index + 1}`));
  });

  it('rejects only work beyond the bounded Windows queue', async () => {
    let ordinal = 0;
    const cognition = {
      submit: () => {
        ordinal += 1;
        return { commandId: `command-${ordinal}`, operationId: `operation-${ordinal}`, replayed: false };
      },
    } as unknown as Cognition;
    const publisher = createCognitionForegroundPublisher(cognition, transaction, 'win32');
    const admitted = Array.from({ length: WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT }, (_, index) => publisher.admit(request(index)));
    const overflow = publisher.admit(request(WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT));

    await expect(overflow).rejects.toBeInstanceOf(CognitionForegroundOverloaded);
    await expect(Promise.all(admitted)).resolves.toHaveLength(WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT);
  });

  it('preserves macOS waiting admission beyond the Windows queue bound', async () => {
    let ordinal = 0;
    const cognition = { submit: () => ({ commandId: `command-${++ordinal}`, operationId: `operation-${ordinal}`, replayed: false }) } as unknown as Cognition;
    const publisher = createCognitionForegroundPublisher(cognition, transaction, 'darwin');
    const count = WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT + 2;
    const receipts = await Promise.all(Array.from({ length: count }, (_, index) => publisher.admit(request(index))));
    expect(receipts).toHaveLength(count);
    expect(receipts.map((receipt) => receipt.operationId)).toEqual(Array.from({ length: count }, (_, index) => `operation-${index + 1}`));
  });

  it('rejects a malformed batch result instead of losing or misbinding a caller', async () => {
    const cognition = { submit: vi.fn() } as unknown as Cognition;
    const publisher = createCognitionForegroundPublisher(
      cognition,
      {
        transaction: <T>(): T => [] as T,
      },
      'win32',
    );

    await expect(publisher.admit(request(1))).rejects.toThrow('COGNITION_FOREGROUND_BATCH_CARDINALITY_MISMATCH');
  });
});
