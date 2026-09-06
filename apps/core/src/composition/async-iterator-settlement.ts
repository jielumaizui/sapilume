export class AsyncIteratorSettlementFailed extends AggregateError {
  readonly code = 'ASYNC_ITERATOR_SETTLEMENT_FAILED';

  constructor(primaryFailures: readonly unknown[], returnFailures: readonly unknown[]) {
    super(
      [...primaryFailures, ...returnFailures],
      'async iterator settlement failed',
      primaryFailures.length === 0 ? undefined : { cause: primaryFailures[0] },
    );
    this.name = 'AsyncIteratorSettlementFailed';
  }
}

/** Calls every owned iterator return hook and reports cleanup failures without hiding the primary failure. */
export async function settleAsyncIterators(iterators: readonly AsyncIterator<unknown>[], primaryFailures: readonly unknown[] = []): Promise<void> {
  const owned = [...new Set(iterators)].filter((iterator) => iterator.return !== undefined);
  const results = await Promise.allSettled(
    owned.map(async (iterator) => {
      await iterator.return!();
    }),
  );
  const returnFailures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (returnFailures.length > 0) throw new AsyncIteratorSettlementFailed(primaryFailures, returnFailures);
}
