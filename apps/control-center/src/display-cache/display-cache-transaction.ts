/** Only complete/abort settle a transaction; an abort request is not a commit receipt. */
export function settleIndexedTransaction<T>(
  transaction: IDBTransaction,
  signal: AbortSignal | undefined,
  resolve: (value: T) => void,
  reject: (error: unknown) => void,
  result: () => T,
): (error: unknown) => void {
  let firstError: unknown;
  const fail = (error: unknown) => {
    firstError ??= error;
    try {
      transaction.abort();
    } catch (abortError) {
      // InvalidStateError can precede either terminal event; keep waiting.
      if (!(abortError instanceof DOMException && abortError.name === 'InvalidStateError')) firstError ??= abortError;
    }
  };
  const cancel = () => fail(signal?.reason ?? new DOMException('Cache operation aborted', 'AbortError'));
  const cleanup = () => signal?.removeEventListener('abort', cancel);
  transaction.oncomplete = () => {
    cleanup();
    resolve(result());
  };
  transaction.onabort = () => {
    cleanup();
    reject(firstError ?? transaction.error ?? new DOMException('Cache transaction aborted', 'AbortError'));
  };
  transaction.onerror = (event) => {
    firstError ??= (event.target as IDBRequest | IDBTransaction).error ?? transaction.error;
  };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  return fail;
}
