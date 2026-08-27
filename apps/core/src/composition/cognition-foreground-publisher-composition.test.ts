import { describe, expect, it, vi } from 'vitest';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { CognitionSubmitRequest } from '../modules/cognition/cognition-contract.js';
import { SerialCognitionForegroundPublisher } from '../application/cognition-foreground-publisher.js';
import {
  CognitionForegroundOverloaded,
  WINDOWS_COGNITION_FOREGROUND_BATCH_LIMIT,
  WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT,
  WindowsCognitionForegroundPublisher,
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

  it('selects baseline and Windows owners without consulting the test host', () => {
    const cognition = {} as Cognition;
    expect(createCognitionForegroundPublisher(cognition, transaction, 'darwin')).toBeInstanceOf(SerialCognitionForegroundPublisher);
    expect(createCognitionForegroundPublisher(cognition, transaction, 'win32')).toBeInstanceOf(WindowsCognitionForegroundPublisher);
  });

  it('splits a Windows burst at the exact batch limit and preserves every result', async () => {
    const batchSizes: number[] = [];
    let ordinal = 0;
    const cognition = {
      submit: () => {
        ordinal += 1;
        return { commandId: `command-${ordinal}`, operationId: `operation-${ordinal}`, replayed: false };
      },
      claimSpecific: () => null,
    } as unknown as Cognition;
    let submittedInTransaction = 0;
    const publisher = new WindowsCognitionForegroundPublisher(cognition, {
      transaction: <T>(operation: () => T): T => {
        const before = ordinal;
        const result = operation();
        submittedInTransaction = ordinal - before;
        if (submittedInTransaction > 0) batchSizes.push(submittedInTransaction);
        return result;
      },
    });
    const count = WINDOWS_COGNITION_FOREGROUND_BATCH_LIMIT * 2 + 2;

    const admitted = await Promise.all(Array.from({ length: count }, (_, index) => publisher.admit(request(index))));

    expect(batchSizes).toEqual([WINDOWS_COGNITION_FOREGROUND_BATCH_LIMIT, WINDOWS_COGNITION_FOREGROUND_BATCH_LIMIT, 2]);
    expect(admitted.map(({ receipt }) => receipt.operationId)).toEqual(Array.from({ length: count }, (_, index) => `operation-${index + 1}`));
  });

  it('rejects only work beyond the bounded Windows queue', async () => {
    let ordinal = 0;
    const cognition = {
      submit: () => {
        ordinal += 1;
        return { commandId: `command-${ordinal}`, operationId: `operation-${ordinal}`, replayed: false };
      },
      claimSpecific: () => null,
    } as unknown as Cognition;
    const publisher = new WindowsCognitionForegroundPublisher(cognition, transaction);
    const admitted = Array.from({ length: WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT }, (_, index) => publisher.admit(request(index)));
    const overflow = publisher.admit(request(WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT));

    await expect(overflow).rejects.toBeInstanceOf(CognitionForegroundOverloaded);
    await expect(Promise.all(admitted)).resolves.toHaveLength(WINDOWS_COGNITION_FOREGROUND_QUEUE_LIMIT);
  });

  it('rejects a malformed batch result instead of losing or misbinding a caller', async () => {
    const cognition = { submit: vi.fn(), claimSpecific: vi.fn() } as unknown as Cognition;
    const publisher = new WindowsCognitionForegroundPublisher(cognition, {
      transaction: <T>(): T => [] as T,
    });

    await expect(publisher.admit(request(1))).rejects.toThrow('COGNITION_FOREGROUND_BATCH_CARDINALITY_MISMATCH');
  });
});
